/** Verified against speculative findings, their provenance, and exceptions that no longer fit. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hostOperations } from '../../architecture/host-operations.ts';
import { checkPosture, CONTROLS, leaksOf, remediationOf, SECTION_READS, sectionDigest, type Baseline, type Capture, type Exception, type PostureReport } from '../index.ts';

const base = JSON.parse(readFileSync(new URL('../cases/base-3.json', import.meta.url), 'utf8')) as { capture: Capture; baseline: Baseline };
const run = (edit: (c: any, b: any) => void): { r: PostureReport; capture: Capture; baseline: Baseline } => { const { capture, baseline } = structuredClone(base); edit(capture, baseline); return { r: checkPosture(capture, baseline), capture, baseline }; };
const SCRIPT = (base.capture.workers as any).value[0].script as string;
const variable = (name: string, text: string) => (c: any): void => { c.workers.value[0].bindings.push({ type: 'plain_text', name, text }); };
const secrets = (r: PostureReport) => r.findings.filter((f) => f.control === 'worker.secret_in_plain_text');
const digestOfWorkers = (edit: (c: any) => void): string => { const c = structuredClone(base.capture) as any; edit(c); return sectionDigest('workers', c.workers.value); };
const excuse = (over: Partial<Exception> = {}): Exception => ({ control: 'worker.secret_in_plain_text', resource: SCRIPT, reason: 'a public test value', approvedBy: 'human:owner-1', expiresAt: '2030-01-01T00:00:00.000Z', ...over });

test('a name that sounds like a secret is speculative, and a value in the form of one is verified', () => {
  const { r } = run((c) => { variable('PAYMENT_SECRET', 'synthetic-value-1234')(c); variable('SETTINGS', 'host=db.invalid;password=synthetic-value-1')(c); });
  assert.deepEqual(secrets(r).map((f) => [f.evidence.field, f.confidence, f.standing]).sort(), [['variable PAYMENT_SECRET', 'likely', 'speculative'], ['variable SETTINGS', 'certain', 'verified']]);
  assert.deepEqual([r.standing.verified.critical, r.standing.speculative.critical], [1, 1]);
  assert.deepEqual(remediationOf(r).filter((x) => x.control === 'worker.secret_in_plain_text').map((x) => x.next).sort(), ['confirm', 'plan']);
  assert.equal(r.clean, false);
});

test('a speculative finding alone still keeps a report from being clean', () => { const { r } = run(variable('PAYMENT_SECRET', 'synthetic-value-1234')); assert.equal(r.clean, false); assert.equal(r.standing.verified.critical, 0); });

test('every finding says when, with which reads, from how much and against which baseline', () => {
  const { r, capture, baseline } = run((c) => { c.dns.value.records[1].proxied = false; c.dns.complete = false; c.settings.value.ssl = 'off'; });
  const dns = r.findings.find((f) => f.control === 'dns.origin_exposed')!; const tls = r.findings.find((f) => f.control === 'tls.origin_unencrypted')!;
  assert.deepEqual([dns.provenance.readAt, dns.provenance.complete, tls.provenance.complete], [capture.readAt, false, true]);
  assert.deepEqual(dns.provenance.reads, SECTION_READS.dns); assert.equal(dns.provenance.baselineDigest, tls.provenance.baselineDigest);
  baseline.dnssec = !baseline.dnssec; assert.notEqual(checkPosture(capture, baseline).findings[0]?.provenance.baselineDigest, dns.provenance.baselineDigest);
  const known = new Set(hostOperations.map((o) => o.id)); for (const id of Object.values(SECTION_READS).flat()) assert.ok(known.has(id), id);
  assert.deepEqual([...new Set(Object.values(SECTION_READS).flat())].sort(), [...known].sort(), 'every host-only read belongs to a section');
});

test('two records of one host are one finding that counts both', () => {
  const { r } = run((c) => { const x = c.dns.value.records[1]; x.proxied = false; c.dns.value.records.push({ ...x, id: 'second', content: '192.0.2.250' }); });
  const list = r.findings.filter((f) => f.control === 'dns.origin_exposed'); assert.deepEqual(list.map((f) => f.occurrences), [2]); assert.equal(new Set(r.findings.map((f) => f.id)).size, r.findings.length);
});

test('of two answers about one place the verified one stays, in either order', () => {
  const a = variable('API_SECRET', 'password=synthetic-value-1'); const b = variable('API_SECRET', 'synthetic-value-1234');
  for (const [x, y] of [[a, b], [b, a]] as const) { const { r } = run((c) => { x(c); y(c); }); assert.deepEqual(secrets(r).map((f) => [f.standing, f.occurrences]), [['verified', 2]]); }
});

test('an exception for one variable does not hide another one of the same Worker', () => {
  const two = (c: any): void => { variable('DEMO_SECRET', 'synthetic-value-1234')(c); variable('PAYMENT_SECRET', 'synthetic-value-5678')(c); };
  const { r } = run((c, b) => { two(c); b.exceptions = [excuse({ field: 'variable DEMO_SECRET' })]; });
  assert.deepEqual(secrets(r).map((f) => f.evidence.field), ['variable PAYMENT_SECRET']); assert.equal(r.exceptions.length, 1); assert.deepEqual(r.idleExceptions, []);
  assert.equal(r.results.find((x) => x.control === 'worker.secret_in_plain_text')?.state, 'violated');
});

test('"false positive" holds for one place and one state of the configuration, and never for a fact', () => {
  const demo = variable('DEMO_SECRET', 'synthetic-value-1234'); const judged = excuse({ field: 'variable DEMO_SECRET', evidence: digestOfWorkers(demo), verdict: 'false_positive' });
  const with_ = (edit: (c: any) => void, e: Exception) => run((c, b) => { edit(c); b.exceptions = [e]; }).r;
  const good = with_(demo, judged); assert.deepEqual([secrets(good).length, good.exceptions[0]?.verdict, good.idleExceptions], [0, 'false_positive', []]);
  const later = with_(variable('DEMO_SECRET', 'another-value-9999'), judged); assert.equal(secrets(later).length, 1, 'the value is another one now'); assert.deepEqual(later.idleExceptions, [{ index: 0, control: judged.control, problem: 'EVIDENCE_CHANGED' }]);
  for (const missing of ['field', 'evidence'] as const) { const { [missing]: _, ...rest } = judged; const r = with_(demo, rest as Exception); assert.equal(secrets(r).length, 1); assert.equal(r.idleExceptions[0]?.problem, 'INCOMPLETE'); }
  const fact = variable('DEMO', 'password=synthetic-value-1'); const denied = with_(fact, { ...judged, field: 'variable DEMO', evidence: digestOfWorkers(fact) }); assert.equal(secrets(denied).length, 1); assert.equal(denied.idleExceptions[0]?.problem, 'NOT_SPECULATIVE');
});

test('an exception that does nothing is reported with its reason and without its resource', () => {
  const of = (e: Exception, edit: (c: any) => void = () => {}) => { const x = run((c, b) => { edit(c); b.exceptions = [e]; }); assert.equal(leaksOf(x.r, x.capture), 0); assert.ok(!JSON.stringify(x.r.idleExceptions).includes(e.resource)); return x.r.idleExceptions.map((n) => n.problem); };
  const demo = variable('DEMO_SECRET', 'synthetic-value-1234');
  assert.deepEqual(of(excuse()), ['NOTHING_TO_EXCEPT']); assert.deepEqual(of(excuse({ expiresAt: '2020-01-01T00:00:00.000Z' }), demo), ['EXPIRED']); assert.deepEqual(of(excuse({ approvedBy: 'agent:helper' }), demo), ['NOT_A_PERSON']); assert.deepEqual(of(excuse({ control: 'private.typo' }), demo), ['CONTROL_UNKNOWN']);
  assert.deepEqual(of(excuse(), (c) => { c.workers = { state: 'unknown', reason: 'permission_denied' }; }), ['NOT_ANSWERED']); assert.deepEqual(of(excuse(), demo), []);
  assert.ok(!JSON.stringify(run((_, b) => { b.exceptions = [excuse({ control: 'private.typo' })]; }).r.idleExceptions).includes('typo'));
});

test('a stale exception next to a good one does not cancel it, whatever the order', () => {
  const demo = variable('DEMO_SECRET', 'synthetic-value-1234'); const old = excuse({ evidence: 'sha256:old' });
  for (const list of [[old, excuse()], [excuse(), old]]) { const { r } = run((c, b) => { demo(c); b.exceptions = list; }); assert.equal(secrets(r).length, 0); assert.equal(r.idleExceptions.length, 1); }
});

test('a check of a normal snapshot is fast enough to run after every read', () => {
  const { capture, baseline } = structuredClone(base); const times = Array.from({ length: 200 }, () => { const t = performance.now(); checkPosture(capture, baseline); return performance.now() - t; }).sort((a, b) => a - b);
  assert.ok((times[100] ?? Infinity) < 50, `median ${times[100]} ms`); assert.equal(checkPosture(capture, baseline).results.length, CONTROLS.length);
});

/** The same zone read again and again: what may change in a report, and what a change may be called (#35). All inputs are synthetic. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, baseOf, load } from '../../testing/posture-grade.ts';
import { assessPosture, checkPosture, compareScans, CONTROLS, remediationProof, type PostureReport, type ScanChange } from '../index.ts';

const T = Date.parse('2026-12-20T12:00:00.000Z'); const time = (minutes: number): string => new Date(T + minutes * 60_000).toISOString();
const report = (minutes: number, edit: (c: any, b: any) => void = () => {}): PostureReport => { const { capture, baseline } = structuredClone(baseOf('blind-3')); capture.readAt = time(minutes); edit(capture, baseline); return checkPosture(capture, baseline); };
const ID = 'dns.origin_exposed'; const expose = (c: any): void => { c.dns.value.records[1].proxied = false; }; const deny = (c: any): void => { c.dns = { state: 'unknown', reason: 'permission_denied' }; };
const excuse = (_: any, b: any): void => { b.exceptions = [{ control: ID, resource: 'app', reason: 'x', approvedBy: 'human:owner-1', expiresAt: time(20) }]; };
const relax = (_: any, b: any): void => { (Object.values(b.hosts).find((h: any) => h.alias === 'app') as any).expose = 'dns_only'; };
const both = (...edits: ((c: any, b: any) => void)[]) => (c: any, b: any): void => { for (const e of edits) e(c, b); };
const became = (a: PostureReport, b: PostureReport, control = ID): [ScanChange, string][] => compareScans(a, b).findings.filter((f) => f.control === control).map((f) => [f.change, f.next]);
/** Cloudflare promises no order for its lists. Only the rules inside one ruleset have an order that decides. */
function reordered(v: any, next: (n: number) => number, key = ''): any {
  if (Array.isArray(v)) { const out = v.map((x) => reordered(x, next)); if (key !== 'rules') for (let i = out.length - 1; i > 0; i -= 1) { const j = next(i + 1); [out[i], out[j]] = [out[j], out[i]]; } return out; }
  return v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reordered(x, next, k)])) : v;
}

test('804 zones read three times give the same findings, in whatever order the lists arrive', () => {
  let seed = 5; const next = (n: number): number => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; }; let zones = 0; let seen = 0; const byTime = new Map<string, string>();
  for (const set of ['blind-1', 'blind-2', 'blind-3']) { const { bad, good } = load(set); for (const c of [...bad, ...good]) {
    const { capture, baseline } = apply(c.edits, baseOf(set)); const first = checkPosture(capture, baseline); zones += 1;
    for (const minutes of [1, 2]) {
      const again = { ...reordered(capture, next), readAt: new Date(Date.parse(capture.readAt) + minutes * 60_000).toISOString() }; const later = checkPosture(again, baseline); const x = compareScans(first, later); seen += x.findings.length;
      assert.deepEqual([later.sections, x.changed], [first.sections, []], c.id);
      for (const f of x.findings) if (f.change !== 'persists') byTime.set(c.id, `${f.control} ${f.change}`); if (!byTime.has(c.id)) assert.deepEqual([later.results, x.findings.length], [first.results, first.findings.length], c.id);
    }
  } }
  assert.deepEqual([zones, seen > 500], [804, true]);
  // Two of them lie exactly on a limit, and a minute later they are over it. Nothing else may change.
  assert.deepEqual([...byTime], [['ok-token-10', 'token.unused new'], ['ok-exc-05', 'dns.origin_exposed acceptance_ended']]);
});
test('the order of rules inside a ruleset is a change, and the order of rulesets is none', () => {
  const rules = (c: any): any[] => c.rulesets.value.find((r: any) => r.rules.length > 1)?.rules ?? []; const more = (c: any): void => { const [set] = c.rulesets.value; set.rules = [set.rules[0], { ...set.rules[0], id: 'other', ref: 'other', enabled: false }]; };
  const a = report(0, more); assert.deepEqual(compareScans(a, report(1, both(more, (c) => { rules(c).reverse(); }))).changed, ['rulesets']); assert.deepEqual(compareScans(a, report(1, both(more, (c) => { c.rulesets.value.reverse(); }))).changed, []);
});
test('a finding is named by what became of it, and the next step is safe', () => {
  assert.deepEqual(became(report(0), report(10, expose)), [['new', 'plan']]); assert.deepEqual(became(report(0, expose), report(10, expose)), [['persists', 'plan']]); assert.deepEqual(became(report(0, deny), report(10, expose)), [['first_seen', 'plan']]);
  assert.deepEqual(became(report(0, expose), report(10)), [['gone', 'prove_the_fix']]); assert.deepEqual(became(report(0, expose), report(10, deny)), [['not_answered', 'read_again']]); assert.deepEqual(became(report(0, expose), report(10, (c) => { c.dns.complete = false; })), [['not_answered', 'read_again']], 'a page is missing');
  const two = (c: any): void => { for (const r of c.dns.value.records) r.proxied = false; }; const less = compareScans(report(0, two), report(10, (c) => { expose(c); c.dns.complete = false; })).findings.filter((f) => f.control === ID).map((f) => f.change); assert.ok(less.includes('persists') && less.includes('not_answered') && !less.includes('gone'), 'one place is seen again, and the page with the other one is missing');
  const hint = (c: any): void => { c.workers.value[0].bindings.push({ type: 'plain_text', name: 'PAYMENT_SECRET', text: 'synthetic-value-1234' }); }; assert.deepEqual(became(report(0), report(10, hint), 'worker.secret_in_plain_text'), [['new', 'read_again']], 'a hint is looked at first');
  for (const f of compareScans(report(0, expose), report(10)).findings) { assert.deepEqual(f.reads, ['posture.dns.records.list', 'posture.dns.settings.get', 'posture.dnssec.get']); assert.ok(f.reads.every((r) => /\.(?:get|list)$/.test(r))); }
});
test('an accepted risk is no repair, and it counts again when the acceptance ends', () => {
  const [open, excused, ended] = [report(0, expose), report(10, both(expose, excuse)), report(30, both(expose, excuse))];
  assert.deepEqual(became(open, excused), [['risk_accepted', 'none']]); assert.deepEqual(became(excused, ended), [['acceptance_ended', 'plan']]);
  const id = open.findings.find((f) => f.control === ID)!.id; assert.equal(remediationProof(open, [excused], { finding: id, changedAt: time(5), clock: { nowMs: () => T + 15 * 60_000 } }).verdict, 'unproven');
});
test('a changed baseline is never taken for a changed configuration', () => {
  assert.deepEqual(became(report(0, expose), report(10, both(expose, relax))), [['hidden_by_baseline', 'ask_the_owner']]); assert.deepEqual(became(report(0, both(expose, relax)), report(10, expose)), [['asked_by_baseline', 'plan']]);
  assert.deepEqual(became(report(0, expose), report(10, relax)), [['not_comparable', 'read_again']], 'both changed'); assert.deepEqual(became(report(0, relax), report(10, expose)), [['not_comparable', 'read_again']]);
  const off = (c: any, b: any): void => { c.dns.value.dnssec = 'disabled'; b.dnssec = false; }; assert.deepEqual(became(report(0, off), report(10, (c) => { c.dns.value.dnssec = 'disabled'; }), 'dns.dnssec_off'), [['asked_by_baseline', 'plan']], 'nobody asked before');
  assert.deepEqual(became(report(0, (_, b) => { b.dnssec = false; }), report(10, (c) => { c.dns.value.dnssec = 'disabled'; }), 'dns.dnssec_off'), [['first_seen', 'plan']], 'nobody asked, and the setting changed as well');
  const x = compareScans(report(0), report(10, relax)); assert.deepEqual([x.sameBaseline, x.changed, x.findings], [false, [], []]);
});
test('a section that one scan did not read is unread and not unchanged', () => {
  const x = compareScans(report(0), report(10, deny)); assert.deepEqual([x.changed, x.unread], [[], ['dns']]); assert.deepEqual(compareScans(report(0), report(10, (c) => { c.dns.complete = false; })).unread, ['dns']);
  assert.deepEqual(compareScans(report(0), report(10, expose)).changed, ['dns']); assert.deepEqual(became(report(0, both(expose, (c) => { c.tokens.complete = false; })), report(10, both(expose, relax))), [['hidden_by_baseline', 'ask_the_owner']], 'another section does not matter');
});
test('drift counts every section, so it is comparable only when all were read', () => {
  const approve = (digest: string) => (_: any, b: any): void => { b.approved = { dns: digest }; }; const now = report(0).sections.dns!;
  assert.deepEqual(became(report(0, approve('sha256:old')), report(10, approve(now)), 'drift.changed'), [['hidden_by_baseline', 'ask_the_owner']]); assert.ok(compareScans(report(0, approve('sha256:old')), report(1, approve('sha256:old'))).findings.find((f) => f.control === 'drift.changed')!.reads.length > 10); const unread = (c: any): void => { c.events = { state: 'unknown', reason: 'rate_limited' }; };
  assert.deepEqual(became(report(0, approve('sha256:old')), report(10, both(approve(now), unread)), 'drift.changed'), [['not_comparable', 'read_again']]);
});
test('scans of two zones, in the wrong order or from an older version are refused', () => {
  const { sections: _, ...old } = report(0); for (const [a, b, code] of [[report(0), report(0), 'SCANS_OUT_OF_ORDER'], [report(5), report(0), 'SCANS_OUT_OF_ORDER'], [report(0), report(5, (c) => { c.zone = 'other.test'; }), 'REPORTS_NOT_COMPARABLE'], [old as PostureReport, report(5), 'REPORTS_NOT_COMPARABLE']] as const) assert.throws(() => compareScans(a, b), { code });
  const [a, b] = [report(0, expose), report(10)]; assert.equal(compareScans(a, b).digest, compareScans(structuredClone(a), structuredClone(b)).digest); assert.ok(!JSON.stringify(compareScans(a, b)).includes(baseOf('blind-3').capture.zone));
});
test('every issue names the reads that answer it again', () => {
  const a = assessPosture([report(0, (c) => { for (const k of Object.keys(c)) if (c[k]?.state) c[k] = { state: 'unknown', reason: 'rate_limited' }; })], { clock: { nowMs: () => T } });
  assert.equal(a.issues.length, CONTROLS.filter((c) => a.issues.some((i) => i.control === c.id)).length); assert.ok(a.issues.length > 20 && a.issues.every((i) => i.action.reads.length > 0 && i.action.execution === 'disabled'));
});
test('what became of an accepted risk is said, also when nobody could look or the baseline changed', () => {
  const now = (...edits: ((c: any, b: any) => void)[]) => compareScans(report(0, both(expose, excuse)), report(30, both(...edits))).acceptances;
  for (const [want, edits] of [['open', [expose, excuse]], ['not_answered', [deny, excuse]], ['gone', [excuse]], ['not_comparable', [relax, excuse]], ['open', [expose]]] as const) assert.deepEqual(now(...edits), [{ control: ID, resource: 'app', now: want }], want);
  assert.deepEqual(compareScans(report(0, both(expose, excuse)), report(10, both(expose, excuse))).acceptances.map((a) => a.now), ['accepted']); assert.deepEqual(compareScans(report(0, expose), report(10)).acceptances, []);
});

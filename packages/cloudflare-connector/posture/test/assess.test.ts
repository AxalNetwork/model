/** Several reports of one zone: contradictions, evidence that ends, and the proof that a change fixed something. All inputs are synthetic. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assessPosture, checkPosture, CONTROLS, remediationProof, type Assessment, type Baseline, type Capture, type PostureIssue, type PostureReport } from '../index.ts';

const base = JSON.parse(readFileSync(new URL('../cases/base-3.json', import.meta.url), 'utf8')) as { capture: Capture; baseline: Baseline };
const T = Date.parse('2026-12-20T12:00:00.000Z'); const MINUTE = 60_000; const DAY = 86_400_000; const time = (minutes: number): string => new Date(T + minutes * MINUTE).toISOString(); const clock = (minutes: number) => ({ nowMs: () => T + minutes * MINUTE });
const report = (minutes: number, edit: (c: any, b: any) => void = () => {}): PostureReport => { const { capture, baseline } = structuredClone(base); capture.readAt = time(minutes); edit(capture, baseline); return checkPosture(capture, baseline); };
const expose = (c: any): void => { c.dns.value.records[1].proxied = false; }; const deny = (c: any): void => { c.dns = { state: 'unknown', reason: 'permission_denied' }; };
const hint = (c: any): void => { c.workers.value[0].bindings.push({ type: 'plain_text', name: 'PAYMENT_SECRET', text: 'synthetic-value-1234' }); };
const excuse = (expires: number) => (c: any, b: any): void => { expose(c); b.exceptions = [{ control: ID, resource: 'app', reason: 'x', approvedBy: 'human:owner-1', expiresAt: time(expires) }]; };
const ID = 'dns.origin_exposed';
const look = (list: PostureReport[], now = 30, o: { maxAgeMs?: number; changedAt?: string } = {}): Assessment => assessPosture(list, { clock: clock(now), ...o });
const issue = (a: Assessment, control = ID): PostureIssue[] => a.issues.filter((i) => i.control === control); const brief = (a: Assessment, control = ID) => issue(a, control).map((i) => [i.state, i.confidence, i.reasons, i.action.next]);

test('a fresh finding becomes one issue with everything that a person needs', () => {
  const r = report(0, expose); const a = look([r]); const [i] = issue(a); assert.deepEqual(brief(a), [['verified', 'high', [], 'plan']]);
  assert.deepEqual([i!.severity, i!.resource, i!.validUntil, i!.action.owner, i!.action.execution], ['high', 'app', time(60), 'dns-operator', 'disabled']); const [e] = i!.evidence; const f = r.findings.find((x) => x.control === ID)!;
  assert.deepEqual([e!.digest, e!.readAt, e!.field, e!.reads], [f.evidence.digest, time(0), f.evidence.field, f.provenance.reads]); assert.equal(a.clean, false); assert.equal(e!.report, a.reports[0]);
  assert.ok(!JSON.stringify(a).includes(base.capture.zone)); for (const record of (base.capture.dns as any).value.records) if (record.content.length > 5) assert.ok(!JSON.stringify(a).includes(record.content));
});
test('a clean zone has no issue, and a report without age is not clean for ever', () => { assert.deepEqual([look([report(0)]).issues, look([report(0)]).clean], [[], true]); const old = look([report(0)], 61); assert.equal(old.clean, false); assert.equal(old.counts.unknown, CONTROLS.length); });
test('what nobody could read is an issue of its own, and never good news', () => {
  const a = look([report(0, deny)]); const dns = a.issues.filter((i) => i.control.startsWith('dns.')); assert.ok(dns.length > 1 && dns.every((i) => i.state === 'unknown' && i.resource === null && i.action.next === 'get_access' && i.evidence.length === 0)); assert.equal(a.clean, false);
  assert.equal(brief(look([report(0, (c) => { c.dns = { state: 'unknown', reason: 'rate_limited' }; })]))[0]?.[3], 'read_again');
  const part = look([report(0, (c) => { expose(c); c.dns.complete = false; })]); assert.deepEqual(brief(part).sort(), [['unknown', 'low', ['SECTION_INCOMPLETE'], 'read_again'], ['verified', 'high', ['MORE_COULD_BE_HIDDEN'], 'plan']]);
});
test('a hint stays a hint', () => assert.deepEqual(brief(look([report(0, hint)]), 'worker.secret_in_plain_text'), [['suspected', 'low', ['ONLY_A_HINT'], 'confirm']]));
test('two readings that disagree stay open, whichever one is newer', () => {
  assert.deepEqual(brief(look([report(0, expose), report(10)])), [['conflicting', 'low', ['NEWEST_READING_DIFFERS'], 'compare_readings']]);
  assert.deepEqual(brief(look([report(0), report(10, expose)])), [['verified', 'medium', ['EARLIER_READING_DIFFERS'], 'plan']]);
  assert.equal(brief(look([report(0), report(0, expose)]))[0]?.[0], 'conflicting', 'both at one instant'); assert.ok(brief(look([report(0, expose), report(10, deny)])).some((x) => x[0] === 'conflicting' && (x[2] as string[]).includes('NEWEST_READING_UNKNOWN')));
  assert.deepEqual(look([report(0, expose), report(10)]), look([report(10), report(0, expose)])); assert.deepEqual(look([report(0), report(0, expose), report(0, hint)]), look([report(0, hint), report(0, expose), report(0)])); assert.equal(look([report(0, expose), report(0, expose)]).reports.length, 1);
});
test('readings from before a known change are history', () => {
  assert.deepEqual(brief(look([report(0, expose), report(10)], 30, { changedAt: time(5) })), []); assert.equal(brief(look([report(0, expose), report(10)], 30, { changedAt: time(0) })).length, 0);
  const none = look([report(0, expose)], 30, { changedAt: time(5) }); assert.equal(none.clean, false); assert.deepEqual(brief(none), [['unknown', 'low', ['NO_FRESH_REPORT'], 'read_again']]);
});
test('old evidence is stale and not gone, unless a newer reading looked', () => {
  assert.deepEqual(brief(look([report(0, expose)], 61)).map((x) => x[0]).sort(), ['stale', 'unknown']); assert.deepEqual(brief(look([report(0, expose)], 60)).map((x) => x[0]), ['verified']);
  assert.deepEqual(brief(look([report(0, expose), report(90)], 100)), []); assert.ok(brief(look([report(0, expose), report(90, deny)], 100)).some((x) => x[0] === 'stale'));
});
test('an accepted risk is listed with its end, and comes back when that has passed', () => {
  const later = look([report(0, excuse(30 * 1440))]); assert.deepEqual([brief(later), later.accepted.map((x) => [x.resource, x.ends]), later.clean], [[], [['app', 'later']], true]);
  assert.deepEqual([0, 1].map((m) => look([report(0, excuse(14 * 1440 + m))], 0).accepted[0]?.ends), ['soon', 'later']); assert.ok(14 * 1440 * MINUTE === 14 * DAY);
  const ended = look([report(0, excuse(20))], 30); assert.deepEqual([brief(ended), ended.accepted, ended.clean], [[['verified', 'medium', ['EXCEPTION_ENDED_AFTER_THE_READ'], 'read_again']], [], false]);
  // The exception holds for one state of the section. The older reading had another state, so it shows the finding.
  const pinned = (extra: boolean) => (c: any, b: any): void => { excuse(20)(c, b); b.exceptions[0].evidence = report(0, expose).findings.find((f) => f.control === ID)!.evidence.digest; if (extra) c.dns.value.dnssec = 'pending'; };
  const both = [report(0, pinned(true)), report(10, pinned(false))]; assert.ok(both[0]!.findings.some((f) => f.control === ID) && !both[1]!.findings.some((f) => f.control === ID)); assert.deepEqual([brief(look(both, 15)), brief(look(both, 30))[0]?.[2]], [[], ['EXCEPTION_ENDED_AFTER_THE_READ']]);
});
test('reports of another zone, another baseline or the future are refused', () => {
  const zone = report(0, (c) => { c.zone = 'other.test'; }); const weaker = report(0, (_, b) => { b.dnssec = false; }); const { zone: _, ...old } = report(0);
  for (const [list, code] of [[[], 'NOTHING_TO_ASSESS'], [[report(0), zone], 'REPORTS_NOT_COMPARABLE'], [[old as PostureReport], 'REPORTS_NOT_COMPARABLE'], [[report(0), weaker], 'BASELINE_CHANGED'], [[report(31)], 'EVIDENCE_FROM_THE_FUTURE']] as [PostureReport[], string][]) assert.throws(() => look(list), { code });
  assert.equal(weaker.baseline, report(0).baseline, 'the version is the same, and the digest is not');
});

const before = report(0, expose); const finding = before.findings.find((f) => f.control === ID)!.id;
const proof = (after: PostureReport[], now = 30, from = before, id = finding) => { const p = remediationProof(from, after, { finding: id, changedAt: time(5), clock: clock(now) }); return [p.verdict, p.reasons]; };
test('a fix is proven only by a later reading with the same questions', () => {
  assert.deepEqual(proof([report(10)]), ['fixed', []]); assert.deepEqual(proof([report(10, expose)]), ['still_there', []]);
  assert.deepEqual(proof([]), ['unproven', ['NO_LATER_REPORT']]); assert.deepEqual(proof([report(5)]), ['unproven', ['READ_BEFORE_CHANGE']]); assert.deepEqual(proof([report(10)], 71), ['unproven', ['EVIDENCE_TOO_OLD']]); assert.deepEqual(proof([report(40)]), ['unproven', ['EVIDENCE_TOO_OLD']]);
  assert.deepEqual(proof([report(10, deny)]), ['unproven', ['CONTROL_NOT_ANSWERED']]); assert.deepEqual(proof([report(10, (c) => { c.dns.complete = false; })]), ['unproven', ['CONTROL_NOT_ANSWERED']]); assert.deepEqual(proof([report(10, (c) => { c.zone = 'other.test'; })]), ['unproven', ['OTHER_ZONE']]);
  assert.deepEqual(proof([report(10), report(11, expose)]), ['still_there', ['READINGS_DIFFER']]); assert.deepEqual(proof([report(10), report(11, deny)]), ['unproven', ['CONTROL_NOT_ANSWERED']]); assert.deepEqual(proof([report(10)], 30, report(6, expose)), ['unproven', ['FIRST_REPORT_AFTER_CHANGE']]);
  assert.throws(() => proof([report(10)], 30, before, 'pos_none'), { code: 'FINDING_UNKNOWN' });
});
test('a weaker baseline or an exception fixes nothing', () => {
  assert.deepEqual(proof([report(10, (c, b) => { expose(c); const host = Object.values(b.hosts).find((h: any) => h.alias === 'app') as any; host.expose = 'dns_only'; })]), ['unproven', ['BASELINE_CHANGED']]);
  assert.deepEqual(proof([report(10, excuse(9000))]), ['unproven', ['BASELINE_CHANGED']]);
  const same = report(0, (c, b) => { excuse(9000)(c, b); b.exceptions[0].evidence = 'x'; }); const own = same.findings.find((f) => f.control === ID)!.id; assert.deepEqual(proof([report(10, (c, b) => { excuse(9000)(c, b); b.exceptions[0].evidence = 'x'; })], 30, same, own), ['still_there', []]);
});
test('one of two places can be fixed while the other one still has the problem', () => {
  const two = (c: any): void => { for (const r of c.dns.value.records) r.proxied = false; }; const first = report(0, two); const mine = first.findings.filter((f) => f.control === ID); assert.ok(mine.length > 1); const app = mine.find((f) => f.resource === 'app')!; const other = mine.find((f) => f.resource !== 'app')!;
  const later = report(10, (c) => { two(c); expose(c); c.dns.value.records[1].proxied = true; }); assert.ok(later.findings.some((f) => f.control === ID));
  assert.deepEqual([proof([later], 30, first, app.id)[0], proof([later], 30, first, other.id)[0]], ['fixed', 'still_there']);
  const part = report(10, (c) => { two(c); c.dns.value.records[1].proxied = true; c.dns.complete = false; }); assert.deepEqual(proof([part], 30, first, app.id), ['unproven', ['CONTROL_NOT_ANSWERED']], 'a page is missing, and the record could be on it');
});
test('an accepted risk whose time is over stays open until somebody looked again', () => {
  const both = (a: (c: any, b: any) => void) => (c: any, b: any): void => { excuse(20)(c, b); a(c, b); }; const first = report(0, excuse(20)); const blind = report(15, both(deny));
  assert.deepEqual(brief(look([first, blind], 19)).filter((x) => x[2]?.includes('EXCEPTION_ENDED_AFTER_THE_READ' as never)), [], 'it still holds');
  const said = issue(look([blind, first], 21)).find((i) => i.resource === 'app'); assert.deepEqual([said?.state, said?.reasons, said?.action.next, said?.validUntil], ['unknown', ['EXCEPTION_ENDED_AFTER_THE_READ'], 'read_again', time(60)]);
  assert.ok(issue(look([first], 61)).some((i) => i.resource === 'app'), 'also when every report is old');
  assert.deepEqual(issue(look([first, report(15, (_, b) => { excuse(20)({ dns: { value: { records: [0, {}] } } }, b); })], 21)), [], 'a later look did not find it');
});
test('controls that the baseline does not ask for are named', () => {
  assert.deepEqual(look([report(0)]).notAsked.includes('dns.dnssec_off'), false); const less = look([report(0, (c, b) => { b.dnssec = false; c.dns.value.dnssec = 'disabled'; })]);
  assert.deepEqual([less.clean, less.notAsked.includes('dns.dnssec_off')], [true, true]);
});

test('a report of the same domain in a different connector scope cannot prove a fix', () => {
  const scoped = (c: Capture, scope: string): void => { Object.assign(c, { scope }); };
  const a = report(0, (c) => { expose(c); scoped(c, `sha256:${'a'.repeat(64)}`); });
  const b = report(10, (c) => scoped(c, `sha256:${'b'.repeat(64)}`));
  assert.equal(a.zone, b.zone);
  assert.throws(() => look([a, b]), { code: 'REPORTS_NOT_COMPARABLE' });
  assert.deepEqual(proof([b], 30, a), ['unproven', ['OTHER_ZONE']]);
  assert.deepEqual(proof([report(10)], 30, a), ['unproven', ['OTHER_ZONE']]);
});

test('an expired false-positive exception does not turn a hint into verified exposure', () => {
  const control = 'worker.secret_in_plain_text';
  const sample = report(0, hint).findings.find((f) => f.control === control)!;
  const redacted = report(0, (c, b) => {
    hint(c);
    b.exceptions = [{ control, resource: c.workers.value[0].script, reason: 'synthetic review', approvedBy: 'human:owner-1', expiresAt: time(20), evidence: sample.evidence.digest, field: sample.evidence.field, verdict: 'false_positive' }];
  });
  assert.equal(redacted.exceptions[0]?.verdict, 'false_positive');
  assert.deepEqual(brief(look([redacted], 20), control), [['unknown', 'low', ['EXCEPTION_ENDED_AFTER_THE_READ'], 'read_again']]);
});

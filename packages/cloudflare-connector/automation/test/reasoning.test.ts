/** What may be said about an incident, and what contradictory evidence must not prove (#36, #40, #138). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, ManualClock, scanValue, toUtc } from '#shared';
import { classify, detect, healthOf, reasonAbout, recoveryOf, STATEMENT_KINDS, type Incident, type Reasoning, type Verdict } from '../index.ts';
import type { Observation } from '../../observations/index.ts';
import { cache, calm, change, dead, live, PARTS, REASONED, story, version, worker, type Reasoned } from '../../testing/reasoned-incidents.ts';
import { NOW, point } from '../../testing/scenarios.ts';

const HOUR = 3_600_000; const clock = (): ManualClock => new ManualClock(NOW);
const past = (list: readonly Observation[]): Verdict[] => [1, 2, 3, 4].flatMap((n) => detect(list.filter((o) => Date.parse(o.window.to) <= NOW - n * HOUR).map((o) => ({ ...o, freshness: { ...o.freshness, staleAt: toUtc(NOW + HOUR) } })), clock()));
const look = (s: Reasoned, observations: readonly Observation[] = s.observations): { incidents: Incident[]; tell: (i: Incident, more?: Partial<Parameters<typeof reasonAbout>[0]>) => Reasoning } => {
  const releases = { 'dev-account/site-dev': s.history }; const verdicts = detect(observations, clock()); const before = past(observations);
  return { incidents: classify(verdicts, { topology: PARTS, releases, before }), tell: (incident, more = {}) => reasonAbout({ project: 'model', incident, verdicts, before, topology: PARTS, releases, infrastructure: s.infrastructure, context: s.context, ...more }) };
};
const find = (id: string): Reasoned => REASONED.find((s) => s.id === id)!;

for (const s of REASONED) test(`${s.id}: ${s.title}`, () => {
  const { incidents, tell } = look(s); assert.equal(s.origin, 'authored-synthetic'); assert.equal(incidents.length, s.expect.incidents); const all = incidents.map((i) => tell(i));
  for (const [kind, code, resource, limit] of s.expect.says) assert.ok(all[0]!.statements.some((x) => x.kind === kind && x.code === code && x.resource === resource && (!limit || x.limits.includes(limit))), `${kind} ${code} ${resource} in ${JSON.stringify(all[0]!.statements, null, 1)}`);
  for (const r of all) {
    assert.equal(r.cause, 'not_established'); assert.deepEqual(r.statements.filter((x) => s.expect.never.includes(x.kind)), []); assert.ok(r.statements.some((x) => x.kind === 'observed')); assert.deepEqual(scanValue(r), []);
    for (const x of r.statements) { assert.ok(STATEMENT_KINDS.includes(x.kind)); if (x.kind === 'supported_correlation') assert.deepEqual(x.limits, []); if (x.kind === 'possible_explanation') assert.ok(x.limits.length > 0, 'a weaker statement says why it is weaker'); }
    const { digest, ...body } = r; assert.equal(digestOf(body), digest);
  }
});
test('the order of arrival and repeated readings change no word', () => {
  for (const s of REASONED) { const [a, b] = [look(s), look({ ...s, context: [...s.context, ...s.context].reverse() }, [...s.observations, ...s.observations.map((o) => structuredClone(o))].reverse())]; assert.deepEqual(b.incidents, a.incidents, s.id); assert.deepEqual(b.incidents.map((i) => b.tell(i)), a.incidents.map((i) => a.tell(i)), s.id); }
});
test('each reason that weakens an explanation is named, and no other', () => {
  const told = (observations: Observation[], more: Parameters<typeof story>[3], before?: (v: Verdict) => Verdict): Record<string, [string, string[]]> => {
    const s = story('x', 'x', observations, more, []); const { incidents: [i], tell } = look(s); const r = tell(i!, before ? { before: past(observations).map(before) } : {});
    return Object.fromEntries(r.statements.filter((x) => x.kind === 'possible_explanation' || x.kind === 'supported_correlation').map((x) => [`${x.resource} ${x.from}`, [x.kind, x.limits]]));
  };
  const at = (hours: number, name = 'cache'): string => `${name} ${toUtc(NOW - hours * HOUR)}`; const supported = ['supported_correlation', []]; const possible = (...limits: string[]) => ['possible_explanation', limits]; const bad = [...calm(), ...worker(900)];
  const [kv, late] = [change('cache', 1, 1), change('jobs', 0.8, 0.4)];
  assert.deepEqual(told(bad, { changes: [kv] }), { [at(1)]: supported });
  assert.deepEqual(told(bad, { changes: [kv, late] }), { [at(1)]: supported }, 'a change during the incident is no rival');
  assert.deepEqual(told(bad, { changes: [kv], history: live(version('b', 5)) }), { [at(1)]: supported, [at(5, 'site-dev')]: possible('ANOTHER_CHANGE_FITS_TOO', 'NORMAL_UNDER_THIS_VERSION') }, 'nor is one that the numbers speak against');
  assert.deepEqual(told(bad, { changes: [kv, change('files', 3, 2, 'unproven')] }), { [at(1)]: possible('NOT_EVERYTHING_WAS_READ') });
  assert.deepEqual(told(worker(900), { changes: [kv] }), { [at(1)]: possible('NOT_SHOWN_NORMAL_BEFORE') }); assert.deepEqual(told([...bad, dead(40)], { changes: [kv] }), { [at(1)]: possible('NOT_SHOWN_NORMAL_BEFORE') }, 'one of two alarms has no earlier reading');
  assert.deepEqual(told(bad, { changes: [kv] }, (v) => ({ ...v, contested: ['READS_DIFFER'] })), { [at(1)]: possible('NOT_SHOWN_NORMAL_BEFORE') }, 'contradictory numbers show nothing');
  assert.deepEqual(told([...calm(3), ...worker(800, 2), ...worker(900)], { changes: [kv] }), { [at(1)]: possible('ALREADY_BAD_BEFORE') });
  assert.deepEqual(told(bad, { changes: [change('cache', 5, 5)] }), { [at(5)]: possible('NORMAL_AFTER_THE_CHANGE') }); assert.deepEqual(told(bad, { changes: [change('cache', 3, 3)] }), { [at(3)]: supported }, 'two good hours are not enough to clear it');
  assert.deepEqual(told(bad, { history: live(version('a', 1)) }), { [at(1, 'site-dev')]: possible('SAME_VERSION') });
});
test('a lower bound, an unread list and an unreadable database are said as they are', () => {
  const lines = (id: string, more = {}): string[] => { const { incidents: [i], tell } = look(find(id)); return tell(i!, more).statements.map((x) => `${x.code} ${x.resource} ${x.detail}`); };
  assert.ok(lines('why-17').includes('OVER_THE_LIMIT jobs queue.dead_letters: at least 12 messages')); assert.ok(!lines('why-5', { releases: {} }).some((x) => x.startsWith('NOTHING_CHANGED')));
  const reading = cache(3); const database = { ...reading, signal: 'd1.activity', metric: 'read_queries', labels: {}, resource: { ...reading.resource, alias: 'main-db', kind: 'd1' as const } }; assert.ok(!lines('why-1').some((x) => x.startsWith('UNSUPPORTED'))); assert.ok(lines('why-1', { context: [database] }).includes('UNSUPPORTED_SIGNAL main-db d1.failed_queries: NOT_DOCUMENTED'));
});
test('similar names, another account and another environment stay out of the story', () => {
  const s = find('why-1'); const { incidents: [i], tell } = look(s); const plain = tell(i!); const other = (over: object): Observation => { const o = cache(7); return { ...o, resource: { ...o.resource, ...over } }; };
  for (const over of [{ alias: 'cache-2' }, { account: 'other' }, { environment: 'production' }]) assert.equal(tell(i!, { context: [other(over)] }).digest, plain.digest, JSON.stringify(over)); assert.notEqual(tell(i!, { context: [cache(7)] }).digest, plain.digest);
});

const errors = (n: number, over: Partial<Parameters<typeof point>[0]> = {}): Observation => point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: n, unit: 'errors', hoursAgo: 1, ...over }, NOW + 2 * HOUR);
const requests = (value: number, over = {}): Observation => point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value, hoursAgo: 1, ...over }, NOW + 2 * HOUR);
const later = (o: Observation, value: number): Observation => ({ ...o, id: `${o.id}b`, value: { state: 'observed', value }, freshness: { ...o.freshness, readAt: toUtc(Date.parse(o.freshness.readAt) + 60_000) } });
test('good numbers that contradict each other neither end an incident nor make a service healthy', () => {
  const { incidents: [incident], tell } = look(find('why-1')); const at = new ManualClock(NOW + 2 * HOUR + 120_000); const end = (list: Observation[]) => recoveryOf(incident!, detect(list, at), { clock: at, history: undefined, change: null });
  const good = [requests(5_000), errors(3)]; assert.equal(end(good).state, 'recovered'); assert.equal(end([...good, ...good.map((o) => structuredClone(o))]).state, 'recovered', 'a copy is no contradiction');
  const twice = [...good, later(good[0]!, 5_100), later(good[1]!, 4)]; const v = detect(twice, at).find((x) => x.rule === 'worker.error_share')!; assert.deepEqual([v.state, v.contested], ['normal', ['READS_DIFFER']], 'both reads are fine, and they differ');
  assert.deepEqual([end(twice).state, end(twice).alarms[0]!.reason], ['unproven', 'EVIDENCE_CONFLICTS']);
  const site = { account: 'dev-account', resource: 'site-dev', environment: 'development' as const, rule: 'worker.error_share' }; assert.equal(healthOf([site], detect(good, at)).state, 'healthy'); assert.deepEqual(healthOf([site], detect(twice, at)), { state: 'unknown', problems: [], open: ['worker.error_share of dev-account/site-dev (development): EVIDENCE_CONFLICTS'] });
  const [a, b] = [detect(good, at), detect([later(good[0]!, 5_100), later(good[1]!, 4)], at)]; assert.equal(recoveryOf(incident!, [...a, ...b], { clock: at, history: undefined, change: null }).alarms[0]!.reason, 'EVIDENCE_CONFLICTS', 'also when each came from a look of its own');
  const told = tell(incident!, { verdicts: detect(twice, at), recovery: end(twice) }).statements; assert.ok(!told.some((x) => x.kind === 'verified_recovery')); assert.ok(told.some((x) => x.kind === 'missing_evidence' && x.code === 'RECOVERY_UNPROVEN')); assert.ok(told.some((x) => x.code === 'EVIDENCE_CONFLICTS'));
  assert.deepEqual(tell(incident!, { recovery: end(good) }).statements.filter((x) => x.kind === 'verified_recovery').map((x) => [x.code, x.limits]), [['EVERY_ALARM_IS_NORMAL', ['THE_REASON_IS_NOT_KNOWN']]]);
  const bad = tell(incident!, { recovery: end([requests(5_000), errors(900)]) }).statements; assert.ok(bad.some((x) => x.kind === 'observed' && x.code === 'STILL_BAD')); assert.ok(!bad.some((x) => x.kind === 'verified_recovery'));
});
test('a hint does not stop a recovery, and a contradicted total does', () => {
  const at = new ManualClock(NOW + 2 * HOUR); const log = (metric: string, value: number): Observation => point({ signal: 'worker.log_errors', metric, resource: 'site-dev', value, unit: 'events', hoursAgo: 1 }, NOW + 2 * HOUR); const v = (list: Observation[]): Verdict => detect(list, at).find((x) => x.rule === 'worker.error_share')!;
  assert.deepEqual(v([requests(5_000), errors(0), log('error_events', 3)]).contested, []);
  const parts = [requests(100, { labels: { status: 'success' } }), requests(90, { labels: { status: 'canceled' } })]; assert.deepEqual(v([requests(150), errors(0), ...parts]).contested, ['PARTS_ABOVE_TOTAL']);
});
test('two answers of one instant decide nothing, in either order', () => {
  const at = new ManualClock(NOW + 2 * HOUR); const [low, high] = [{ ...errors(3), id: 'obs_a' }, { ...errors(900), id: 'obs_b' }]; const say = (list: Observation[]) => { const v = detect(list, at).find((x) => x.rule === 'worker.error_share')!; return [v.state, v.reason]; };
  for (const list of [[low, high], [high, low]]) for (const names of [['obs_a', 'obs_b'], ['obs_b', 'obs_a']]) assert.deepEqual(say([requests(5_000), ...list.map((o, i) => ({ ...o, id: names[i]! }))]), ['unknown', 'CONFLICTING']);
  const calmTwins = [{ ...errors(3), id: 'obs_a' }, { ...errors(4), id: 'obs_b' }, requests(5_000)]; assert.deepEqual(detect(calmTwins.toReversed(), at), detect(calmTwins, at), 'and the evidence is the same as well');
  assert.deepEqual(say([requests(5_000), { ...requests(90), id: 'obs_t' }, errors(300)]), ['unknown', 'CONFLICTING'], 'two totals');
  assert.deepEqual(say([requests(5_000), { ...requests(5_000), id: 'obs_t' }, errors(300)]), ['anomaly', 'SHARE_OVER_LIMIT'], 'the same total twice');
});
test('a day is no baseline for an hour', () => {
  const at = new ManualClock(NOW + 2 * HOUR); const cpu = (value: number, hoursAgo: number, hours = 1): Observation => { const o = point({ signal: 'worker.invocations', metric: 'cpu_p99', resource: 'site-dev', value, unit: 'microseconds', hoursAgo }, NOW + 2 * HOUR); return { ...o, id: `${o.id}${hours}`, window: { from: toUtc(Date.parse(o.window.to) - hours * HOUR), to: o.window.to } }; };
  const say = (hours: number) => detect([cpu(90_000, 1), ...[2, 3, 4, 5, 6].map((n) => cpu(9_000, n, hours))], at)[0]!.reason; assert.deepEqual([say(1), say(24)], ['OVER_BASELINE', 'TOO_LITTLE_HISTORY']);
});
test('every resource is looked up once, however many there are', () => {
  const work = (n: number): number => { let reads = 0; const list = Array.from({ length: n }, (_, i) => [errors(3, { resource: `r${i}` }), requests(500, { resource: `r${i}` })]).flat().map((o) => new Proxy(o, { get: (t, k) => { reads += 1; return Reflect.get(t, k) as unknown; } })); assert.equal(detect(list, new ManualClock(NOW + 2 * HOUR), [{ id: 'worker.error_share', signal: 'worker.invocations', metric: 'errors', labels: {}, kind: 'share', of: 'requests', threshold: 0.02, minimum: 20 }]).length, n); return reads / n; };
  const [small, large] = [work(50), work(500)]; assert.ok(large < small * 1.5, `${small} and ${large}`);
});

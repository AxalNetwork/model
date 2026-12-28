/** Lost traffic, and doubt: whatever happens to a reading, it never looks like recovery or health (#36, #102). All numbers are invented. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, toUtc } from '#shared';
import { classify, detect, detectStored, handOver, healthOf, propose, recoveryOf, RULES, TRAFFIC_RULES, type Incident, type Verdict } from '../index.ts';
import { reconcile, seal, unknown, type Observation } from '../../observations/index.ts';
import { look, NOW, point, SCENARIOS, TOPOLOGY } from '../../testing/scenarios.ts';
import { legacyOf, textOf } from '../../testing/stored-records.ts';

const HOUR = 3_600_000; const clock = new ManualClock(NOW + HOUR);
const traffic = (last: number | Observation['value'], before = [5_000, 5_200, 4_900, 5_100, 5_000], over: Partial<Parameters<typeof point>[0]> = {}): Observation[] => [...before.map((value, i) => point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value, hoursAgo: i + 2, ...over })), point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: last, ...over })];
const lost = (list: Observation[]): Verdict => { const [v] = detect(list, new ManualClock(NOW), TRAFFIC_RULES); assert.ok(v); return v; };
const says = (list: Observation[]) => { const v = lost(list); return [v.state, v.reason]; };

test('a site that hardly anybody reaches is an incident, although no request fails', () => {
  const list = [...traffic(3), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: 0, unit: 'errors' })]; assert.deepEqual(detect(list, new ManualClock(NOW)).filter((v) => v.metric === 'errors').map((v) => v.state), ['normal'], 'the other rules see nothing');
  const verdicts = detect(list, new ManualClock(NOW), [...RULES, ...TRAFFIC_RULES]); const [incident, ...rest] = classify(verdicts, { topology: TOPOLOGY, releases: {}, before: [] }) as [Incident]; assert.deepEqual([incident.class, rest.length], ['traffic-loss', 0]);
  const p = propose(incident, { clock, diagnosis: null, previousArtifact: null }); assert.deepEqual([p.change, p.owner], [null, 'platform-operator']);
  const v = lost(list); assert.deepEqual([v.expected, v.threshold, v.value], [5_000, 500, 3]);
  const kept = handOver([v], 'p', { releases: {}, commits: {} }, { admit: () => {} }); assert.deepEqual([kept.sent, kept.dropped], [[], { 'no-signal': 1 }]);
});
test('a drop needs a real comparison, and no rows are not zero', () => {
  assert.deepEqual([says(traffic(500)), says(traffic(501)), says(traffic(0))], [['anomaly', 'FAR_BELOW_BASELINE'], ['normal', 'NEAR_BASELINE'], ['anomaly', 'FAR_BELOW_BASELINE']]);
  assert.deepEqual(says(traffic(unknown('no_rows'))), ['unknown', 'NO_ROWS']); assert.deepEqual(says(traffic(unknown('gaps', 2))), ['unknown', 'GAPS']); assert.deepEqual(says(traffic(3, [5_000, 5_000])), ['unknown', 'TOO_LITTLE_HISTORY']);
  assert.deepEqual([says(traffic(3, [999, 999, 999, 999, 999])), says(traffic(3, [1_000, 1_000, 1_000, 1_000, 1_000]))], [['unknown', 'TOO_LITTLE_TRAFFIC'], ['anomaly', 'FAR_BELOW_BASELINE']]);
  assert.deepEqual(says(traffic(300, undefined, { sampling: { state: 'sampled', interval: 100 } })), ['unknown', 'SAMPLE_TOO_SMALL'], 'three stored rows are no measurement');
  assert.deepEqual(says(traffic(3, undefined, { signal: 'http.status', resource: 'site-host' })), ['anomaly', 'FAR_BELOW_BASELINE']);
  const small = detect([...traffic(3, [10, 10, 10, 10, 10]), point({ signal: 'worker.invocations', metric: 'requests', labels: { status: 'exceededResources' }, resource: 'site-dev', value: 50 })], new ManualClock(NOW), [...RULES, ...TRAFFIC_RULES]);
  assert.deepEqual(classify(small, { topology: TOPOLOGY, releases: {}, before: [] })[0]?.missing.filter((m) => m.startsWith('traffic.lost')), [], 'reading a small site again would not help');
});

/** The same readings one hour later. */
const later = (o: Observation): Observation => { const move = (t: string): string => toUtc(Date.parse(t) + HOUR); return seal({ ...o, window: { from: move(o.window.from), to: move(o.window.to) }, freshness: { readAt: move(o.freshness.readAt), windowEnd: move(o.freshness.windowEnd), staleAt: move(o.freshness.staleAt) } }); };
/** Everything that can go wrong with one reading, as the stored texts that remain of it. */
const DOUBTS: Record<string, (o: Observation) => string[]> = {
  'without a number': (o) => [textOf(seal({ ...o, value: unknown('gaps') }))], 'as a lower bound of zero': (o) => [textOf(seal({ ...o, value: unknown('gaps', 0) }))], 'after it went stale': (o) => [textOf(seal({ ...o, freshness: { ...o.freshness, staleAt: o.freshness.readAt } }))],
  'with the old identifier and no receipt': (o) => [textOf(legacyOf(o))], 'with an identifier of something else': (o) => [textOf({ ...o, metric: 'other' })], 'twice, once with a good zero': (o) => [textOf(o), textOf({ ...o, value: { state: 'observed', value: 0 } })],
  'for another account': (o) => [textOf(seal({ ...o, resource: { ...o.resource, account: 'other' } }))], 'for another environment': (o) => [textOf(seal({ ...o, resource: { ...o.resource, environment: 'staging' } }))], 'as a damaged text': (o) => [textOf(o).slice(1)], 'not at all': () => [],
};
for (const [name, doubt] of Object.entries(DOUBTS)) test(`a bad reading that arrives ${name} is no recovery and no health`, () => {
  let looked = 0;
  for (const s of SCENARIOS) for (const incident of look(s).incidents) {
    const next = s.observations.map(later); const newest = next.filter((o) => o.window.to > toUtc(NOW)); const required = incident.alarms; const all = next.filter((o) => !newest.includes(o)).map(textOf);
    // Each reading on its own, and all of them together.
    for (const doubted of [...newest.map((o) => [o]), newest]) {
      const stored = reconcile([...all, ...newest.flatMap((o) => (doubted.includes(o) ? doubt(o) : [textOf(o)]))]); const verdicts = detectStored(stored, clock);
      assert.notEqual(recoveryOf(incident, verdicts, { clock, history: undefined, change: null }).state, 'recovered', `${s.id}: ${doubted[0]?.metric}`); looked += 1;
      // With nothing at all of the newest hour, the hour before may still answer. `WINDOW_TOO_OLD` ends that after three hours.
      const silent = ['for another account', 'for another environment', 'not at all'].includes(name) && doubted.length === newest.filter((o) => o.signal === doubted[0]?.signal).length;
      if (!silent) assert.notEqual(healthOf(required, verdicts).state, 'healthy', `${s.id}: ${doubted[0]?.metric}`);
    }
  }
  assert.ok(looked > 80, `${looked} situations`);
});
test('a good reading that nobody can trust is no recovery either, and an undamaged one is', () => {
  const [incident] = look({ observations: [point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: 5_000 }), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: 900, unit: 'errors' })] }).incidents as [Incident];
  const good = [point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: 5_000 }), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: 3, unit: 'errors' })].map(later); const at = { clock, history: undefined, change: null };
  const state = (texts: string[]) => recoveryOf(incident, detectStored(reconcile(texts), clock), at).state; assert.equal(state(good.map(textOf)), 'recovered');
  for (const [name, doubt] of Object.entries(DOUBTS)) for (const o of good) assert.equal(state([...good.filter((x) => x !== o).map(textOf), ...doubt(o)]), 'unproven', `${o.metric} ${name}`);
});
test('only the same signal, resource and length of window can overtake a reading', () => {
  const at = new ManualClock(NOW); const one = (over: Partial<Parameters<typeof point>[0]>, hours = 1): Observation => { const o = point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: 5_000, ...over }); return seal({ ...o, window: { from: toUtc(Date.parse(o.window.to) - hours * HOUR), to: o.window.to } }); };
  const old = [one({ hoursAgo: 2 }), one({ hoursAgo: 2, metric: 'errors', value: 3, unit: 'errors' })]; const errors = (more: Observation[]) => detect([...old, ...more], at).filter((v) => v.rule === 'worker.error_share' && v.resource === 'site-dev').map((v) => [v.state, v.reason]);
  assert.deepEqual(errors([]), [['normal', 'WITHIN_LIMIT']]); assert.deepEqual(errors([one({})]), [['unknown', 'NEWER_WINDOW_UNREAD']]);
  for (const other of [one({}, 24), one({ signal: 'worker.log_errors', metric: 'log_events' }), one({ resource: 'other' }), one({ account: 'other' }), one({ environment: 'staging' })]) assert.deepEqual(errors([other]), [['normal', 'WITHIN_LIMIT']]);
  const [v] = detect(old, at).filter((x) => x.rule === 'worker.error_share') as [Verdict]; assert.deepEqual(handOver([{ ...v, kind: 'drop' }], 'p', { releases: {}, commits: {} }, { admit: () => {} }).dropped, { 'no-signal': 1 });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, toUtc } from '#shared';
import { attribute, compareRelease, coverageOf, freshness, observed, openReader, seal, toReading, unknown, type Measured, type Observation, type ReleaseHistory, type Wanted } from '../index.ts';
import { charge, grantsOf, HOUR, invocation, MockCloudflare, session, tagOf } from '../../testing/cloudflare.ts';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
type P = { account?: string; metric?: string; hoursAgo?: number; value: number | Measured; readHoursAgo?: number; aggregate?: Observation['aggregate']; resource?: string };
const at = (p: P): Observation => {
  const to = NOW - ((p.hoursAgo ?? 1) - 1) * HOUR; const window = { from: toUtc(to - HOUR), to: toUtc(to) };
  return seal({
    signal: 'worker.invocations', metric: p.metric ?? 'errors', labels: {}, window, value: typeof p.value === 'number' ? observed(p.value) : p.value, unit: p.metric === 'requests' ? 'requests' : 'errors', aggregate: p.aggregate ?? 'sum', series: [], sampling: { state: 'unsampled' }, completeness: { state: 'complete', expectedBuckets: 1, seenBuckets: 1 }, attribution: { state: 'direct' }, caveats: [],
    resource: { alias: p.resource ?? 'site', kind: 'worker', environment: 'production', account: p.account ?? 'one' }, freshness: freshness(NOW - (p.readHoursAgo ?? 0) * HOUR, window.to, HOUR), provenance: { template: 't', dataset: 'd', requestDigest: `sha256:${'0'.repeat(64)}`, responseDigest: null, requests: 1, verification: 'mock-only', documentation: 'x' },
  });
};
const clock = new ManualClock(NOW);
const want = (over: Partial<Wanted> = {}): Wanted => ({ account: 'one', resource: 'site', environment: 'production', kind: 'worker', signal: 'worker.invocations', metric: 'errors', maxLagMs: 3 * HOUR, ...over });

test('only a young number counts as current, and what nobody read is named', () => {
  const state = (o: Observation[], w = want()) => { const c = coverageOf([w], o, clock); return [c.items[0]?.state, c.items[0]?.reason, c.complete]; };
  assert.deepEqual(state([at({ value: 0 })]), ['current', null, true]); assert.deepEqual(state([]), ['missing', 'NOT_READ', false]);
  assert.deepEqual(state([at({ value: unknown('permission_denied') })]), ['unknown', 'PERMISSION_DENIED', false]);
  assert.deepEqual(state([at({ value: 0, readHoursAgo: 2 })]), ['stale', 'READ_TOO_LONG_AGO', false]); assert.deepEqual(state([at({ value: 0, hoursAgo: 9 })]), ['stale', 'WINDOW_TOO_OLD', false]);
  assert.deepEqual(state([at({ value: 0, hoursAgo: 2 }), at({ value: unknown('rate_limited') })]), ['unknown', 'RATE_LIMITED', false], 'an older number does not hide a newer unknown');
  assert.equal(coverageOf([], [], clock).complete, false, 'nothing wanted is no proof of anything');
});
test('the same alias in two accounts is two resources', () => {
  const c = coverageOf([want(), want({ account: 'two' })], [at({ value: 3 })], clock); assert.deepEqual(c.counts, { current: 1, stale: 0, unknown: 0, conflicting: 0, missing: 1, ambiguous: 0 }); assert.equal(c.complete, false);
});

const history = (over: Partial<Extract<ReleaseHistory, { state: 'read' }>> = {}): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), resource: SITE, deployments: [{ at: toUtc(NOW - 3.5 * HOUR), versions: [{ ref: 'new', percentage: 100 }] }, { at: toUtc(NOW - 90 * HOUR), versions: [{ ref: 'old', percentage: 100 }] }], ...over });
const SITE = { alias: 'site', kind: 'worker', environment: 'production', account: 'one' } as const;
const hours = [1, 2, 3, 4, 5, 6, 7]; const errors = hours.map((h) => at({ hoursAgo: h, value: h <= 3 ? 50 : 1 })); const requests = hours.map((h) => at({ hoursAgo: h, value: 1_000, metric: 'requests' }));
test('a release is compared only over windows with one version, and the cause stays open', () => {
  const r = compareRelease(errors, history(), { of: requests }); assert.ok(r.state === 'compared');
  assert.deepEqual([r.before, r.after, r.skipped, r.cause], [{ version: 'old', windows: 3, value: 0.001 }, { version: 'new', windows: 3, value: 0.05 }, { mixed: 1, unknown: 0 }, 'not_established']);
});
test('a release is not compared without a whole, comparable record', () => {
  const reason = (list: Observation[], h: ReleaseHistory, of = requests) => { const r = compareRelease(list, h, { of }); return r.state === 'unknown' ? r.reason : r.state; };
  assert.equal(reason(errors, { state: 'unknown', reason: 'permission_denied' }), 'HISTORY_UNKNOWN'); assert.equal(reason(errors, history({ complete: false })), 'HISTORY_UNKNOWN');
  const [live, old] = (history() as Extract<ReleaseHistory, { state: 'read' }>).deployments; const half = [{ ref: 'old', percentage: 50 }, { ref: 'new', percentage: 50 }];
  assert.equal(reason(errors, history({ deployments: [{ ...live!, versions: half }, old!] })), 'HISTORY_UNKNOWN'); assert.equal(reason(errors, history({ deployments: [live!, { ...old!, versions: half }] })), 'NO_EARLIER_VERSION');
  assert.equal(reason(errors, history({ deployments: [live!, { ...old!, versions: live!.versions }] })), 'SAME_VERSION'); assert.equal(reason(errors, history({ deployments: [live!] })), 'NO_EARLIER_VERSION');
  assert.equal(reason(errors.map((o) => (o.window.to === toUtc(NOW) ? { ...o, value: unknown('gaps', 9) } : o)), history()), 'TOO_FEW_WINDOWS', 'a lower bound is no number');
  assert.equal(reason(errors.slice(0, 5), history()), 'TOO_FEW_WINDOWS', 'one window of the old version');
  assert.equal(reason(errors, history(), requests.map((o) => ({ ...o, value: observed(0) }))), 'TOO_FEW_WINDOWS'); assert.equal(reason(errors, history(), requests.map((o) => ({ ...o, value: observed(1) }))), 'TOO_FEW_WINDOWS', 'more errors than requests');
  for (const odd of [at({ value: 1, account: 'two', hoursAgo: 9 }), at({ value: 1, resource: 'other', hoursAgo: 9 }), at({ value: 1, metric: 'requests', hoursAgo: 9 })]) assert.equal(reason([...errors, odd], history()), 'NOT_COMPARABLE');
  assert.equal(reason(errors.map((o) => ({ ...o, aggregate: 'max_of_buckets' as const })), history()), 'NOT_COMPARABLE'); assert.equal(reason([], history()), 'NOT_COMPARABLE');
  assert.equal(reason([...errors, ...hours.map((h) => at({ hoursAgo: h, value: unknown('truncated'), readHoursAgo: -0.1 }))], history()), 'TOO_FEW_WINDOWS', 'the newest read of a window counts');
});

const alpha = grantsOf('alpha'); const A = tagOf(alpha, 'alpha-account'); const span = { from: toUtc(NOW - 3 * HOUR), to: toUtc(NOW) };
function reader() { const port = new MockCloudflare(); const c = new ManualClock(NOW + HOUR); return { port, c, ...openReader({ session: session(alpha), port, clock: c }) }; }
test('counters that contradict each other give no number, and leave the others alone', async () => {
  const { port, graph } = reader();
  for (let h = 1; h <= 3; h += 1) port.add('workersInvocationsAdaptive', A, NOW - h * HOUR, { scriptName: 'api', status: 'success' }, invocation(100, h === 2 ? 101 : 0));
  const list = await graph.read('cf.worker.invocations', 'alpha-api', span); const of = (metric: string) => list.filter((o) => o.metric === metric);
  for (const m of ['requests', 'errors']) for (const o of of(m)) assert.deepEqual([o.value, o.completeness.state, o.series.length], [{ state: 'unknown', reason: 'inconsistent', lowerBound: null }, 'unknown', 0], m);
  assert.equal(of('subrequests')[0]?.value.state, 'observed'); assert.equal(of('cpu_p99')[0]?.value.state, 'observed');
});
test('more errors than requests is no error rate', () => {
  const facts = { repository: 'AxalNetwork/StudioOS', service: 'studioos', host: 'app.example', releaseSha: 'a'.repeat(40), servedSha: 'a'.repeat(40) };
  const r = toReading(at({ value: 30 }), facts, 0.02, at({ value: 20, metric: 'requests' })); assert.deepEqual([r?.status, r?.gap, r?.measure.value], ['unknown', 'result-unusable', null]);
});
test('the cost of a zone outside the session is in the total, and no rule can hand it to a resource', async () => {
  const { port, c, rest } = reader(); c.advance(4 * 24 * HOUR);
  port.rest.set(`GET /client/v4/accounts/${A}/billable-usage`, () => [charge(A, '2026-12-19', 'Argo', 4, 'f'.repeat(32)), charge(A, '2026-12-19', 'Argo', 1)]);
  const { bill } = await rest.billing('alpha-account', { from: '2026-12-19T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' });
  const r = attribute(bill, [{ service: 'Argo', resource: 'alpha-api', share: 1, approvedBy: 'human:owner-1' }]);
  assert.deepEqual([r.totalMicros, r.outsideMicros, r.allocated.map((x) => x.costMicros), r.shared], [5_000_000, 4_000_000, [1_000_000], []]); assert.ok(!JSON.stringify(bill).includes('f'.repeat(32)));
});

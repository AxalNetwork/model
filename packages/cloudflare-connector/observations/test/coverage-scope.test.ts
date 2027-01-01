/** Coverage and release comparisons over accounts, environments, ties and repeats (#224). Every number is invented. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, ManualClock, toUtc } from '#shared';
import { compareRelease, coverageOf, environmentObservationId, freshness, observed, pairProblem, seal, toReading, unknown, type Coverage, type Measured, type Observation, type ReleaseHistory, type ResourceRef, type Wanted } from '../index.ts';
import { eachCovered, shuffled } from '../../testing/many-readings.ts';

const HOUR = 3_600_000; const NOW = Date.parse('2026-12-20T12:00:00.000Z'); const clock = new ManualClock(NOW);
const SITE: ResourceRef = { alias: 'site', kind: 'worker', environment: 'production', account: 'one' }; const STAGING: ResourceRef = { ...SITE, environment: 'staging' };
type P = { value: number | Measured; metric?: string; on?: ResourceRef; hoursAgo?: number; readAt?: number; labels?: Record<string, string>; hours?: number; staleAfter?: number };
const at = ({ value, metric = 'errors', on = SITE, hoursAgo = 1, readAt = NOW, labels = {}, hours = 1, staleAfter = HOUR }: P): Observation => {
  const to = NOW - (hoursAgo - 1) * HOUR; const window = { from: toUtc(to - hours * HOUR), to: toUtc(to) };
  return seal({
    signal: 'worker.invocations', metric, labels, window, value: typeof value === 'number' ? observed(value) : value, unit: metric === 'errors' ? 'errors' : 'requests', aggregate: 'sum', series: [], sampling: { state: 'unsampled' }, completeness: { state: 'complete', expectedBuckets: 1, seenBuckets: 1 }, attribution: { state: 'direct' }, caveats: [],
    resource: on, freshness: freshness(readAt, window.to, staleAfter), provenance: { template: 'cf.worker.invocations', dataset: 'synthetic', requestDigest: `sha256:${'0'.repeat(64)}`, responseDigest: null, requests: 1, verification: 'mock-only', documentation: 'x' },
  });
};
const want = (over: Partial<Wanted> = {}): Wanted => ({ account: 'one', resource: 'site', environment: 'production', kind: 'worker', signal: 'worker.invocations', metric: 'errors', maxLagMs: 3 * HOUR, ...over });
function* orders<T>(list: readonly T[]): Generator<T[]> { if (list.length < 2) yield [...list]; else for (const [i, first] of list.entries()) for (const rest of orders([...list.slice(0, i), ...list.slice(i + 1)])) yield [first, ...rest]; }
/** The one answer of every order, and of every order in which one reading arrives twice. */
function always<T>(list: readonly Observation[], ask: (l: Observation[]) => T): T {
  const expected = ask([...list]); let n = 0;
  for (const base of [list, ...list.map((o) => [...list, structuredClone(o)])]) for (const order of orders(base)) { assert.deepEqual(ask(order), expected, order.map((o) => o.id).join(' ')); n += 1; }
  assert.ok(n >= 1); return expected;
}
const state = (list: Observation[], w = want(), now = clock): [string, string | null, boolean] => { const c = always(list, (l) => coverageOf([w], l, now)); const [i] = c.items; assert.ok(i); return [i.state, i.reason, c.complete]; };
const denied = unknown('permission_denied');

test('a staging number never stands in for production, in either order', () => {
  const [staging, production] = [at({ value: 0, on: STAGING }), at({ value: denied })];
  assert.deepEqual(state([staging, production]), ['unknown', 'PERMISSION_DENIED', false]);
  assert.deepEqual(state([staging, production], want({ environment: 'staging' })), ['current', null, true]);
  assert.deepEqual(state([staging]), ['missing', 'NOT_READ', false]);
  for (const other of [{ ...SITE, account: 'two' }, { ...SITE, alias: 'other' }, { ...SITE, kind: 'hostname' as const }]) assert.deepEqual(state([at({ value: 0, on: other })]), ['missing', 'NOT_READ', false]);
  assert.deepEqual(state([at({ value: 0, labels: { status: 'success' } })]), ['missing', 'NOT_READ', false]);
});
test('a request that names no environment is refused, also when only one was read', () => {
  const { environment: _, ...old } = want(); const list = [at({ value: 0 })];
  assert.deepEqual(state(list, old as Wanted), ['ambiguous', 'ENVIRONMENT_NOT_NAMED', false]);
  for (const [bad, reason] of [[{ kind: undefined }, 'RESOURCE_NOT_NAMED'], [{ account: '' }, 'RESOURCE_NOT_NAMED'], [{ resource: 7 }, 'RESOURCE_NOT_NAMED'], [{ metric: '' }, 'NUMBER_NOT_NAMED'], [{ signal: undefined }, 'NUMBER_NOT_NAMED'], [{ labels: { status: 5 } }, 'NUMBER_NOT_NAMED'], [{ labels: ['a'] }, 'NUMBER_NOT_NAMED'], [{ maxLagMs: NaN }, 'LIMIT_INVALID'], [{ maxLagMs: undefined }, 'LIMIT_INVALID'], [{ maxLagMs: -1 }, 'LIMIT_INVALID'], [{ windowMs: NaN }, 'LIMIT_INVALID']] as const) assert.deepEqual(state(list, { ...want(), ...bad } as unknown as Wanted), ['ambiguous', reason, false]);
});
test('repeats are one reading, and readings that disagree are none', () => {
  const zero = at({ value: 0 });
  assert.deepEqual(state([zero, structuredClone(zero), structuredClone(zero)]), ['current', null, true]);
  assert.deepEqual(state([zero, at({ value: 7 })]), ['conflicting', 'SAME_ID_DIFFERENT_CONTENT', false], 'one instant, two numbers');
  assert.deepEqual(state([zero, at({ value: denied })]), ['conflicting', 'SAME_ID_DIFFERENT_CONTENT', false], 'one instant, and one of the two says that it does not know');
  assert.deepEqual(state([{ ...zero, id: 'obs_a' }, { ...at({ value: denied }), id: 'obs_b' }]), ['conflicting', 'READS_DIFFER', false], 'also under two identifiers');
  assert.deepEqual(state([zero, at({ value: 7, readAt: NOW - 60_000 })]), ['conflicting', 'READS_DIFFER', false], 'the hour was over at both reads');
  assert.deepEqual(state([zero, at({ value: unknown('gaps', 3), readAt: NOW - 60_000 })]), ['conflicting', 'LOWER_BOUND_ABOVE_VALUE', false]);
  assert.deepEqual(state([zero, at({ value: 0, readAt: NOW - 60_000 })]), ['current', null, true]);
  assert.deepEqual(state([zero, at({ value: 9, hoursAgo: 2 }), at({ value: 5, hoursAgo: 2, readAt: NOW - 60_000 })]), ['current', null, true], 'an older hour that was contested says nothing about this one');
  const handled = { ...seal({ ...at({ value: 4, metric: 'error_events' }), signal: 'worker.log_errors', unit: 'events' }) }; assert.deepEqual(state([zero, handled]), ['current', null, true], 'the log can hold errors that the Worker handled, so this is only a hint');
  const c = coverageOf([want()], [zero, at({ value: 7, readAt: NOW - 60_000 })], clock).items[0]; assert.deepEqual([c?.observation, c?.evidence.length], [null, 2], 'both are named, and none is chosen');
});
test('the newest reading counts, whatever it says', () => {
  const known = at({ value: 0, readAt: NOW - 60_000 });
  assert.deepEqual(state([known, at({ value: unknown('rate_limited') })]), ['unknown', 'RATE_LIMITED', false]);
  assert.deepEqual(state([at({ value: denied, readAt: NOW - 60_000 }), at({ value: 0 })]), ['current', null, true], 'a later read that worked');
  assert.deepEqual(state([at({ value: 0, hoursAgo: 2 }), at({ value: denied })]), ['unknown', 'PERMISSION_DENIED', false]);
  assert.deepEqual(state([at({ value: 0 }), at({ value: 4, readAt: NOW + 1 })]).slice(0, 1), ['conflicting']);
  assert.deepEqual(state([at({ value: 0, readAt: NOW + 1 })]), ['unknown', 'READING_FROM_THE_FUTURE', false]);
  assert.deepEqual(state([at({ value: 0 }), at({ value: 0, hoursAgo: 0, readAt: NOW })]), ['unknown', 'READING_FROM_THE_FUTURE', false], 'a window that has not ended');
  assert.deepEqual(state([at({ value: 0, readAt: NOW - 1 })]), ['unknown', 'READ_BEFORE_WINDOW_ENDED', false]);
  const later = new ManualClock(NOW + HOUR); assert.deepEqual(state([at({ value: 0 }), at({ value: 0, hoursAgo: 0, readAt: NOW + HOUR })], want(), later), ['current', null, true], 'a later genuine reading');
});
test('at the moment of expiry a reading is stale, and an equal one does not revive it', () => {
  const end = new ManualClock(NOW + HOUR); assert.deepEqual(state([at({ value: 0 })], want(), end), ['stale', 'READ_TOO_LONG_AGO', false]);
  assert.deepEqual(state([at({ value: 0 })], want(), new ManualClock(NOW + HOUR - 1)), ['current', null, true]);
  assert.deepEqual(state([at({ value: 0 }), at({ value: 0, staleAfter: 2 * HOUR })], want(), end), ['conflicting', 'SAME_ID_DIFFERENT_CONTENT', false]);
});
test('a broken or partial reading is no number', () => {
  const o = at({ value: 0 });
  for (const [bad, reason] of [[{ value: { state: 'observed', value: NaN } }, 'READING_INVALID'], [{ completeness: { state: 'partial', expectedBuckets: 2, seenBuckets: 1 } }, 'READING_INCOMPLETE'], [{ completeness: { state: 'unknown', expectedBuckets: null, seenBuckets: null } }, 'READING_INCOMPLETE'], [{ window: { from: 'x', to: o.window.to } }, 'READING_INVALID'], [{ freshness: { ...o.freshness, readAt: 'x' } }, 'READING_INVALID'], [{ freshness: { ...o.freshness, staleAt: 'x' } }, 'READING_INVALID'], [{ window: { from: o.window.to, to: o.window.from } }, 'READING_INVALID']] as const) assert.deepEqual(coverageOf([want()], [{ ...o, ...bad } as Observation], clock).items.map((i) => [i.state, i.reason]), [['unknown', reason]], JSON.stringify(bad));
  assert.deepEqual(state([at({ value: 0 }), { ...at({ value: 0, hoursAgo: 5 }), freshness: { ...o.freshness, readAt: 'x' } }]), ['unknown', 'READING_INVALID', false], 'nobody knows whether it is the newest');
  assert.throws(() => coverageOf([want()], [{ ...o, schemaVersion: 'axal.cloudflare.observation/1' } as unknown as Observation], clock), { code: 'IDENTITY_OUTDATED' });
});
test('windows of two lengths can end together, and each has to be known', () => {
  const list = [at({ value: 0 }), at({ value: unknown('out_of_retention'), hours: 24 })];
  assert.deepEqual(state(list), ['unknown', 'OUT_OF_RETENTION', false]); assert.deepEqual(state(list, want({ windowMs: HOUR })), ['current', null, true]);
  assert.deepEqual(state(list, want({ windowMs: 2 * HOUR })), ['missing', 'WINDOW_LENGTH_NOT_READ', false]);
  const both = coverageOf([want()], [at({ value: 0 }), at({ value: 0, hours: 24 })], clock); assert.deepEqual([both.complete, both.items[0]?.observation, both.items[0]?.evidence.length], [true, null, 2]);
});

const deployment = (ref: string, hoursAgo: number, more: { ref: string; percentage: number }[] = []) => ({ at: toUtc(NOW - hoursAgo * HOUR), versions: more.length > 0 ? more : [{ ref, percentage: 100 }] });
const history = (over: Partial<Extract<ReleaseHistory, { state: 'read' }>> = {}): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), resource: SITE, deployments: [deployment('new', 3), deployment('old', 90)], ...over });
const hours = [1, 2, 3, 4, 5, 6]; const errors = hours.map((h) => at({ hoursAgo: h, value: h <= 3 ? 50 : 1 })); const totals = (on = SITE, value = 1_000): Observation[] => hours.map((h) => at({ hoursAgo: h, value, metric: 'requests', on }));
const compared = (list: readonly Observation[], of: readonly Observation[] | null = totals(), h = history()): string => {
  const ask = (seed: number): ReturnType<typeof compareRelease> => compareRelease(seed === 0 ? list : shuffled([...list, ...list], seed), h, of ? { of: seed === 0 ? of : shuffled([...of, ...of], seed + 1) } : {});
  const first = ask(0); for (let seed = 1; seed <= 40; seed += 1) assert.deepEqual(ask(seed), first); return first.state === 'compared' ? `${first.before.value} ${first.after.value}` : first.reason;
};
test('a release is compared only inside one account and environment', () => {
  assert.equal(compared(errors), '0.001 0.05', 'the control');
  assert.equal(compared(errors, totals(STAGING)), 'TOTALS_NOT_COMPARABLE'); assert.equal(compared(errors, totals({ ...SITE, account: 'two' })), 'TOTALS_NOT_COMPARABLE');
  assert.equal(compared(errors, [...totals(), ...totals(STAGING)]), 'TOTALS_NOT_COMPARABLE', 'nothing is picked out of a mixed list');
  assert.equal(compared([...errors.slice(1), at({ value: 50, on: STAGING })]), 'NOT_COMPARABLE');
  assert.equal(compared(errors, totals(), history({ resource: STAGING })), 'HISTORY_NOT_ABOUT_THIS'); assert.equal(compared(errors, totals(), history({ resource: { ...SITE, kind: 'queue' } })), 'HISTORY_NOT_ABOUT_THIS'); const { resource: _, ...unnamed } = history() as Extract<ReleaseHistory, { state: 'read' }>; assert.equal(compared(errors, totals(), unnamed), 'HISTORY_NOT_ABOUT_THIS');
});
test('a share needs a total that contains it', () => {
  for (const odd of [{ metric: 'subrequests' }, { aggregate: 'max_of_buckets' as const }, { signal: 'http.status' }, { labels: { status: 'success' } }, { unit: 'errors' as const }]) assert.equal(compared(errors, totals().map((o) => ({ ...o, ...odd }))), 'TOTALS_NOT_COMPARABLE', JSON.stringify(odd));
  const [part, total] = [errors[0]!, totals()[0]!]; assert.equal(pairProblem(part, total), null); assert.equal(pairProblem(total, part), 'METRIC_NOT_COMPATIBLE', 'requests are no part of the errors');
  assert.equal(pairProblem(part, totals()[1]!), 'WINDOW_DIFFERS'); assert.equal(pairProblem(part, at({ value: 1_000, metric: 'requests', readAt: NOW - 1 })), 'READ_DIFFERS'); assert.equal(pairProblem(part, totals(STAGING)[0]!), 'RESOURCE_DIFFERS');
  const failed = at({ value: 5, metric: 'requests', labels: { status: 'internalError' } }); assert.equal(pairProblem(failed, total), null, 'one status of all requests'); assert.equal(pairProblem(total, total), 'METRIC_NOT_COMPATIBLE', 'a total is no part of itself');
});
test('contradictions, gaps and shared time give no comparison', () => {
  assert.equal(compared(errors, [...totals(), at({ value: 900, metric: 'requests' })]), 'EVIDENCE_CONFLICTS', 'two totals of one read');
  assert.equal(compared([...errors, at({ value: 3, readAt: NOW - 60_000 })]), 'EVIDENCE_CONFLICTS', 'the older read of a counted hour');
  assert.equal(compared([...errors, at({ value: 3 })]), 'EVIDENCE_CONFLICTS');
  const [first] = errors as [Observation]; assert.equal(compared([...errors, { ...first, id: 'obs_other', value: denied }]), 'EVIDENCE_CONFLICTS', 'a number and no number from one instant'); assert.equal(compared(errors, [...totals(), { ...totals()[0]!, id: 'obs_other', value: denied }]), 'EVIDENCE_CONFLICTS');
  const early = (o: Observation): Observation => seal({ ...o, freshness: { ...o.freshness, readAt: toUtc(Date.parse(o.window.to) - 1) } }); assert.equal(compared([early(first), ...errors.slice(1)], [early(totals()[0]!), ...totals().slice(1)]), 'TOO_FEW_WINDOWS', 'read before the hour was over');
  assert.equal(compared([...errors, at({ value: 1, hoursAgo: 1.5 })]), 'NOT_COMPARABLE', 'half an hour would count twice');
  assert.equal(compared(errors, totals().slice(1)), 'TOO_FEW_WINDOWS'); assert.equal(compared(errors.map((o) => ({ ...o, completeness: { state: 'partial' as const, expectedBuckets: 2, seenBuckets: 1 } }))), 'TOO_FEW_WINDOWS');
  assert.equal(compared(errors, totals(), history({ complete: false })), 'HISTORY_UNKNOWN'); assert.equal(compared(errors, totals(), history({ deployments: [deployment('', 3, [{ ref: 'new', percentage: 50 }, { ref: 'old', percentage: 50 }]), deployment('old', 90)] })), 'HISTORY_UNKNOWN');
  const mixed = compareRelease([...errors, at({ hoursAgo: 7, value: 1 })], history({ deployments: [deployment('new', 2.5), deployment('old', 90)] }), { of: [...totals(), at({ hoursAgo: 7, value: 1_000, metric: 'requests' })] }); assert.deepEqual([mixed.state, mixed.skipped.mixed], ['unknown', 1], 'the hour of the deployment belongs to nobody');
  for (const minWindows of [0, NaN, -1, 1.5]) assert.throws(() => compareRelease(errors, history(), { minWindows }), { code: 'LIMIT_INVALID' });
});
test('the incident record takes no total of another account, environment or read', () => {
  const facts = { repository: 'example/site', service: 'site', host: 'site.example.test', releaseSha: 'a'.repeat(40), servedSha: 'a'.repeat(40) }; const bad = at({ value: 50 });
  assert.deepEqual([toReading(bad, facts, 0.02, at({ value: 1_000, metric: 'requests' }))?.status], ['failed']);
  for (const other of [{ on: STAGING }, { on: { ...SITE, account: 'two' } }, { readAt: NOW - 1 }, { hoursAgo: 2 }]) { const r = toReading(bad, facts, 0.02, at({ value: 1_000_000, metric: 'requests', ...other })); assert.deepEqual([r?.status, r?.gap], ['unknown', 'result-unusable'], JSON.stringify(other)); }
});

/** How often the readings are looked at. A lookup that filters all of them for each request would show here. */
function counted(list: readonly Observation[]): { list: Observation[]; reads: () => number } { let n = 0; return { list: list.map((o) => new Proxy(o, { get: (t, k, r) => { if (k === 'resource') n += 1; return Reflect.get(t, k, r) as unknown; } })), reads: () => n }; }
/** On Node 22 and 24 alike. A change here means that the same readings now give another answer. */
const DIGESTS: Record<string, string> = {
  'busy 1000': 'sha256:56e7c8d0413fbb67da06fe65a081950ce8edbf83098c212769ebdc03ddd65047', 'busy 10000': 'sha256:56e7c8d0413fbb67da06fe65a081950ce8edbf83098c212769ebdc03ddd65047',
  'sparse 1000': 'sha256:12c07c0f789770db3791673e7cc3d3106cd35aeb02a8ee71b8e71ff13f658d0b', 'sparse 10000': 'sha256:d26d708266b46ec504f150feaf5fe91a3e17f4ffa970215fba0210aff6b61045',
};
test('ten times as many readings cost ten times as much, for one busy resource and for many sparse ones, and the order changes no digest', () => {
  for (const shape of ['busy', 'sparse'] as const) {
    const per: number[] = [];
    for (const size of [1_000, 10_000]) {
      const { observations: current, wanted, now } = eachCovered(shape, size); const observations = current.map((o) => ({ ...o, id: environmentObservationId(o) })); const at_ = new ManualClock(now); const { list, reads } = counted(observations); const c: Coverage = coverageOf(wanted, list, at_); per.push(reads() / size);
      const digest = digestOf(c); for (const seed of [3, 11]) assert.equal(digestOf(coverageOf(wanted, shuffled([...observations, ...observations.slice(0, 50)], seed), at_)), digest);
      assert.equal(digest, DIGESTS[`${shape} ${size}`]);
      if (shape === 'sparse') for (const s of ['current', 'stale', 'unknown', 'conflicting', 'missing'] as const) assert.ok(c.counts[s] > 0, s);
    }
    assert.ok(per[1]! <= per[0]! * 1.05, `${shape}: ${per.join(' then ')} looks for each reading`);
  }
});

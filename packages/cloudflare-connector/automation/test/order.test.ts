/** The same verdicts in another order, or delivered again, give the same health, correlation and recovery (#224). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, toUtc } from '#shared';
import { classify, correlate, detect, healthOf, reasonAbout, recoveryOf, type Incident, type Verdict } from '../index.ts';
import { unknown, type ReleaseHistory } from '../../observations/index.ts';
import { NOW, point } from '../../testing/scenarios.ts';

const ACCOUNT = 'dev-account'; const HOUR = 3_600_000; const clock = new ManualClock(NOW); const SITE = { account: ACCOUNT, alias: 'site-dev', environment: 'development', kind: 'worker' } as const; const RULE = 'worker.error_share';
/** One hour as the detector judges it when that hour is the newest. */
const hour = (hoursAgo: number, errors: Parameters<typeof point>[0]['value']): Verdict => {
  const to = NOW - (hoursAgo - 1) * HOUR; const o = (metric: string, value: typeof errors) => point({ signal: 'worker.invocations', metric, resource: 'site-dev', value, unit: metric, hoursAgo: 1 } as Parameters<typeof point>[0], to);
  const v = detect([o('errors', errors), o('requests', 5_000)], new ManualClock(to)).find((x) => x.rule === RULE); assert.ok(v); return v;
};
function* orders<T>(list: readonly T[]): Generator<T[]> { if (list.length < 2) yield [...list]; else for (const [i, first] of list.entries()) for (const rest of orders([...list.slice(0, i), ...list.slice(i + 1)])) yield [first, ...rest]; }
const always = <T>(list: readonly Verdict[], ask: (l: Verdict[]) => T): T => { const expected = ask([...list]); for (const o of orders(list)) { assert.deepEqual(ask(o), expected); assert.deepEqual(ask([...o, ...o]), expected); } return expected; };
const history = (over: Partial<Extract<ReleaseHistory, { state: 'read' }>> = {}): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), resource: SITE, deployments: [{ at: toUtc(NOW - 2 * HOUR), versions: [{ ref: 'ver_b', percentage: 100 }] }, { at: toUtc(NOW - 90 * HOUR), versions: [{ ref: 'ver_a', percentage: 100 }] }], ...over });
const incident = (bad: Verdict): Incident => { const [i] = classify([bad], { topology: {}, releases: {}, before: [] }); assert.ok(i); return i; };
const [good, open, bad] = [hour(1, 5), hour(1, unknown('permission_denied')), hour(1, 900)]; const contested: Verdict = { ...hour(1, 9), contested: ['READS_DIFFER'] }; const limited = hour(1, unknown('rate_limited'));

test('two looks at the newest hour: the worse one decides whether a service is healthy', () => {
  const required = [{ account: ACCOUNT, resource: 'site-dev', environment: 'development' as const, rule: RULE }]; const health = (...list: Verdict[]): string => always(list, (l) => healthOf(required, l)).state;
  assert.deepEqual([health(good), health(good, open), health(good, contested), health(good, open, bad), health(bad, hour(2, 5)), health(good, hour(2, 900))], ['healthy', 'unknown', 'unknown', 'degraded', 'degraded', 'healthy']);
  assert.equal(health(open, limited), 'unknown', 'and the same reason is named in every order');
});
test('an hour that arrives three times is one hour, and an open or contested one is no normal one', () => {
  const now = incident(bad); const said = (...before: Verdict[]): string => always(before, (l) => correlate(now, history(), l)).reason;
  const since = [hour(3, 5), hour(2, 5)]; assert.equal(said(hour(4, 5), ...since), 'NORMAL_BEFORE_BAD_AFTER'); assert.equal(said(hour(4, 5)), 'EARLIER_HOURS_NOT_READ'); assert.equal(said(hour(4, 5), hour(4, unknown('gaps'))), 'NO_EARLIER_READING'); assert.equal(said({ ...hour(4, 5), contested: ['READS_DIFFER'] }), 'NO_EARLIER_READING'); assert.equal(said(hour(4, 5), hour(4, 900)), 'ALREADY_BAD_BEFORE');
  const long = history({ deployments: [{ at: toUtc(NOW - 8 * HOUR), versions: [{ ref: 'ver_b', percentage: 100 }] }, { at: toUtc(NOW - 90 * HOUR), versions: [{ ref: 'ver_a', percentage: 100 }] }] });
  const quiet = hour(3, 5); assert.equal(correlate(now, long, [quiet, quiet, quiet]).reason, 'NO_EARLIER_READING'); assert.equal(correlate(now, long, [quiet, hour(4, 5), hour(5, 5)]).reason, 'NORMAL_UNDER_THIS_VERSION');
  const fresh = history({ deployments: [{ at: toUtc(NOW - HOUR), versions: [{ ref: 'ver_b', percentage: 100 }] }, { at: toUtc(NOW - 90 * HOUR), versions: [{ ref: 'ver_a', percentage: 100 }] }] });
  const class_ = (...before: Verdict[]): string | undefined => always(before, (l) => classify([bad], { topology: {}, releases: { [`${ACCOUNT}/site-dev`]: fresh }, before: l }))[0]?.class;
  assert.equal(class_(hour(2, 5)), 'release-regression'); assert.equal(class_(hour(2, 5), hour(2, unknown('gaps'))), 'worker-errors'); assert.equal(class_({ ...hour(2, 5), contested: ['READS_DIFFER'] }), 'worker-errors');
  assert.equal(class_(hour(3, 5)), 'worker-errors', 'nobody read the hour before the deployment, so the errors can be older');
});
test('the deployments of another environment, account or Worker explain nothing and prove no recovery', () => {
  const past = incident(hour(3, 900)); const change = { startedAt: toUtc(NOW - 2 * HOUR), completedAt: toUtc(NOW - 2 * HOUR) };
  const recovery = (h: ReleaseHistory, ...list: Verdict[]) => always(list, (l) => recoveryOf(past, l, { clock, history: h, change }));
  assert.equal(recovery(history(), good).state, 'recovered'); assert.equal(recovery(history(), good, open).state, 'unproven'); assert.equal(recovery(history(), good, contested).state, 'unproven'); assert.equal(recovery(history(), open, limited).state, 'unproven'); assert.equal(recovery(history(), good, bad).state, 'not_recovered');
  assert.equal(recovery(history(), hour(2, 9), hour(1, unknown('rate_limited'))).state, 'unproven', 'a good hour does not speak for a later one that nobody could read');
  const { resource: _, ...unnamed } = history() as Extract<ReleaseHistory, { state: 'read' }>; assert.deepEqual(recovery(unnamed, good).reasons, ['release: history_names_no_resource']);
  const bad4 = incident(bad); const before = [hour(4, 5)];
  for (const other of [{ ...SITE, environment: 'production' as const }, { ...SITE, account: 'other-account' }, { ...SITE, alias: 'other-dev' }, { ...SITE, kind: 'queue' as const }]) {
    const wrong = history({ resource: other }); const releases = { [`${ACCOUNT}/site-dev`]: wrong }; assert.deepEqual([recovery(wrong, good).state, recovery(wrong, good).reasons], ['unproven', ['release: history_of_another_resource']]);
    assert.equal(correlate(bad4, wrong, before).reason, 'HISTORY_UNKNOWN'); const [i] = classify([bad], { topology: {}, releases, before }); assert.deepEqual([i?.class, i?.version], ['worker-errors', { state: 'unbound', reason: 'history_of_another_resource' }]);
    const said = reasonAbout({ project: 'p', incident: bad4, verdicts: [bad], before, topology: {}, releases, infrastructure: null }).statements; assert.ok(said.some((s) => s.detail === 'deployments of site-dev: history_of_another_resource')); assert.ok(!said.some((s) => s.detail.startsWith('deployment')&& s.kind !== 'missing_evidence'));
  }
});

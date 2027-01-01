/** Storage, Workflows, conflicts, health, the link to a deployment, and what cannot be read. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, scanValue, toUtc } from '#shared';
import { SIGNALS } from '../../../../src/incidents/index.ts';
import { correlate, detect, healthOf, RESOURCE_SIGNALS, UNFILLED_SIGNALS, toResourceObservation, type Incident, type Verdict } from '../index.ts';
import { conflictsOf, unknown, UNSUPPORTED_SIGNALS, unsupportedSignal, GRAPH_TEMPLATES, type Observation, type ReleaseHistory } from '../../observations/index.ts';
import { incidentReceipt } from '../../testing/incident-receipt.ts';
import { look, NOW, point, SCENARIOS } from '../../testing/scenarios.ts';

const HOUR = 3_600_000;
const metric = (name: string, value: number, over: Partial<Parameters<typeof point>[0]> = {}, now = NOW): Observation => point({ signal: 'worker.invocations', metric: name, resource: 'site-dev', value, ...over }, now);
const errors = (n: number, over: Partial<Parameters<typeof point>[0]> = {}, now = NOW): Observation[] => [metric('requests', 1_000, over, now), metric('errors', n, over, now)];
const share = (o: Observation[], now = NOW): Verdict => detect(o, new ManualClock(now)).find((v) => v.rule === 'worker.error_share')!;

test('every signal of the shared record is filled in, or its absence has a reason', () => {
  assert.deepEqual([...RESOURCE_SIGNALS, ...Object.keys(UNFILLED_SIGNALS)].sort(), [...SIGNALS].sort());
  for (const [signal, why] of Object.entries(UNFILLED_SIGNALS)) { assert.ok(!(RESOURCE_SIGNALS as readonly string[]).includes(signal)); assert.ok(unsupportedSignal(why), why); }
});
test('a signal is either readable or on the list of those that are not', () => {
  const readable = new Set(GRAPH_TEMPLATES.map((t) => t.signal)); assert.equal(new Set(UNSUPPORTED_SIGNALS.map((u) => u.signal)).size, UNSUPPORTED_SIGNALS.length);
  for (const u of UNSUPPORTED_SIGNALS) { assert.ok(!readable.has(u.signal), u.signal); assert.match(u.documentation, /^https:\/\/developers\.cloudflare\.com\//); }
  assert.equal(unsupportedSignal('worker.invocations'), null);
});
test('storage of a bucket and of a database is one rule, with a baseline for each', () => {
  const verdicts = look(SCENARIOS.find((s) => s.id === 'store-2')!).verdicts.filter((v) => v.rule === 'storage.growth'); assert.deepEqual(verdicts.map((v) => [v.signal, v.state]), [['d1.storage', 'anomaly']]);
  const o = toResourceObservation(verdicts[0]!, 'p', { releases: {}, commits: {} }); assert.deepEqual([o?.signal, o?.value, o?.threshold, o?.release], ['storage-bytes', 4e9, 3e9, null]);
});

test('two reads of one window that disagree are a conflict, and good news does not win', () => {
  const late = NOW + 60_000; const bad = errors(200); const good = errors(1, {}, NOW).map((o) => ({ ...o, id: `${o.id}x`, freshness: { ...o.freshness, readAt: toUtc(late) } }));
  assert.deepEqual(conflictsOf([...bad, ...good]).map((c) => [c.code, c.certainty, c.observations.length]), [['READS_DIFFER', 'contradiction', 2]]);
  const v = share([...bad, ...good], late); assert.deepEqual([v.state, v.reason], ['unknown', 'CONFLICTING']); assert.equal(toResourceObservation(v, 'p', { releases: {}, commits: {} })?.gap, 'result-unusable');
  const worse = share([...good.map((o) => ({ ...o, freshness: { ...o.freshness, readAt: toUtc(NOW - 1) } })), ...bad]); assert.equal(worse.state, 'anomaly', 'bad news counts at once');
  assert.deepEqual(conflictsOf([...bad, ...bad.map((o) => ({ ...o, id: `${o.id}y` }))]), [], 'the same number twice is no conflict');
});
test('a lower bound above the value, parts above the total, and logs without traffic are conflicts', () => {
  const [requests, bad] = errors(5) as [Observation, Observation]; const partial = { ...bad, id: 'obs_partial', value: unknown('gaps', 9) };
  assert.deepEqual(conflictsOf([requests, bad, partial]).map((c) => c.code), ['LOWER_BOUND_ABOVE_VALUE']); assert.deepEqual(conflictsOf([requests, bad, { ...partial, value: unknown('gaps', 5) }]), []);
  const part = (status: string, n: number) => metric('requests', n, { labels: { status } }); assert.deepEqual(conflictsOf([requests, part('success', 900), part('scriptThrewException', 200)]).map((c) => c.code), ['PARTS_ABOVE_TOTAL']); assert.deepEqual(conflictsOf([requests, part('success', 900), part('scriptThrewException', 100)]), []);
  const log = (name: string, value: number, over = {}) => ({ ...point({ signal: 'worker.log_errors', metric: name, resource: 'site-dev', value, unit: 'events', ...over }), id: `obs_${name}` });
  assert.deepEqual(conflictsOf([metric('requests', 0), metric('errors', 0), log('log_events', 40), log('error_events', 3)]).map((c) => [c.code, c.certainty]), [['ONLY_LOGS_SHOW_ERRORS', 'hint'], ['ONLY_LOGS_SHOW_TRAFFIC', 'contradiction']]);
  assert.deepEqual(conflictsOf([metric('requests', 0), log('log_events', 40, { account: 'other' })]), [], 'another account'); assert.deepEqual(conflictsOf([metric('requests', 7), log('log_events', 40)]), [], 'one request writes many events'); assert.deepEqual(conflictsOf([metric('requests', 7), metric('requests', 8, { account: 'other' }), metric('requests', 9, { hoursAgo: 2 })]), []); assert.deepEqual(conflictsOf([metric('requests', 0), log('log_events', 40, { hoursAgo: 3 })]), [], 'another hour');
  const estimate = { state: 'sampled' as const, interval: 10 }; assert.deepEqual(conflictsOf([metric('requests', 900, { sampling: estimate }), { ...metric('requests', 1_000, { sampling: estimate }), id: 'obs_two' }]), [], 'estimates may differ');
});

const site = { account: 'dev-account', resource: 'site-dev', environment: 'development' as const, rule: 'worker.error_share' };
test('a service is healthy only when every required rule was answered', () => {
  const good = look({ observations: errors(1) }).verdicts; const bad = look({ observations: errors(300) }).verdicts; const lost = look({ observations: errors(0).map((o) => ({ ...o, value: unknown('gaps') })) }).verdicts;
  assert.deepEqual([healthOf([site], good).state, healthOf([site], bad).state, healthOf([site], lost).state, healthOf([site], []).state, healthOf([], good).state], ['healthy', 'degraded', 'unknown', 'unknown', 'unknown']);
  const queue = { ...site, resource: 'jobs', rule: 'queue.dead_letters' }; assert.deepEqual(healthOf([site, queue], good), { state: 'unknown', problems: [], open: ['queue.dead_letters of dev-account/jobs (development): NOT_READ'] });
  const both = healthOf([site, queue], bad); assert.equal(both.state, 'degraded'); assert.equal(both.open.length, 1, 'what is unread stays visible');
  assert.equal(healthOf([{ ...site, account: 'other' }], good).state, 'unknown'); assert.equal(healthOf([{ ...site, environment: 'production' }], good).state, 'unknown');
});

const at = (hoursAgo: number, ...refs: string[]) => ({ at: toUtc(NOW - hoursAgo * HOUR), versions: refs.map((ref) => ({ ref, percentage: 100 / refs.length })) });
const history = (...deployments: ReturnType<typeof at>[]): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), deployments });
/** The verdict about one hour, as it was made at the end of that hour. */
const then = (hoursAgo: number, n: number): Verdict => share(errors(n, {}, NOW - (hoursAgo - 1) * HOUR), NOW - (hoursAgo - 1) * HOUR);
test('a deployment before an incident supports, contradicts or proves nothing', () => {
  const [incident] = look({ observations: errors(300) }).incidents as [Incident]; const is = (h: ReleaseHistory | undefined, before: Verdict[], over: Partial<Incident> = {}) => { const c = correlate({ ...incident, ...over }, h, before); assert.equal(c.cause, 'not_established'); return [c.state, c.reason]; };
  const fresh = history(at(1, 'ver_b'), at(50, 'ver_a'));
  assert.deepEqual(is(fresh, [then(2, 1)]), ['supports', 'NORMAL_BEFORE_BAD_AFTER']); assert.deepEqual(is(fresh, [then(2, 300)]), ['contradicts', 'ALREADY_BAD_BEFORE']); assert.deepEqual(is(fresh, [then(2, 300), then(3, 1)]), ['contradicts', 'ALREADY_BAD_BEFORE'], 'the last window decides');
  const unread = share(errors(0, {}, NOW - HOUR).map((o) => ({ ...o, value: unknown('gaps') })), NOW - HOUR); assert.equal(unread.state, 'unknown'); assert.deepEqual(is(fresh, [unread, then(3, 300)]), ['contradicts', 'ALREADY_BAD_BEFORE'], 'an unread hour hides no earlier alarm'); assert.deepEqual(is(fresh, [unread]), ['inconclusive', 'NO_EARLIER_READING']);
  assert.deepEqual(is(fresh, []), ['inconclusive', 'NO_EARLIER_READING']); assert.deepEqual(is(fresh, [{ ...then(2, 1), account: 'other' }]), ['inconclusive', 'NO_EARLIER_READING']); assert.deepEqual(is(fresh, [{ ...then(2, 1), environment: 'production' }]), ['inconclusive', 'NO_EARLIER_READING']);
  const old = history(at(6, 'ver_b'), at(50, 'ver_a')); assert.deepEqual(is(old, [2, 3, 4].map((h) => then(h, 1))), ['contradicts', 'NORMAL_UNDER_THIS_VERSION']); assert.deepEqual(is(old, [2, 3].map((h) => then(h, 1))), ['inconclusive', 'NO_EARLIER_READING']);
  assert.deepEqual(is(history(at(0.5, 'ver_b'), at(50, 'ver_a')), [then(2, 1)]), ['inconclusive', 'DEPLOYED_DURING_INCIDENT']); assert.deepEqual(is(history(at(1, 'ver_b', 'ver_a'), at(50, 'ver_a')), [then(2, 1)]), ['inconclusive', 'SPLIT_TRAFFIC']); assert.deepEqual(is(history(at(1, 'ver_a'), at(50, 'ver_a')), [then(2, 1)]), ['inconclusive', 'SAME_VERSION']);
  assert.deepEqual(is(history(at(1, 'ver_b')), [then(2, 1)]), ['inconclusive', 'NO_EARLIER_DEPLOYMENT']); assert.deepEqual(is(history(at(-1, 'ver_b')), [then(2, 1)]), ['inconclusive', 'NO_EARLIER_DEPLOYMENT']);
  for (const h of [undefined, { state: 'unknown', reason: 'permission_denied' } as const, { ...fresh, complete: false } as ReleaseHistory]) assert.deepEqual(is(h, [then(2, 1)]), ['inconclusive', 'HISTORY_UNKNOWN']);
  assert.deepEqual(is(fresh, [then(2, 1)], { alarms: incident.alarms.map((a) => ({ ...a, rule: 'queue.dead_letters' })) }), ['inconclusive', 'NOT_A_WORKER']);
  assert.deepEqual(is(fresh, [then(2, 1)], { alarms: [...incident.alarms, { ...incident.alarms[0]!, rule: 'worker.cpu' }] }), ['inconclusive', 'NO_EARLIER_READING'], 'nobody read the second rule before');
  assert.equal(correlate(incident, fresh, []).deployment?.minutesBefore, 0);
});

test('the synthetic incident goes through the real record and engine, and an unread hour ends nothing', () => {
  const r = incidentReceipt(); assert.deepEqual(r, incidentReceipt(), 'the same receipt every time');
  assert.deepEqual([r.class, r.correlation.state, r.correlation.reason, r.release?.releaseSha], ['release-regression', 'supports', 'NORMAL_BEFORE_BAD_AFTER', 'b'.repeat(40)]);
  assert.deepEqual(r.steps.map((s) => s.health), ['degraded', 'unknown', 'healthy', 'healthy']); assert.equal(r.steps[0]?.engine, 'open'); assert.notEqual(r.steps[1]?.engine, 'recovered'); assert.equal(r.steps.at(-1)?.engine, 'recovered');
  assert.equal(r.evidence, 'synthetic'); assert.deepEqual(r.pending, ['external-incident', 'independent-reviewer']); assert.deepEqual(scanValue(r), []);
});

test('health and incident handoff keep resource kinds and disputed evidence separate', () => {
  const observed = share(errors(0));
  const other: Verdict = { ...observed, resourceKind: 'hostname', state: 'anomaly', reason: 'OVER_LIMIT' };
  const required = { rule: observed.rule, account: observed.account, resource: observed.resource, environment: observed.environment };
  assert.equal(healthOf([required], [observed, other]).state, 'unknown');
  assert.equal(healthOf([{ ...required, resourceKind: 'worker' }], [observed, other]).state, 'healthy');
  assert.deepEqual(healthOf([required], [other, observed]), healthOf([required], [observed, other]));
  const contested: Verdict = { ...observed, contested: ['READS_DIFFER'] };
  const out = toResourceObservation(contested, 'p', { releases: {}, commits: {} });
  assert.deepEqual([out?.status, out?.gap, out?.value], ['unknown', 'result-unusable', null]);
});

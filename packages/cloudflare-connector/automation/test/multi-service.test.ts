import assert from 'node:assert/strict';
import test from 'node:test';
import { ManualClock, toUtc } from '#shared';
import { classify, correlate, detect, propose, recoveryOf, surroundings, type Incident } from '../index.ts';
import type { ReleaseHistory } from '../../observations/index.ts';
import { approved, desk } from '../../testing/drills.ts';
import { MULTI_SERVICE, SERVICES, type MultiService } from '../../testing/multi-service.ts';
import { NOW } from '../../testing/scenarios.ts';

const HOUR = 3_600_000;
const judge = (s: MultiService): Incident[] => {
  const clock = new ManualClock(NOW); const last = s.observations.map((o) => o.window.from).sort().at(-1) ?? '';
  const before = [0, 1, 2, 3].flatMap((n) => detect(s.observations.filter((o) => o.window.to <= toUtc(Date.parse(last) - n * HOUR)).map((o) => ({ ...o, freshness: { ...o.freshness, staleAt: toUtc(NOW + HOUR) } })), clock));
  return classify(detect(s.observations, clock), { topology: SERVICES, releases: s.releases, before });
};
for (const s of MULTI_SERVICE) test(`${s.id}: ${s.title}`, () => {
  const incidents = judge(s); assert.equal(s.origin, 'authored-synthetic'); assert.deepEqual(incidents.map((i) => i.class).sort(), [...s.expect.classes].sort());
  const [incident] = incidents; if (!incident) { assert.equal(s.expect.surroundings, null); return; }
  const near = surroundings(incident, { topology: SERVICES, releases: s.releases, infrastructure: s.infrastructure });
  assert.deepEqual([near.state, near.events.map((e) => [e.kind, e.resource, e.position]), near.cause], [s.expect.surroundings, s.expect.events, 'not_established']);
  if (s.expect.says) assert.ok([...near.unread, ...incident.missing].some((x) => x.includes(s.expect.says!)), [...near.unread, ...incident.missing].join('; '));
  assert.equal(correlate(incident, s.releases['dev-account/site-dev'], []).cause, 'not_established');
  if (incident.class !== 'release-regression') assert.notEqual(propose(incident, { clock: new ManualClock(NOW), diagnosis: null, previousArtifact: `sha256:${'a'.repeat(64)}` }).action, 'worker.rollback', 'no version is blamed, so none is rolled back');
});
test('an ambiguous history is named in the incident and in the next step', () => {
  const [i] = judge(MULTI_SERVICE.find((s) => s.id === 'multi-7')!); assert.deepEqual(i!.version, { state: 'unbound', reason: 'history_conflicting' }); assert.ok(i!.missing.includes('version of site-dev: history_conflicting'));
  assert.ok(propose(i!, { clock: new ManualClock(NOW), diagnosis: null, previousArtifact: null }).why.includes('no version is established: history_conflicting'));
  assert.equal(correlate(i!, MULTI_SERVICE.find((s) => s.id === 'multi-7')!.releases['dev-account/site-dev'], []).reason, 'HISTORY_INVALID');
  assert.equal(correlate(i!, { state: 'read', complete: true, readAt: toUtc(NOW - 1), deployments: [{ at: toUtc(NOW - 90 * HOUR), versions: [{ ref: 'ver_a', percentage: 100 }] }] }, []).reason, 'HISTORY_OUTDATED');
});
test('surroundings do not claim that nothing changed when a list is too short or too old', () => {
  const s = MULTI_SERVICE.find((x) => x.id === 'multi-4')!; const [i] = judge(s); const of = (history: ReleaseHistory, infrastructure = s.infrastructure) => surroundings(i!, { topology: SERVICES, releases: { 'dev-account/site-dev': history }, infrastructure }); const good = s.releases['dev-account/site-dev'] as Extract<ReleaseHistory, { state: 'read' }>;
  assert.equal(of(good).state, 'none_seen'); assert.deepEqual(of({ ...good, deployments: [{ ...good.deployments[0]!, at: toUtc(NOW - 3 * HOUR) }] }).unread, ['deployments of site-dev: history_too_short']); assert.deepEqual(of({ ...good, readAt: toUtc(NOW - 2 * HOUR) }).unread, ['deployments of site-dev: history_outdated']);
  const { readAt: _, ...undated } = good; assert.deepEqual([of(undated).state, of(undated).unread], ['unknown', ['deployments of site-dev: history_undated']]);
  assert.deepEqual(of(good, { ...s.infrastructure!, from: toUtc(NOW - 3 * HOUR) }).unread, ['infrastructure: only_partly_read']); assert.deepEqual(of({ state: 'unknown', reason: 'x' }).unread, ['deployments of site-dev: history_unknown']);
});

test('after a rollback only evidence about the new deployment closes the incident, and everything else says why not', async () => {
  const d = desk(); const { s, e } = await approved(d); d.clock.advance(1000); assert.equal((await s.execute(e.episode)).state, 'verifying'); const calls = d.platform.applied.length;
  d.clock.advance(3 * HOUR); const { verdicts, releases } = d.later(5); const key = 'dev-account/site-dev'; const good = releases[key] as Extract<ReleaseHistory, { state: 'read' }>; const [now, old] = good.deployments;
  const at = (ms: number): string => toUtc(Date.parse(verdicts[0]!.window.from) + ms); const started = Date.parse(s.get(e.episode).executedAt!);
  const cases: [string, ReleaseHistory | undefined, string][] = [
    ['no history', undefined, 'history_unknown'], ['an unreadable history', { state: 'unknown', reason: 'x' }, 'history_unknown'], ['an incomplete one', { ...good, complete: false }, 'history_unknown'], ['one without the time of the read', (({ readAt: _, ...x }) => x)(good), 'history_undated'],
    ['one read before the window ended', { ...good, readAt: at(HOUR / 2) }, 'history_outdated'], ['two deployments at once', { ...good, deployments: [now!, { ...old!, at: now!.at }] }, 'history_conflicting'], ['a wrong order', { ...good, deployments: [old!, now!] }, 'history_unsorted'],
    ['a deployment in the window', { ...good, deployments: [{ ...now!, at: at(1) }, old!] }, 'mixed_versions'], ['split traffic', { ...good, deployments: [{ ...now!, versions: [{ ref: 'x', percentage: 50 }, { ref: 'y', percentage: 50 }] }, old!] }, 'split_traffic'], ['shares under 100', { ...good, deployments: [{ ...now!, versions: [{ ref: 'x', percentage: 99 }] }, old!] }, 'traffic_invalid'],
    ['a newer deployment after the window', { ...good, deployments: [{ at: at(HOUR), versions: [{ ref: 'ver_c', percentage: 100 }] }, now!, old!] }, 'not_the_live_version'], ['the same version from before the change', { ...good, deployments: [{ ...now!, at: toUtc(started - HOUR) }, old!].filter((x) => x === old || x!.at !== old!.at) as never }, 'change_not_in_history'],
  ];
  for (const [name, history, reason] of cases) {
    const list = history ? { [key]: history } : {}; const r = s.recovery(e.episode, verdicts, list);
    assert.deepEqual([r.state, r.release, r.reasons], ['unproven', { state: 'unbound', reason }, [`release: ${reason}`]], name); assert.equal(s.verify(e.episode, verdicts, list).state, 'verifying', name);
  }
  assert.equal(d.platform.applied.length, calls, 'nothing was sent to the platform');
  d.clock.advance(2 * HOUR); assert.deepEqual(s.recovery(e.episode, verdicts, releases).release, { state: 'unbound', reason: 'history_stale' }); assert.equal(s.verify(e.episode, verdicts, releases).state, 'verifying');
});
test('a deployment made while the change was running belongs to the change, and one before its start does not', async () => {
  const d = desk(); const { s, e } = await approved(d); const start = d.clock.nowMs(); d.platform.beforeRead.set(d.platform.reads + 2, () => { d.clock.advance(20_000); }); await s.execute(e.episode);
  const completed = Date.parse(s.get(e.episode).executedAt!); assert.ok(completed >= start + 20_000); d.clock.advance(3 * HOUR); const { verdicts, releases } = d.later(5); const history = releases['dev-account/site-dev'] as Extract<ReleaseHistory, { state: 'read' }>;
  const since = (at: number) => s.recovery(e.episode, verdicts, { 'dev-account/site-dev': { ...history, deployments: [{ ...history.deployments[0]!, at: toUtc(at) }, { ...history.deployments[1]!, at: toUtc(start - 9 * HOUR) }] } }).release;
  assert.equal(since(start + 10_000).state, 'bound'); assert.equal(since(start).state, 'bound'); assert.deepEqual(since(start - 1), { state: 'unbound', reason: 'change_not_in_history' });
});
test('a good end names the deployment and still no cause', async () => {
  const d = desk(); const { s, e } = await approved(d); await s.execute(e.episode); d.clock.advance(3 * HOUR); const { verdicts, releases } = d.later(5); const r = s.recovery(e.episode, verdicts, releases);
  assert.deepEqual([r.state, r.release.state, r.reasons, r.cause], ['recovered', 'bound', [], 'not_established']); assert.deepEqual(s.recovery(e.episode, [], releases).alarms.map((a) => a.reason).every((x) => x === 'NO_LATER_WINDOW'), true);
  // A window that began one moment before the change was complete is about both states.
  const from = Date.parse(verdicts[0]!.window.from); const seen = (completed: number) => recoveryOf(e.incident, verdicts, { clock: d.clock, history: releases['dev-account/site-dev'], change: { startedAt: toUtc(from - HOUR), completedAt: toUtc(completed) } });
  assert.equal(seen(from).state, 'recovered'); assert.equal(seen(from + 1).state, 'unproven'); assert.ok(seen(from + 1).alarms.every((x) => x.reason === 'NO_LATER_WINDOW'));
  assert.equal(s.verify(e.episode, verdicts, releases).state, 'closed');
});

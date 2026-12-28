/** Chains of evidence from one product to the next, and the places where a chain has to break (#36, #102). All inputs are synthetic. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ManualClock, toUtc } from '#shared';
import { classify, correlate, detect, reasonAbout, type InfrastructureChange, type Verdict } from '../index.ts';
import { unknown, type Observation, type ReleaseHistory } from '../../observations/index.ts';
import { calm, change, live, PARTS, version, worker } from '../../testing/reasoned-incidents.ts';
import { NOW } from '../../testing/scenarios.ts';

const HOUR = 3_600_000; const SITE = { account: 'dev-account', alias: 'site-dev', kind: 'worker', environment: 'development' } as const;
const past = (list: readonly Observation[]): Verdict[] => [1, 2, 3, 4, 5, 6].flatMap((n) => detect(list.filter((o) => Date.parse(o.window.to) <= NOW - n * HOUR).map((o) => ({ ...o, freshness: { ...o.freshness, staleAt: toUtc(NOW + HOUR) } })), new ManualClock(NOW)));
/** What is said about every change near the first incident, as `resource: kind limits`. */
function told(observations: readonly Observation[], changes: InfrastructureChange[], history: ReleaseHistory = live(), before = past(observations)): { about: string[]; codes: string[]; link: string } {
  const releases = { 'dev-account/site-dev': { ...history, resource: SITE } as ReleaseHistory }; const verdicts = detect(observations, new ManualClock(NOW)); const [incident] = classify(verdicts, { topology: PARTS, releases, before }); assert.ok(incident);
  const { statements } = reasonAbout({ project: 'model', incident, verdicts, before, topology: PARTS, releases, infrastructure: { from: toUtc(NOW - 24 * HOUR), to: toUtc(NOW), changes } });
  return { about: statements.filter((s) => s.kind === 'possible_explanation' || s.kind === 'supported_correlation').map((s) => `${s.resource}: ${[s.kind, ...s.limits].join(' ')}`), codes: statements.map((s) => `${s.code} ${s.detail}`), link: correlate(incident, releases['dev-account/site-dev'], before).reason };
}
const bad = [...calm(), ...worker(900)]; const RELATED = PARTS['site-dev']!.related;

test('a change of any bound service explains an incident only in its own environment', () => {
  assert.deepEqual([...RELATED].sort(), ['cache', 'files', 'jobs', 'main-db', 'orders'], 'KV, R2, a queue, D1 and a Workflow');
  for (const name of RELATED) {
    const here = change(name, 1, 1); assert.deepEqual(told(bad, [here]).about, [`${name}: supported_correlation`]);
    for (const environment of ['production', 'staging', 'preview'] as const) { const there = told(bad, [{ ...here, environment }]); assert.deepEqual(there.about, [], `${name} in ${environment}`); assert.ok(there.codes.some((c) => c.startsWith('NOTHING_CHANGED_NEARBY'))); }
    const { environment: _, ...unnamed } = here; const open = told(bad, [unnamed]); assert.deepEqual(open.about, [`${name}: possible_explanation NOT_EVERYTHING_WAS_READ`]); assert.ok(open.codes.includes(`NOT_READ infrastructure of ${name}: environment_not_named`));
    assert.deepEqual(told(bad, [here, { ...change('cache', 1, 1), environment: 'staging' }]).about, [`${name}: supported_correlation`], 'a change of another environment is no rival');
  }
});
test('hours that nobody read, or that contradict themselves, break the chain between good and bad', () => {
  const weak = 'possible_explanation NOT_SHOWN_NORMAL_BEFORE'; const deployed = live(version('b', 1)); const gap = [...calm(4), ...worker(900)];
  assert.deepEqual(told(gap, [change('cache', 1, 1)]).about, [`cache: ${weak}`], 'the errors can have begun in the two hours before the change');
  assert.deepEqual(told([...calm(4), ...worker(unknown('gaps'), 3), ...worker(unknown('gaps'), 2), ...worker(900)], [change('cache', 1, 1)]).about, [`cache: ${weak}`]);
  assert.deepEqual([told(gap, [], deployed).about, told(gap, [], deployed).link], [[`site-dev: ${weak}`], 'EARLIER_HOURS_NOT_READ']);
  assert.deepEqual([told(bad, [], deployed).about, told(bad, [], deployed).link], [['site-dev: supported_correlation'], 'NORMAL_BEFORE_BAD_AFTER']);
  const after = [...calm(4), ...worker(5, 2), ...worker(900)]; assert.deepEqual(told(after, [change('cache', 3, 3)]).about, [`cache: ${weak}`], 'one hour after the change is missing');
  const contest = (hoursAgo: number, over: Partial<Verdict> = {}): Verdict[] => past(bad).map((v): Verdict => (v.window.to === toUtc(NOW - hoursAgo * HOUR) ? { ...v, contested: ['READS_DIFFER'], ...over } : v));
  assert.deepEqual(told(bad, [change('cache', 3, 3)]).about, ['cache: supported_correlation']); assert.deepEqual(told(bad, [change('cache', 3, 3)], live(), contest(1)).about, [`cache: ${weak}`], 'the hour after the change contradicts itself');
  assert.deepEqual(told(bad, [change('cache', 1, 1)], live(), contest(1, { state: 'anomaly' })).about, [`cache: ${weak}`], 'nor does a contradicted bad hour speak against the change');
  assert.deepEqual(told(bad, [change('cache', 1, 1)], live(), contest(2)).about, ['cache: supported_correlation'], 'a hole before the last good hour does not matter');
  const doubt = past(bad).map((v): Verdict => (v.window.to === toUtc(NOW - HOUR) ? { ...v, contested: ['READS_DIFFER'] } : v)); assert.deepEqual(told(bad, [change('cache', 1, 1)], live(), doubt).about, [`cache: ${weak}`], 'an older good hour does not replace the contradicted one');
  assert.deepEqual(told(bad, [], live(version('b', 1.5))).link, 'NORMAL_BEFORE_BAD_AFTER', 'a deployment inside an hour that was read leaves no gap');
});
test('a list of deployments that does not say when it was read supports nothing, and blames no version', () => {
  const deployed = live(version('b', 1)) as Extract<ReleaseHistory, { state: 'read' }>; const { readAt: _, ...undated } = deployed;
  const [good, open] = [told(bad, [], deployed), told(bad, [], undated)]; assert.deepEqual([good.about, good.link], [['site-dev: supported_correlation'], 'NORMAL_BEFORE_BAD_AFTER']);
  assert.equal(open.link, 'HISTORY_UNDATED'); assert.ok(open.about.every((x) => x.includes('possible_explanation')), open.about.join()); assert.ok(open.codes.includes('NOT_READ deployments of site-dev: history_undated'), open.codes.join('; '));
  const kind = (history: ReleaseHistory) => { const [i] = classify(detect(bad, new ManualClock(NOW)), { topology: PARTS, releases: { 'dev-account/site-dev': { ...history, resource: SITE } as ReleaseHistory }, before: past(bad) }); return [i!.class, i!.version.state === 'unbound' ? i!.version.reason : 'bound']; };
  assert.deepEqual([kind(deployed), kind(undated)], [['release-regression', 'bound'], ['worker-errors', 'history_undated']], 'only the first one can lead to a proposed rollback');
});

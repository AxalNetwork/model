import assert from 'node:assert/strict';
import test from 'node:test';
import { toUtc } from '../../contracts.ts';
import { bindVersion, compareRelease, historyProblem, previousDeployment, validatesCurrent, wholeTraffic, type Deployment, type ReleaseHistory, type UnboundReason } from '../index.ts';

const T = Date.parse('2026-12-20T00:00:00.000Z'); const at = (hour: number): string => toUtc(T + hour * 3_600_000);
const d = (hour: number, ...versions: [string, number][]): Deployment => ({ at: at(hour), versions: versions.map(([ref, percentage]) => ({ ref, percentage })) });
const read = (deployments: readonly Deployment[], over: object = {}): ReleaseHistory => ({ state: 'read', complete: true, readAt: at(100), deployments, ...over });
const window = (from: number, to: number) => ({ from: at(from), to: at(to) });
const A = d(0, ['ver_a', 100]); const B = d(10, ['ver_b', 100]); const again = d(20, ['ver_a', 100]);
/** A, then B, then A again. */
const three = read([again, B, A]);

const BOUND: [string, number, number, string, number, boolean][] = [
  ['starts at the deployment', 10, 12, 'ver_b', 10, false], ['ends at the next deployment', 18, 20, 'ver_b', 10, false], ['ends at the first deployment after A', 8, 10, 'ver_a', 0, false],
  ['starts at the rollback', 20, 22, 'ver_a', 20, true], ['lies far after it', 40, 41, 'ver_a', 20, true], ['starts with the very first deployment', 0, 1, 'ver_a', 0, false],
];
for (const [name, from, to, ref, since, live] of BOUND) test(`a window that ${name} belongs to one deployment`, () => {
  assert.deepEqual(bindVersion(window(from, to), three), { state: 'bound', ref, since: at(since) }); assert.equal(validatesCurrent(window(from, to), three), live);
});
const UNBOUND: [string, [number, number], ReleaseHistory, UnboundReason][] = [
  ['one hour before a deployment to one after it', [9, 11], three, 'mixed_versions'], ['over the whole life of B', [9, 21], three, 'mixed_versions'], ['before every deployment', [-2, -1], three, 'history_unknown'], ['from before the first deployment', [-1, 1], three, 'history_unknown'],
  ['without length', [12, 12], three, 'window_invalid'], ['backwards', [13, 12], three, 'window_invalid'], ['at the moment of a deployment, without length', [10, 10], three, 'window_invalid'],
  ['with oldest first', [12, 13], read([A, B]), 'history_unsorted'], ['with one entry out of place', [22, 23], read([again, A, B]), 'history_unsorted'],
  ['with two versions at one instant', [12, 13], read([d(10, ['ver_c', 100]), B, A]), 'history_conflicting'], ['with the same version twice at one instant', [12, 13], read([B, B, A]), 'history_conflicting'], ['with a tie far in the past', [22, 23], read([again, B, A, A]), 'history_conflicting'],
  ['with split traffic', [12, 13], read([d(10, ['ver_a', 50], ['ver_b', 50]), A]), 'split_traffic'], ['with a version at no share', [12, 13], read([d(10, ['ver_a', 0], ['ver_b', 100]), A]), 'split_traffic'],
  ...([[90], [101], [-1, 101], [-50, 50, 100], [NaN], [Infinity], [50, 49]] as number[][]).map((shares): [string, [number, number], ReleaseHistory, UnboundReason] => [`with shares ${shares.join('+')}`, [12, 13], read([d(10, ...shares.map((p, i): [string, number] => [`ver_${i}`, p])), A]), 'traffic_invalid']),
  ['with a share that is text', [12, 13], read([{ at: at(10), versions: [{ ref: 'ver_b', percentage: '100' as never }] }, A]), 'traffic_invalid'], ['with one version twice', [12, 13], read([d(10, ['ver_b', 50], ['ver_b', 50]), A]), 'version_repeated'],
  ['with an entry without versions', [12, 13], read([{ at: at(10), versions: [] }, A]), 'history_malformed'], ['with an entry without a time', [12, 13], read([{ at: 'yesterday', versions: B.versions }, A]), 'history_malformed'], ['with an empty entry', [12, 13], read([null as never]), 'history_malformed'], ['with a list that is none', [12, 13], read(null as never), 'history_malformed'],
  ['with a history that is not complete', [12, 13], read([B, A], { complete: false }), 'history_unknown'], ['without a history', [12, 13], { state: 'unknown', reason: 'gaps' }, 'history_unknown'], ['without a deployment', [12, 13], read([]), 'history_unknown'],
  ['with a history read before the window ended', [12, 13], read([B, A], { readAt: at(12.5) }), 'history_outdated'], ['with a history that does not say when it was read', [12, 13], read([B, A], { readAt: undefined }), 'history_undated'], ['with a history read at no time', [12, 13], read([B, A], { readAt: 'x' }), 'history_malformed'],
];
for (const [name, [from, to], history, reason] of UNBOUND) test(`a window ${name} has no version, and never proves the current one`, () => {
  assert.deepEqual(bindVersion(window(from, to), history), { state: 'unbound', reason }); assert.equal(validatesCurrent(window(from, to), history), false);
});

test('a history read exactly at the end of the window is enough', () => assert.equal(bindVersion(window(12, 13), read([B, A], { readAt: at(13) })).state, 'bound'));
test('a rollback to A is a third deployment, with a predecessor of its own', () => {
  const first = bindVersion(window(1, 2), three); const third = bindVersion(window(21, 22), three); assert.ok(first.state === 'bound' && third.state === 'bound' && first.ref === third.ref && first.since !== third.since);
  assert.deepEqual([previousDeployment(three, at(20)), previousDeployment(three, at(10)), previousDeployment(three, at(0)), previousDeployment(three, at(5)), previousDeployment(read([A, B]), at(10))], [B, A, undefined, undefined, undefined]);
});
test('a newer deployment after the window ends its claim about the current version, and nothing else', () => {
  const w = window(12, 13); assert.equal(validatesCurrent(w, read([B, A])), true); assert.equal(validatesCurrent(w, three), false); assert.deepEqual(bindVersion(w, three), bindVersion(w, read([B, A])));
});
test('shares with two decimals add up, also where binary numbers do not', () => {
  const uneven = [14.29, 14.29, 14.29, 14.29, 14.29, 14.29, 14.26]; assert.ok(wholeTraffic(uneven)); assert.ok(wholeTraffic([0.1, 0.2, 99.7])); assert.ok(!wholeTraffic([33.33, 33.33, 33.33])); assert.ok(!wholeTraffic([99.99])); assert.ok(!wholeTraffic([]));
});
test('a history is looked at once for each window, however long it is', () => {
  const cost = (n: number): number => { let reads = 0; const list = new Proxy(Array.from({ length: n }, (_, i) => d(-i, [`ver_${i}`, 100])), { get(t, k, r) { if (typeof k === 'string' && /^\d+$/.test(k)) reads += 1; return Reflect.get(t, k, r) as unknown; } }); assert.equal(historyProblem(list), null); validatesCurrent(window(1, 2), read(list)); return reads; };
  assert.ok(cost(2000) / cost(200) < 11);
});
test('two releases are not compared on a history that contradicts itself', () => {
  const r = compareRelease([], read([B, B, A])); assert.deepEqual([r.state, r.state === 'unknown' && r.reason], ['unknown', 'HISTORY_INVALID']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeStates, symbolDigests, type ChangeFacts, type SymbolGraph } from '../index.ts';
import { throwsCode } from './support.ts';

const C = 'a'.repeat(40);
const graph = (places: [number, number][], over: { commit?: string; found?: string; truncated?: boolean } = {}): SymbolGraph => ({
  info: () => ({ commit: over.commit ?? C }),
  definition: (q) => ({ commit: over.found ?? C, truncated: over.truncated ?? false, results: q.name === 'retry' ? places.map(([startLine, endLine]) => ({ ref: { commit: C, path: q.path, startLine, endLine } })) : [] }),
});
const digest = (g: SymbolGraph, text: string | null) => symbolDigests(g, C, () => text)('src/a.ts', 'retry');

test('a symbol keeps its digest when it moves, and changes it when its own lines or another definition change', () => {
  const before = digest(graph([[1, 2]]), 'one\ntwo\nthree');
  assert.ok(before);
  assert.equal(digest(graph([[3, 4]]), 'x\r\ny\r\none\r\ntwo'), before);
  assert.notEqual(digest(graph([[1, 2]]), 'one\n2\nthree'), before);
  assert.notEqual(digest(graph([[1, 2], [3, 3]]), 'one\ntwo\nthree'), before);
  assert.equal(digest(graph([[3, 3], [1, 2]]), 'one\ntwo\nthree'), digest(graph([[1, 2], [3, 3]]), 'one\ntwo\nthree'));
});

test('a symbol that cannot be read in full has no digest, and another commit is refused', () => {
  for (const [g, text] of [[graph([]), 'a'], [graph([[1, 1]]), null], [graph([[1, 9]]), 'a'], [graph([[1, 1]], { truncated: true }), 'a']] as const) assert.equal(digest(g, text), null);
  assert.throws(() => digest(graph([[1, 1]], { commit: 'b'.repeat(40) }), 'a'), throwsCode('LESSON_INVALID'));
  assert.throws(() => digest(graph([[1, 1]], { found: 'b'.repeat(40) }), 'a'), throwsCode('LESSON_INVALID'));
});

const S = (c: string) => c.repeat(40);
const changes = (over: Partial<ChangeFacts> = {}, inside: string[] = []) => changeStates({ commit: C, contains: (x) => inside.includes(x), pulls: [], reverts: [], ...over }, C);

test('a change is merged, taken back, rejected, open or unknown', () => {
  const pull = (state: 'open' | 'closed', mergeCommit: string | null) => [{ state, mergeCommit, commits: [S('1'), S('2')] }];
  assert.equal(changes({}, [S('1')])(S('1')), 'merged');
  assert.equal(changes({ pulls: pull('closed', S('9')) }, [S('9')])(S('2')), 'merged', 'a squash merge stands for the commits of its pull request');
  assert.equal(changes({ pulls: pull('closed', S('9')), reverts: [{ by: S('8'), of: S('9') }] }, [S('9'), S('8')])(S('2')), 'reverted');
  assert.equal(changes({ pulls: pull('closed', null) })(S('1')), 'rejected');
  assert.equal(changes({ pulls: [...pull('closed', null), ...pull('open', null)] })(S('1')), 'open', 'another pull request carries it');
  assert.equal(changes()(S('1')), null, 'nobody knows the commit');
  assert.equal(changes({ contains: () => null, pulls: pull('closed', null) })(S('1')), null, 'the history is too short to tell');
  assert.equal(changes({ pulls: pull('closed', S('9')) })(S('1')), null, 'merged somewhere else');
  assert.equal(changes()('abc'), null);
});

test('taking back a revert puts the change in force again, and a revert elsewhere does not count', () => {
  const reverts = [{ by: S('2'), of: S('1') }, { by: S('3'), of: S('2') }];
  assert.equal(changes({ reverts }, [S('1'), S('2'), S('3')])(S('1')), 'merged');
  assert.equal(changes({ reverts }, [S('1'), S('2')])(S('1')), 'reverted');
  assert.equal(changes({ reverts }, [S('1')])(S('1')), 'merged');
  // Two commits that claim to revert each other must not loop.
  assert.doesNotThrow(() => changes({ reverts: [{ by: S('2'), of: S('1') }, { by: S('1'), of: S('2') }] }, [S('1'), S('2')])(S('1')));
  assert.throws(() => changes({ reverts: [{ by: 'short', of: S('1') }] }), throwsCode('LESSON_INVALID'));
  assert.throws(() => changeStates({ commit: S('b'), contains: () => true, pulls: [], reverts: [] }, C), throwsCode('LESSON_INVALID'));
});

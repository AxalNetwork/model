import assert from 'node:assert/strict';
import { test } from 'node:test';
import { symbolDigests, type SymbolGraph } from '../index.ts';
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

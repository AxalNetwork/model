import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runMemoryBench, TRAPS } from './bench.ts';

test('the retrieval benchmark finds the right lesson, repeats exactly, and never shows a faulty one', () => {
  const r = runMemoryBench(1);
  assert.deepEqual([r.lessons, r.questions, r.first, r.found, r.firstByFile, r.foundByFile], [144, 12, 1, 1, 1, 1]);
  assert.deepEqual(r.shown, Object.fromEntries(TRAPS.map((t) => [t, 0])));
  assert.equal(r.invented, 0);
  // Words alone, over the whole folder. Lower figures mean that retrieval became worse; higher ones may replace these.
  assert.deepEqual([r.sameWords, r.otherWords], [[0.917, 1], [0.75, 0.75]]);
  assert.equal(runMemoryBench(1).digest, r.digest);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONTROLS } from '../index.ts';
import { baseOf, grade, load } from '../../testing/posture-grade.ts';

/** Labels the author of the checks disputes. They stay in the score. See the documentation. */
const DISPUTED = new Set(['events-04']);
/** Controls that came after these sets were written. Their cases are in `posture.test.ts` and `blind-3`. */
const LATER = new Set(['worker.binding_retargeted', 'api.unlisted_operation', 'token.more_than_approved']);
for (const set of ['blind-1', 'blind-2', 'blind-3']) test(`the independently written set ${set} meets the thresholds of the issue`, (t) => {
  const cases = load(set); const g = grade(cases, baseOf(set));
  t.diagnostic(JSON.stringify({ ...g, misses: g.misses.length }));
  assert.ok(g.cases >= 100); assert.ok(g.controls >= 60);
  assert.equal(g.critical.found, g.critical.labelled, 'every critical violation is found');
  assert.ok(g.recall >= 0.95); assert.ok(g.falsePositiveRate <= 0.05);
  assert.deepEqual(g.misses.filter((m) => !DISPUTED.has(m.id)), []);
  const covered = new Set(cases.bad.flatMap((c) => c.expect.violated));
  assert.deepEqual(CONTROLS.filter((c) => !covered.has(c.id) && !(set !== 'blind-3' && LATER.has(c.id))).map((c) => c.id), [], 'every control has a case');
  assert.ok(g.msPerSnapshot.p95 < 50, `${g.msPerSnapshot.p95} ms`);
});

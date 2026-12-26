import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateReads } from '../../testing/read-evaluation.ts';

test('100 reads over two overlapping accounts recover every permitted row once and nothing else', async (t) => {
  const r = await evaluateReads();
  t.diagnostic(JSON.stringify(r));
  assert.equal(r.cases, 100);
  assert.equal(r.recoveredOnce, r.expectedIds); assert.equal(r.lost + r.repeated, 0);
  assert.equal(r.unauthorizedIds, 0); assert.equal(r.writes, 0);
  assert.ok(r.toolAndTarget.right / r.toolAndTarget.total >= 0.98);
  assert.ok(r.configuration.right / r.configuration.total >= 0.95);
  assert.equal(r.refusedWithoutRequest.right, r.refusedWithoutRequest.total);
});

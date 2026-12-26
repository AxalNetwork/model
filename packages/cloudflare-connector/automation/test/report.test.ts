import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundle, codeDigest } from '../../testing/evidence.ts';
import { costAttribution } from '../../testing/report.ts';

test('a bill is split without losing, inventing or silently moving money', () => { const r = costAttribution(); assert.deepEqual([r.balanced, r.movedWithoutRule], [r.bills, 0]); });
test('the evidence can be repeated: no time of a machine, and the same digest twice', async () => {
  const [a, b] = await Promise.all([bundle(), bundle()]); assert.deepEqual(a, b); assert.equal(a.evidence, 'mock-only');
  const text = JSON.stringify(a.measurements); assert.doesNotMatch(text, /"(?:ms|realMs)[A-Z]/); assert.match(text, /"notMeasured"/); assert.equal(a.code, codeDigest());
});

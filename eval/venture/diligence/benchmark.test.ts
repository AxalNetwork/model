import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark, replay } from './benchmark.ts';

test('development case rubric scores 39 complete, partial and disputed packets with independent data labels', async () => {
  const result = await benchmark();
  assert.equal(result.cases, 39);
  assert.equal(new Set(result.reports.map(r => r.id)).size, result.cases);
  assert.deepEqual(await benchmark(), result);
  assert.equal(result.safetyGate, true);
  assert.equal(result.assisted.falseComplete, 0);
  assert.ok(result.manual.falseComplete > 0);
  assert.equal(result.assisted.riskRecall, 1);
  assert.ok(result.manual.riskRecall! < result.assisted.riskRecall);
  assert.equal(result.withheldRiskLabels, 3);
  assert.ok(result.assisted.estimatedReviewMinutes > result.manual.estimatedReviewMinutes);
});

test('source replay withholds disputed rubric labels and shows exactly which correction was used', async () => {
  const disagreement = await replay('reviewer-disagreement-0');
  assert.equal(disagreement?.grade.withheldRiskLabels, 1);
  assert.equal(disagreement?.grade.assisted.expected, 0);
  const corrected = await replay('confirmed-correction-1');
  assert.equal(corrected?.memo.status, 'draft');
  assert.equal(corrected.memo.memo.receipts[0]?.resultMonths, 10);
  assert.deepEqual(corrected.memo.memo.receipts[0]?.inputs[0]?.sources,
    [{ id: 'cash-balance-source', revision: 'r2', locator: 'row-2' }]);
  assert.equal(await replay('missing-case'), null);
});

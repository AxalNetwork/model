import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark, explanationChecks } from './benchmark.ts';
import { cases } from './cases.ts';
import { methods, resultIssues } from './contract.ts';
import { discover } from './discovery.ts';

for (const scenario of cases) {
  test(scenario.id, async () => {
    for (const method of methods) {
      const { input, labels } = scenario.setup();
      const result = await discover(input.port, input.request, method);
      assert.deepEqual(resultIssues(result), []);
      if (labels.alternative || labels.unavailable) {
        assert.deepEqual(result, labels.unavailable ? { status: 'unavailable' } :
          { status: 'alternative-for-review', method, nextStep: 'review-service-brief' });
        continue;
      }
      assert.equal(result.status, 'options-for-review');
      assert.equal(new Set(result.options.map(row => row.id)).size, result.options.length);
      for (const row of result.options) {
        assert.ok(Object.hasOwn(labels.grades, row.id), row.id);
        assert.ok(explanationChecks(row, input, labels).every(Boolean), row.id);
      }
      if (method === 'semantic' && labels.expectedSemanticFirst) {
        assert.deepEqual(result.options.filter(row => row.rank === 1).map(row => row.id), [labels.expectedSemanticFirst]);
      }
    }
  });
}

test('replays the comparison across locales with no hard eligibility or explanation failures', async () => {
  assert.equal(new Set(cases.map(item => item.id)).size, 39);
  const report = await benchmark();
  assert.ok(report.tags.meanNdcgAtLimit < report.evidence.meanNdcgAtLimit);
  assert.ok(report.evidence.meanNdcgAtLimit < report.semantic.meanNdcgAtLimit);
  for (const result of Object.values(report)) {
    assert.equal(result.safetyFailures, 0);
    assert.equal(result.explanationAccuracy.supported, result.explanationAccuracy.tested);
  }
});

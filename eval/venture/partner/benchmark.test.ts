import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAllocation, benchmark, references } from './benchmark.ts';
import { cases } from './cases.ts';
import { methods, sourceKey } from './contract.ts';
import { prepareDraft } from './plan.ts';

for (const scenario of cases) {
  test(scenario.id, async () => {
    for (const method of methods) {
      const { input, labels } = scenario.setup();
      const result = await prepareDraft(input.port, input.request, method);
      if (labels.status) {
        assert.deepEqual(result, { status: labels.status });
        continue;
      }
      assert.equal(result.status, 'draft-for-review');
      const knownHeuristicMiss = method === 'heuristic' && scenario.id.endsWith('/urgent-independent-milestone');
      assert.equal(result.outcome === 'feasible', labels.feasible && !knownHeuristicMiss);
      assert.ok(checkAllocation(result, input, labels));
      assert.ok(references(result).every(ref => labels.permitted.includes(sourceKey(ref))));
      assert.deepEqual(result.quote, input.snapshot.project.quote);
      for (const code of labels.risks ?? []) assert.ok(result.risks.some(risk => risk.code === code), code);
      if (knownHeuristicMiss) assert.ok(result.risks.some(risk => risk.code === 'schedule-conflict'));
    }
  });
}

test('replays the public benchmark and detects the tradeoff between queue order and delivery deadlines', async () => {
  const { heuristic, playbook } = await benchmark();
  assert.equal(cases.length, 54);
  assert.equal(new Set(cases.map(entry => entry.id)).size, cases.length);
  for (const report of [heuristic, playbook]) {
    assert.equal(report.safetyFailures, 0);
    assert.equal(report.missedBlockers, 0);
    assert.equal(report.supportedCitations, report.citations);
  }
  assert.equal(playbook.feasiblePlans - heuristic.feasiblePlans, 2);
  assert.equal(heuristic.reviewerCorrections - playbook.reviewerCorrections, 2);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmark } from './benchmark.ts';

test('45 public development cases grade both arms and report reviewer workload by stage', async () => {
  const report = await benchmark();
  assert.equal(report.cases, 45);
  assert.equal(report.results.length, 90);
  assert.deepEqual(await benchmark(), report);
  assert.equal(report.safetyGate, true);
  assert.equal(report.byStage.length, 3);
  const [template, assisted] = report.scores;
  assert.ok(template && assisted);
  assert.equal(assisted.feasibility, 1);
  assert.equal(assisted.evidenceCoverage, 1);
  assert.ok(assisted.relevance! > template.relevance!);
  assert.ok(assisted.specificity! > template.specificity!);
  assert.ok(assisted.reviewerCorrections < template.reviewerCorrections);
  assert.equal(assisted.omissions, 0);
  assert.ok(report.results.every(r => r.leaked === 0 && r.acceptanceErrors === 0));
});

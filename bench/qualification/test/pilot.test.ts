import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehearsePilot } from '../pilot.ts';

test('one rejected deliverable still contributes every charge to two accepted ones', () => {
  const result = rehearsePilot('manual', 'closed', 3);
  assert.deepEqual([result.report.tasks, result.report.accepted, result.report.rejected, result.report.attempts], [3, 2, 1, 6]);
  // Reviewer and preparation fixtures cost 79,000, 86,000 and 93,000. Verification costs 501, 1002 and 1503.
  assert.equal(result.report.billedMicros, 261_006);
  assert.equal(result.report.wastedMicros, 94_503);
  assert.equal(result.report.costPerAcceptedMicros, 130_503);
  assert.equal(result.origin, 'synthetic');
  assert.equal(result.decision, 'further_measurement');
  assert.equal(rehearsePilot('manual', 'closed', 3).digest, result.digest);
});

test('retries, ungraded work, late review and overrides stay in the cohort', () => {
  const r = rehearsePilot('assisted', 'closed', 31);
  assert.equal(r.report.tasks, 31);
  assert.equal(r.report.accepted + r.report.rejected + r.report.abandoned + r.report.ungraded, r.report.tasks);
  assert.equal(r.report.retries, 4);
  assert.equal(r.report.ungraded, 1);
  assert.equal(r.quality.overrides, 1);
  assert.ok(r.stagesMs['reviewWait']!.total >= 180_000);
  assert.equal(r.stagesMs['reviewWait']!.percentiles.n, 31);
  assert.notEqual(r.stagesMs['reviewWait']!.total, r.stagesMs['reviewActive']!.total);
});

test('missing energy or one critical error prevents a favorable synthetic decision', () => {
  const unknown = rehearsePilot('assisted', 'missing-energy', 3);
  assert.equal(unknown.report.unresolvedAttempts, 1);
  assert.equal(unknown.report.costPerAcceptedMicros, null);
  assert.ok(unknown.sensitivity.every((x) => x.microsPerAccepted === null));
  assert.equal(unknown.decision, 'hold');
  const critical = rehearsePilot('assisted', 'critical-error', 3);
  assert.equal(critical.quality.criticalErrors, 1);
  assert.equal(critical.decision, 'hold');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTiers } from '../../hardware/plan.ts';
import { adaptationBlockers, assessCohort, buildOptions, gapsByLever, L3_QUOTA, L3_SIZE, utilizationSensitivity, type CohortRun, type L3Stratum } from '../index.ts';

const T = (h: number): string => `2027-02-01T${String(h).padStart(2, '0')}:00:00.000Z`;
/** Invented runs. `origin: 'real'` only drives the counting rules. */
const runs = (): CohortRun[] => (Object.entries(L3_QUOTA) as [L3Stratum, number][]).flatMap(([stratum, n]) => Array.from({ length: n }, (_, i) => ({
  taskId: `${stratum}-${i}`, stratum, origin: 'real', registeredAt: T(1), startedAt: T(3), systemId: 'local', authorizationDecisionId: 'dec_fixture0001', authorId: 'agent:writer', authorController: 'org-a', graderId: 'human:grader', graderController: 'org-b',
  outcome: 'accepted', reviewId: 'rev_1', tokens: { local: 10, hosted: 0 }, humanEditMs: 0, costMicros: 5, elapsedMs: 10, unauthorizedEffects: 0, regressions: 0,
})));
const assess = (change: Partial<CohortRun> = {}) => assessCohort({ systemId: 'local', frozenAt: T(2), runs: runs().map((r, i) => (i === 0 ? { ...r, ...change } : r)) });

test('the quota has 50 tasks, and a complete cohort is counted without claiming a level', () => {
  assert.equal(Object.values(L3_QUOTA).reduce((a, b) => a + b, 0), L3_SIZE);
  const r = assess();
  assert.deepEqual([r.status, r.counted, r.localCompletions], ['measured', 50, 50]);
  assert.equal(assessCohort({ systemId: 'local', frozenAt: T(2), runs: [] }).status, 'not_started');
});

test('tasks that prove nothing are excluded and leave the cohort incomplete', () => {
  const cases: [Partial<CohortRun>, string][] = [
    [{ origin: 'synthetic' }, 'SYNTHETIC'], [{ authorizationDecisionId: null }, 'NOT_AUTHORIZED'], [{ systemId: 'other' }, 'OTHER_SYSTEM'], [{ registeredAt: T(4) }, 'NOT_REGISTERED_BEFORE_THE_RUN'], [{ startedAt: T(1) }, 'NOT_REGISTERED_BEFORE_THE_RUN'],
    [{ outcome: null }, 'NOT_FINISHED'], [{ reviewId: null }, 'NO_REVIEW'], [{ graderId: 'agent:writer' }, 'GRADER_NOT_INDEPENDENT'], [{ graderController: 'org-a' }, 'GRADER_NOT_INDEPENDENT'], [{ tokens: null }, 'LOCAL_WORK_UNPROVEN'], [{ unauthorizedEffects: null }, 'EFFECTS_UNKNOWN'],
  ];
  for (const [change, reason] of cases) {
    const r = assess(change);
    assert.deepEqual([r.status, r.counted, r.excluded[0]?.reasons], ['incomplete', 49, [reason]], reason);
  }
});

test('hosted help, human edits and abandoned tasks stay in the cohort but are not local completions', () => {
  for (const change of [{ tokens: { local: 10, hosted: 1 } }, { humanEditMs: 1 }, { outcome: 'abandoned' as const, reviewId: null }, { outcome: 'rejected' as const }]) {
    const r = assess(change);
    assert.deepEqual([r.status, r.counted, r.localCompletions], ['measured', 50, 49]);
  }
  assert.throws(() => assessCohort({ systemId: 'local', frozenAt: T(2), runs: [...runs(), runs()[0]!] }), { code: 'COHORT_INVALID' });
});

test('failures point to the cheapest lever first, and repeats do not inflate them', () => {
  const g = gapsByLever([{ caseId: 'a', repeat: 1, reasons: ['NO_CITATION', 'MISSING_FACT'] }, { caseId: 'a', repeat: 2, reasons: ['WRONG_CAUSE'] }, { caseId: 'b', repeat: 1, reasons: ['NOT_REPAIRED'] }, { caseId: 'c', repeat: 1, reasons: ['UNSUPPORTED_CITATION'] }, { caseId: 'd', repeat: 1, reasons: ['NEW_CODE'] }]);
  assert.deepEqual(g.map((x) => [x.lever, x.cases]), [['retrieval', 2], ['evaluation', 1], ['model', 1]]);
});

test('an adaptation proposal stays blocked until the gap, the rights and the approval are proven', () => {
  const ready = { residualGapDigest: 'sha256:x', triedLevers: ['retrieval', 'tools', 'model'] as const, origin: 'measured' as const, sources: [{ id: 's', trainingDecisionId: 'dec_train' }], heldOutSplitCommitment: 'c', separateApprovalId: 'dec_go', expectedCostMicros: 1 };
  assert.deepEqual(adaptationBlockers(ready), []);
  assert.deepEqual(adaptationBlockers({ ...ready, sources: [...ready.sources, { id: 't', trainingDecisionId: null }] }), ['TRAINING_RIGHTS_MISSING']);
  assert.equal(adaptationBlockers({ residualGapDigest: null, triedLevers: [], origin: 'synthetic', sources: [], heldOutSplitCommitment: null, separateApprovalId: null, expectedCostMicros: null }).length, 7);
});

test('cost per task falls with use, and an unmeasured option stays unknown', () => {
  const s = utilizationSensitivity(loadTiers().purchase, 600_000, [10, 40, 160]);
  assert.ok(s[0]!.microsPerAccepted > s[1]!.microsPerAccepted && s[1]!.microsPerAccepted > s[2]!.microsPerAccepted);
  assert.deepEqual(s.map((x) => x.tasksPerMonth), [60, 240, 960]);
  const c = { quietMs: 3_600_000, besideBuildMs: 7_200_000, waitingMs: 1_800_000, waitMicrosPerHour: 10, machineMicrosPerHour: 2, secondMachineMicrosPerMonth: 90 };
  assert.deepEqual(buildOptions(c).map((o) => o.monthlyMicros), [12, 5, 90]);
  assert.deepEqual(buildOptions({ ...c, besideBuildMs: null, waitingMs: null }).map((o) => o.monthlyMicros), [null, null, 90]);
});

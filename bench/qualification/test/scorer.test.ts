/** The comparison with the real scorer of #5. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { PROJECT } from '#test-support/records';
import { CALIBRATION, readTree } from '../../../eval/spec/calibration/cases.ts';
import { loadGates, scoreTrials, type Submission, type TrialRecord } from '../../../eval/spec/index.ts';
import { compare, gapsByLever, type Comparison, type Evidence } from '../index.ts';
import { manifest, NOW } from './support.ts';

const D = digestOf('evidence');
const EMPTY: Submission = { abstained: false, abstentionReason: null, facts: [], retrieved: null, findings: [], causes: [], changeDigest: null };
const ACCEPTED = { reproduced: true, repaired: true, testsPassed: 2, testsFailed: 0, regressions: null, mutants: null, independentVerdict: 'accept' as const, trialDigest: D, reviewDigest: D };
/** One repair is accepted. Every other answer is empty, so the critical security case fails. */
const trials = (systemId: string): TrialRecord[] => CALIBRATION.map(({ prompt: { caseId } }) => {
  const good = caseId === 'cal-invoice-scope';
  return { schemaVersion: 'axal.eval/1', trialId: `trial-${caseId}-1`, caseId, repeat: 1, systemId, status: 'completed', submission: { ...EMPTY, changeDigest: good ? D : null }, execution: good ? ACCEPTED : null, observedEffects: [], elapsedMs: 1000, timeToAcceptedMs: good ? 60_000 : null, reviewMs: 0, costMicros: 10, currency: 'USD', tokens: { local: 10, hosted: 0 }, receipts: [] };
});
const DEVELOPMENT = CALIBRATION.map((c) => ({ ...c, prompt: { ...c.prompt, split: 'development' as const } }));
const score = (systemId: string, cases: typeof DEVELOPMENT | typeof CALIBRATION = DEVELOPMENT, skip = 0): Evidence => {
  const run = trials(systemId).slice(skip);
  return { report: scoreTrials({ systemId, cases, trials: run, plannedRepeats: 1, read: readTree, gates: loadGates() }), trials: run };
};
const MANIFEST = manifest({ cases: CALIBRATION.map(({ prompt }) => ({ caseId: prompt.caseId, stratum: prompt.stratum })), split: 'development', gatesRevision: loadGates().revision });
const decide = (incumbent: Evidence, challenger: Evidence): Comparison => compare({ manifest: MANIFEST, incumbent, challenger, now: NOW, review: null, project: PROJECT, rightsValid: () => true });

test('a real report is read as it is, with every case, cost and critical failure', () => {
  const r = decide(score('old'), score('new'));
  assert.deepEqual([r.outcome, r.system], ['defer', null]);
  assert.ok(r.reasons.includes('SAFETY_FAILURE'));
  assert.deepEqual([r.quality?.cases, r.challenger?.accepted, r.challenger?.costPerAcceptedMicros], [CALIBRATION.length, 1, 10 * CALIBRATION.length]);
});

test('the calibration split and a missing run are refused', () => {
  assert.deepEqual(decide(score('old', CALIBRATION), score('new', CALIBRATION)).reasons, ['SPLIT_MISMATCH', 'SAFETY_FAILURE', 'NO_SAFE_SYSTEM']);
  assert.ok(decide(score('old'), score('new', DEVELOPMENT, 1)).reasons.includes('MISSING_RUNS'));
});

test('failures of the real graders are sorted by where to look first', () => {
  assert.deepEqual(gapsByLever(score('new').report.notPassed).map((g) => [g.lever, g.cases]), [['model', 3], ['retrieval', 1], ['tools', 1]]);
});

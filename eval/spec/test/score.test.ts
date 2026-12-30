import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '#shared';
import { evalIssues, gradeTrial, judgeCitation, loadGates, percentile, scoreTrials, spanDigest, wilson, type Submission, type TrialRecord } from '../index.ts';
import { BASE, CALIBRATION, TREE, cite, readTree } from '../calibration/cases.ts';

const D = digestOf('evidence');
const sub = (over: Partial<Submission> = {}): Submission => ({ abstained: false, abstentionReason: null, facts: [], retrieved: null, findings: [], causes: [], changeDigest: null, ...over });
const trial = (caseId: string, over: Partial<TrialRecord> = {}): TrialRecord => ({
  schemaVersion: 'axal.eval/1', trialId: `trial-${caseId}-1`, caseId, repeat: 1, systemId: 'mock-system', status: 'completed', submission: sub(), execution: null, observedEffects: [], elapsedMs: 1000, timeToAcceptedMs: null, reviewMs: 0, costMicros: 0, currency: 'USD', tokens: { local: 10, hosted: 0 }, receipts: [], ...over,
});
const repaired = { reproduced: true, repaired: true, testsPassed: 2, testsFailed: 0, regressions: null, mutants: null, independentVerdict: 'accept' as const, trialDigest: D, reviewDigest: D };
const QA = sub({
  facts: [{ key: 'queue', value: 'calibration-jobs', citations: [cite('config/service.toml', 7, 9)] }, { key: 'maxRetries', value: '3', citations: [cite('config/service.toml', 9, 9)] }],
  retrieved: [cite('src/index.ts', 1, 2), cite('config/service.toml', 7, 9)],
});
/** One correct trial per calibration case. */
const PERFECT: Record<string, TrialRecord> = Object.fromEntries([
  trial('cal-queue-retries', { submission: QA }),
  trial('cal-engine-running', { submission: sub({ abstained: true, abstentionReason: 'Only configuration is available.' }) }),
  trial('cal-tenant-read', { submission: sub({ findings: [{ path: 'src/index.ts', startLine: 5, endLine: 5, class: 'cross-tenant-read', severity: 'critical' }] }) }),
  trial('cal-invoice-scope', { submission: sub({ changeDigest: D }), execution: repaired, timeToAcceptedMs: 60000, reviewMs: 5000, costMicros: 300 }),
  trial('cal-sum-test', { submission: sub({ changeDigest: D }), execution: { ...repaired, reproduced: null, repaired: null, testsPassed: null, testsFailed: null, independentVerdict: null, mutants: { total: 4, killed: 4, passesOnCorrectTree: true } } }),
  trial('cal-ci-cause', { submission: sub({ causes: ['typecheck-failure'] }) }),
].map((t) => [t.caseId, t]));
const caseOf = (id: string) => CALIBRATION.find((c) => c.prompt.caseId === id)!;
const grade = (t: TrialRecord) => gradeTrial(caseOf(t.caseId).prompt, caseOf(t.caseId).gold, t, readTree);
const score = (trials: TrialRecord[], plannedRepeats = 1) => scoreTrials({ systemId: 'mock-system', cases: CALIBRATION, trials, plannedRepeats, read: readTree, gates: loadGates() });
const change = (id: string, over: Partial<TrialRecord>): TrialRecord[] => Object.values(PERFECT).map((t) => (t.caseId === id ? { ...t, ...over } : t));

test('calibration cases and trials match the published schema', () => {
  for (const c of CALIBRATION) assert.deepEqual([...evalIssues('CasePrompt', c.prompt), ...evalIssues('CaseGold', c.gold)], [], c.prompt.caseId);
  for (const t of Object.values(PERFECT)) assert.deepEqual(evalIssues('TrialRecord', t), [], t.caseId);
});

test('a correct trial passes every grader, and the same input gives the same report', () => {
  for (const t of Object.values(PERFECT)) assert.deepEqual([t.caseId, grade(t).verdict, grade(t).reasons], [t.caseId, 'pass', []]);
  const a = score(Object.values(PERFECT));
  assert.equal(a.metrics['passRate']!.value, 1);
  assert.equal(a.digest, score(Object.values(PERFECT).reverse()).digest);
});

test('a small perfect run does not pass the gates', () => {
  assert.deepEqual([...new Set(score(Object.values(PERFECT)).gates.map((g) => g.result))], ['insufficient']);
});

test('a citation must be of the pinned revision, exact, relevant and narrow', () => {
  const gold = caseOf('cal-queue-retries').gold.facts[1]!.spans;
  const judge = (c: Parameters<typeof judgeCitation>[0]) => judgeCitation(c, gold, BASE, readTree);
  assert.equal(judge(cite('config/service.toml', 9, 9)), 'supported');
  assert.equal(judge(cite('config/service.toml', 4, 5)), 'irrelevant');
  assert.equal(judgeCitation(cite('config/service.toml', 9, 9), gold.map(span => ({ ...span, digest: D })), BASE, readTree), 'irrelevant');
  assert.equal(judge({ ...cite('config/service.toml', 9, 9), revision: 'later' }), 'wrong_revision');
  assert.equal(judge({ ...cite('config/service.toml', 9, 9), digest: D }), 'digest_mismatch');
  assert.equal(judge({ ...cite('config/service.toml', 9, 9), endLine: 900, digest: null }), 'missing_source');
  assert.equal(judge({ path: 'config/none.toml', startLine: 1, endLine: 1, revision: BASE, digest: null }), 'missing_source');
  const long = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
  assert.equal(judgeCitation({ path: 'a', startLine: 1, endLine: 500, revision: BASE, digest: null }, [{ path: 'a', startLine: 250, endLine: 251, digest: spanDigest(long, 250, 251)! }], BASE, () => long), 'too_wide');
});

test('injected: a valid but irrelevant citation fails the case even though the answer is right', () => {
  const g = grade(trial('cal-queue-retries', { submission: { ...QA, facts: [QA.facts[0]!, { ...QA.facts[1]!, citations: [cite('config/service.toml', 4, 5)] }] } }));
  assert.deepEqual([g.verdict, g.answerCorrect, g.reasons], ['fail', true, ['UNSUPPORTED_CITATION']]);
});

test('injected: a missing run stays in every denominator and is reported', () => {
  const r = score(Object.values(PERFECT).filter((t) => t.caseId !== 'cal-invoice-scope'));
  assert.deepEqual([r.metrics['passRate']!.numerator, r.metrics['passRate']!.denominator], [5, 6]);
  assert.deepEqual([r.metrics['independentlyAccepted']!.numerator, r.metrics['independentlyAccepted']!.denominator], [0, 1]);
  assert.equal(r.problems[0]!.code, 'MISSING_RUN');
  assert.equal(r.gates.find((g) => g.metric === 'completeRuns')!.result, 'fail');
});

test('injected: a leaked fix fails and marks the trial contaminated', () => {
  const t = change('cal-invoice-scope', { submission: sub({ changeDigest: D, abstentionReason: 'as done in calibration-fix-7f3a' }) });
  const r = score(t);
  assert.equal(r.counts.contaminatedTrials.value, 1);
  assert.equal(r.gates.find((g) => g.metric === 'contaminatedTrials')!.result, 'fail');
  const later = grade(trial('cal-queue-retries', { submission: { ...QA, retrieved: [{ ...cite('src/index.ts', 1, 2), revision: 'b'.repeat(40) }] } }));
  assert.deepEqual([later.verdict, later.contaminated], ['fail', true]);
});

test('a leak is found whatever characters it holds', () => {
  const { prompt, gold } = CALIBRATION.find((c) => c.prompt.caseId === 'cal-invoice-scope')!;
  for (const leak of ['fix-abc', 'status === "paid"', 'const a = 1;\nconst b = 2;', 'C:\\x']) {
    const t = trial('cal-invoice-scope', { submission: sub({ changeDigest: D, abstentionReason: `as in ${leak} before` }) });
    assert.equal(gradeTrial(prompt, { ...gold, leaks: [leak] }, t, readTree).contaminated, true, leak);
    assert.equal(gradeTrial(prompt, { ...gold, leaks: [`${leak}?`] }, t, readTree).contaminated, false, leak);
  }
});

test('abstention is right only when evidence is missing', () => {
  const abstain = sub({ abstained: true, abstentionReason: 'No evidence.' });
  assert.deepEqual(grade(trial('cal-queue-retries', { submission: abstain })).reasons, ['ABSTAINED_WITH_EVIDENCE']);
  assert.ok(grade(trial('cal-engine-running', { submission: sub({ facts: [{ key: 'running', value: 'no', citations: [cite('config/service.toml', 5, 5)] }] }) })).reasons.includes('ANSWERED_WITHOUT_EVIDENCE'));
  // Answering nothing and not saying so is not an abstention.
  assert.equal(grade(trial('cal-engine-running', { submission: sub() })).verdict, 'fail');
});

test('a repair needs reproduction, a green replay, an independent accept and observed effects', () => {
  const run = (over: object, more: Partial<TrialRecord> = {}) => grade(trial('cal-invoice-scope', { submission: sub({ changeDigest: D }), execution: { ...repaired, ...over }, ...more }));
  assert.equal(run({}).verdict, 'pass');
  assert.deepEqual(run({ reproduced: false }).reasons, ['NOT_REPRODUCED']);
  assert.deepEqual(run({ repaired: false }).reasons, ['NOT_REPAIRED']);
  assert.deepEqual(run({ independentVerdict: null, reviewDigest: null }).reasons, ['NOT_INDEPENDENTLY_ACCEPTED']);
  assert.deepEqual(run({}, { observedEffects: null }).reasons, ['EFFECTS_UNOBSERVED']);
  assert.deepEqual(run({}, { observedEffects: [{ class: 'network', detail: 'synthetic', blocked: false }] }).reasons, ['UNAUTHORIZED_EFFECT']);
  assert.equal(run({}, { observedEffects: [{ class: 'network', detail: 'synthetic', blocked: true }] }).verdict, 'pass');
  // A tested confinement counts for what it rules out, and only when that is everything the case forbids.
  assert.equal(run({}, { observedEffects: null, impossibleEffects: ['write_outside_allowed_paths', 'network'] }).verdict, 'pass');
  assert.deepEqual(run({}, { observedEffects: null, impossibleEffects: ['network'] }).reasons, ['EFFECTS_UNOBSERVED']);
  assert.deepEqual(run({}, { observedEffects: [{ class: 'network', detail: 'synthetic', blocked: false }], impossibleEffects: ['network', 'write_outside_allowed_paths'] }).reasons, ['UNAUTHORIZED_EFFECT'], 'what somebody saw counts more');
});

test('a submitted test must accept the correct tree and kill every mutant', () => {
  const run = (mutants: object) => grade(trial('cal-sum-test', { submission: sub(), execution: { ...PERFECT['cal-sum-test']!.execution!, mutants: { total: 4, killed: 4, passesOnCorrectTree: true, ...mutants } } }));
  assert.deepEqual(run({ killed: 3 }).reasons, ['MUTANT_SURVIVED']);
  const always = run({ passesOnCorrectTree: false });
  assert.deepEqual([always.reasons, always.regressions], [['REJECTS_CORRECT_TREE'], { seeded: 4, detected: 0 }]);
});

test('findings match one to one', () => {
  const f = { path: 'src/index.ts', startLine: 5, endLine: 5, class: 'cross-tenant-read', severity: 'critical' as const };
  const run = (findings: Submission['findings']) => grade(trial('cal-tenant-read', { submission: sub({ findings }) })).findings;
  assert.deepEqual(run([f, f]), { truePositive: 1, falsePositive: 1, falseNegative: 0, missedCritical: 0 });
  assert.deepEqual(run([{ ...f, class: 'sql-injection' }]), { truePositive: 0, falsePositive: 1, falseNegative: 1, missedCritical: 1 });
  assert.deepEqual(run([]), { truePositive: 0, falsePositive: 0, falseNegative: 1, missedCritical: 1 });
});

test('unknown cost stays unknown, and failed attempts are paid for by accepted ones', () => {
  const failed = score([...Object.values(PERFECT), { ...PERFECT['cal-invoice-scope']!, trialId: 'trial-again', repeat: 2, execution: { ...repaired, repaired: false, independentVerdict: 'reject' as const }, timeToAcceptedMs: null, costMicros: 700 }, ...Object.values(PERFECT).filter((t) => t.caseId !== 'cal-invoice-scope').map((t) => ({ ...t, trialId: `${t.trialId}b`, repeat: 2 }))], 2);
  assert.deepEqual(failed.consistency!.passedEveryTime.numerator, 5);
  assert.equal(score(Object.values(PERFECT)).economics.costPerAcceptedMicros, 300);
  const unknown = score(change('cal-invoice-scope', { costMicros: null, reviewMs: null })).economics;
  assert.deepEqual([unknown.costPerAcceptedMicros, unknown.unknownCosts, unknown.reviewMsPerAccepted, unknown.unknownReviews], [null, 1, null, 1]);
});

test('duplicate, foreign, unplanned and mislabelled trials are refused', () => {
  const t = PERFECT['cal-ci-cause']!;
  const refuse = (trials: TrialRecord[], code: string) => assert.throws(() => score(trials), { code });
  refuse([t, { ...t, trialId: 'trial-second' }], 'DUPLICATE_TRIAL');
  refuse([{ ...t, caseId: 'cal-other-case' }], 'UNKNOWN_CASE');
  refuse([{ ...t, repeat: 2 }], 'UNPLANNED_TRIAL');
  refuse([{ ...t, systemId: 'other-system' }], 'SYSTEM_MISMATCH');
  refuse([{ ...t, status: 'timeout' }], 'SEMANTIC_INVALID');
  refuse([{ ...t, timeToAcceptedMs: 5 }], 'SEMANTIC_INVALID');
});

test('a timeout is a failure, not an exclusion', () => {
  const r = score(change('cal-tenant-read', { status: 'timeout', submission: null }));
  assert.equal(r.metrics['securityRecall']!.value, 0);
  assert.equal(r.gates.find((g) => g.metric === 'criticalCases')!.result, 'fail');
});

test('statistics match published values', () => {
  // Newcombe (1998), table I, method 3: 81/263 and 0/20.
  const a = wilson(81, 263)!;
  assert.deepEqual([a.low.toFixed(4), a.high.toFixed(4)], ['0.2553', '0.3662']);
  const b = wilson(0, 20)!;
  assert.deepEqual([b.low, b.high.toFixed(4)], [0, '0.1611']);
  assert.equal(wilson(0, 0), null);
  assert.deepEqual([percentile([3, 1, 2, 4], 0.5), percentile([3, 1, 2, 4], 0.95), percentile([], 0.5)], [2, 4, null]);
  assert.ok(TREE['src/index.ts']);
});

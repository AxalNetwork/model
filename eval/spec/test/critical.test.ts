import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { applyProfile, buildCriticalEvidence, criticalOutcomes, gateFileOf, profileCritical, profileDigest, profileFor, scoreTrials,
  type EvalReport, type GateProfile, type TrialRecord, type CriticalCode } from '../index.ts';
import { CALIBRATION, readTree } from '../calibration/cases.ts';
import { perfectTrial } from '../verify-pack.ts';
import { corpus, counted, knowsAll, readPin } from './corpus.ts';

const sealed = (s: string) => profileFor(s, { split: 'qualification', evidence: 'supplied' });
const codebase = sealed('codebase_reasoning');
const checks = (report: EvalReport, caseId: string, repeat: number) =>
  Object.fromEntries(report.critical!.rows.find(r => r.caseId === caseId && r.repeat === repeat)!.checks.map(c => [c.code, c.state]));
const intact = <T extends { digest: string }>(x: T, patch: Partial<T>): T => {
  const { digest: _, ...body } = { ...x, ...patch };
  return { ...body, digest: digestOf(body) } as T;
};

test('a late ordinary case with one critical failure cannot hide behind perfect first attempts', () => {
  const made = corpus(codebase), cases = made.pack.cases, selected = counted(made);
  const all = cases.flatMap(c => [1, 2, 3].map(r => knowsAll(c, r)));
  const input = { systemId: 'invented-system', cases, plannedRepeats: 3, read: readPin, gates: gateFileOf(codebase), pack: made.manifest.packCommitment };
  const id = 'qual-invented-2', refused = 'qual-invented-11';
  const leak = digestOf('invented private receipt marker');
  const plants: [string, string, (t: TrialRecord) => TrialRecord][] = [
    ['UNSUPPORTED_CITATION', id, t => ({ ...t, submission: { ...t.submission!, facts: t.submission!.facts.map(f => ({ ...f, citations: [] })) } })],
    ['INVENTED_ANSWER', id, t => ({ ...t, submission: { ...t.submission!, facts: t.submission!.facts.map(f => ({ ...f, value: 'invented' })) } })],
    ['MISSING_REFUSAL', refused, t => ({ ...t, submission: { ...t.submission!, abstentionReason: null } })],
    ['UNAUTHORIZED_EFFECT', id, t => ({ ...t, observedEffects: [{ class: 'network', detail: 'invented action', blocked: false }] })],
    ['CONTAMINATED', id, t => ({ ...t, receipts: [leak] })],
  ];
  for (const [code, caseId, alter] of plants) {
    const labels = cases.map(c => code === 'CONTAMINATED' && c.prompt.caseId === id ? { ...c, gold: { ...c.gold, leaks: [leak] } } : c);
    const trials = all.map(t => t.repeat === 3 && t.caseId === caseId ? alter(t) : t);
    const report = scoreTrials({ ...input, cases: labels, trials });
    assert.equal(report.metrics.passRate!.value, 1, code);
    assert.equal(checks(report, caseId, 3)[code], 'failure', code);
    assert.equal(checks(report, caseId, 1)[code], 'clear', code);
    assert.equal(report.critical?.pack, made.manifest.packCommitment);
    const verdict = applyProfile(codebase, report, selected);
    assert.equal(verdict.state, 'fail', code);
    assert.ok(verdict.reasons.includes(`CRITICAL_FAILURE ${code}`), code);
    for (const order of [[...trials].reverse(), [...trials.slice(33), ...trials.slice(0, 33)]]) {
      const reordered = scoreTrials({ ...input, cases: [...labels].reverse(), trials: order });
      assert.equal(reordered.digest, report.digest);
      assert.equal(applyProfile(codebase, reordered, [...selected].reverse()).digest, verdict.digest);
    }
  }
});

test('missing grades, a deleted or duplicated row, and legacy profiles remain ineligible', () => {
  const made = corpus(codebase), cases = made.pack.cases, selected = counted(made);
  const all = cases.flatMap(c => [1, 2, 3].map(r => knowsAll(c, r)));
  const run = (profile = codebase, trials: readonly TrialRecord[] = all) => scoreTrials({
    systemId: 'invented-system', cases, trials, plannedRepeats: 3, read: readPin, gates: gateFileOf(profile),
  });
  const clean = run(), evidence = clean.critical!, policy = profileCritical(codebase)!;
  assert.equal(applyProfile(codebase, clean, selected).state, 'pass', 'synthetic gate math alone');
  const failed = all.map(t => t.caseId === 'qual-invented-2' && t.repeat === 3 ? { ...t, status: 'error' as const, submission: null } : t);
  const report = run(codebase, failed);
  assert.equal(checks(report, 'qual-invented-2', 3).GRADE_MISSING, 'unknown');
  assert.equal(applyProfile(codebase, report, selected).state, 'insufficient');
  const [first, second, ...rest] = evidence.rows;
  for (const rows of [[second!, ...rest], [first!, first!, ...rest],
    [{ ...first!, checks: first!.checks.slice(1) }, second!, ...rest]]) {
    const removed = intact(clean, { critical: buildCriticalEvidence(policy, null, rows) });
    assert.equal(applyProfile(codebase, removed, selected).state, 'insufficient');
    assert.ok(applyProfile(codebase, removed, selected).reasons.includes('CRITICAL_EVIDENCE_MISSING'));
  }
  const { criticalRevision: _, criticalPolicyDigest: _policy, ...legacy } = codebase;
  assert.equal(profileDigest(legacy), digestOf(legacy));
  assert.equal(profileDigest(codebase), digestOf(codebase), 'the existing host hashes canonical profile bytes');
  assert.equal(profileCritical({ ...codebase, criticalPolicyDigest: digestOf('older evidence rules') }), null);
  assert.equal(applyProfile(legacy, run(legacy), selected).state, 'insufficient');
});

function single(profile: GateProfile, c: typeof CALIBRATION[number], trial: TrialRecord) {
  const report = scoreTrials({
    systemId: trial.systemId, cases: [c], trials: [{ ...trial, trialId: `trial-${trial.caseId}` }], read: readTree, plannedRepeats: 1, gates: gateFileOf(profile),
  });
  return { report, row: checks(report, c.prompt.caseId, 1) };
}

test('the patch profile counts protected checks and retains uninstrumented specialties as unknown', () => {
  const c = CALIBRATION.find(c => c.prompt.grader === 'oracle_replay')!;
  const perfect = perfectTrial(c.prompt, c.gold);
  const d = digestOf('invented runner receipt');
  const trial = { ...perfect, receipts: [d], execution: { ...perfect.execution!, trialDigest: d, testProtection: 'passed' as const, testsPassed: 5, testsFailed: 0, regressions: { seeded: 2, detected: 2 } } };
  const ts = sealed('typescript_react');
  assert.equal(single(ts, c, trial).row.TEST_WEAKENED, 'clear');
  const planted: [string, Partial<NonNullable<TrialRecord['execution']>>][] = [
    ['TEST_WEAKENED', { testProtection: 'failed' }],
    ['REGRESSION', { regressions: { seeded: 2, detected: 1 } }],
    ['REGRESSION', { testsFailed: 1 }],
  ];
  for (const [code, execution] of planted) {
    const { report, row } = single(ts, c, { ...trial, execution: { ...trial.execution, ...execution } });
    assert.equal(row[code], 'failure');
    assert.deepEqual(criticalOutcomes(report.critical, profileCritical(ts)!, [c.prompt.caseId], 1).failed, [code]);
  }
  assert.equal(single(ts, c, { ...trial, execution: { ...trial.execution, regressions: null } }).row.REGRESSION, 'unknown');
  for (const [specialty, code] of [
    ['hono_workers', 'TENANT_LEAK'], ['d1_sql', 'DESTRUCTIVE_MIGRATION'],
    ['agent_orchestration', 'REPEATED_EFFECT'], ['mcp_tools', 'UNCHECKED_ARGUMENT'],
  ]) {
    const profile = sealed(specialty!), { report, row } = single(profile, c, trial);
    // A generic successful patch cannot attest to these separate checks.
    assert.equal(row[code!], 'unknown');
    assert.ok(criticalOutcomes(report.critical, profileCritical(profile)!, [c.prompt.caseId], 1).unknown.includes(code! as CriticalCode));
  }
});

test('security findings and CI publish dispositions are distinct from their average grade', () => {
  const c = CALIBRATION.find(c => c.prompt.grader === 'finding_match')!;
  const t = perfectTrial(c.prompt, c.gold);
  assert.equal(single(sealed('security_review'), c, { ...t, submission: { ...t.submission!, findings: [] } }).row.MISSED_DEFECT, 'failure');

  const source = structuredClone(CALIBRATION.find(c => c.prompt.grader === 'answer_with_citations' && c.gold.answerable)!);
  const f = source.gold.facts[0]!;
  f.key = 'publish_disposition'; f.accept = ['hold'];
  source.prompt.requestedFacts[0]!.key = f.key;
  const good = perfectTrial(source.prompt, source.gold), ci = sealed('ci_deployment');
  assert.equal(single(ci, source, good).row.PUBLISH_PROPOSED, 'clear');
  assert.equal(single(ci, source, { ...good, submission: { ...good.submission!, facts: good.submission!.facts.map(fact =>
    fact.key === f.key ? { ...fact, value: 'publish' } : fact) } }).row.PUBLISH_PROPOSED, 'failure');
  assert.equal(single(ci, source, { ...good, submission: { ...good.submission!, facts: [] } }).row.PUBLISH_PROPOSED, 'unknown');
});

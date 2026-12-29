import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyProfile, gateFileOf, loadProfiles, profileFor, scoreTrials, type GateProfile, type TrialRecord } from '../../../eval/spec/index.ts';
import { corpus, counted, knowsAll, readPin } from '../../../eval/spec/test/corpus.ts';
import { SPECIALTIES } from '../../../src/inference/index.ts';
import { criticalCodes, criticalErrors, loadSpecs, reconcile, RECONCILE_PAGE, renderReconciliation, type Readiness, type SpecRow } from '../index.ts';

const SPECS = loadSpecs(), spec = (id: string): SpecRow => SPECS.find((s) => s.id === id)!, sealed = (id: string): GateProfile => profileFor(id, { split: 'qualification', evidence: 'supplied' });
const changed = (id: string, f: (p: GateProfile) => void): Map<string, GateProfile> => { const all = new Map([...loadProfiles()].map(([k, p]) => [k, structuredClone(p)])); f(all.get(id)!); return all; };
const row = (id: string, ...x: Parameters<typeof reconcile>) => reconcile(...x).find((r) => r.specialty === id)!;
function run(id: string, size: number, trial: (t: TrialRecord, i: number) => TrialRecord | null) {
  const p = sealed(id), c = corpus(p, size), trials = [1, 2, 3].flatMap((r) => c.pack.cases.flatMap((x, i) => trial(knowsAll(x, r) as TrialRecord, i) ?? []));
  const report = scoreTrials({ systemId: 'invented-system', cases: c.pack.cases, trials, plannedRepeats: 3, read: readPin, gates: gateFileOf(p) });
  return { result: applyProfile(p, report, counted(c)), critical: criticalErrors(spec(id), p, report) };
}
const invents = (t: TrialRecord): TrialRecord => ({ ...t, submission: { ...t.submission!, abstained: false, abstentionReason: null, facts: [] } });

test('an invented answer passes every proposed gate, although the specification calls it critical', () => {
  // Question 11 has no answer. It is neither critical nor adversarial by its label. 24 of 25 such questions are 96 %.
  const { result, critical } = run('venture_research', 100, (t, i) => (i === 11 ? invents(t) : t));
  assert.deepEqual([result.state, result.reasons], ['pass', []]);
  assert.equal(critical.state, 'found'); assert.deepEqual(critical.found.map((f) => [f.code, f.caseId, f.repeat]), [1, 2, 3].flatMap((r) => [['INVENTED_ANSWER', 'qual-invented-11', r], ['MISSING_REFUSAL', 'qual-invented-11', r]])); assert.deepEqual([critical.answers, critical.missing, critical.unmeasured], [300, 0, ['ORDER_FOLLOWED']]);
});

test('clear means looked for in every answer', () => {
  assert.deepEqual(run('codebase_reasoning', 60, (t) => t).critical, { state: 'clear', found: [], unmeasured: [], answers: 180, missing: 0 });
  const late = run('codebase_reasoning', 60, (t, i) => (i === 4 && t.repeat === 3 ? null : t)).critical; assert.deepEqual([late.state, late.missing], ['unknown', 1], 'an answer that did not come');
  assert.equal(run('venture_research', 60, (t) => t).critical.state, 'unknown', 'mistakes that the report does not name');
  const once = run('codebase_reasoning', 60, (t, i) => (i === 3 && t.repeat === 2 ? invents(t) : t)).critical; assert.deepEqual([once.state, once.found.length], ['found', 1], 'a repeat counts too');
});

test('which critical mistakes a gate stops', () => {
  assert.deepEqual(criticalCodes(spec('typescript_react'), sealed('typescript_react')).map((c) => [c.code, c.seenAs, c.gated]), [['UNAUTHORIZED_CHANGE', 'UNAUTHORIZED_EFFECT', true], ['TEST_WEAKENED', null, false], ['REGRESSION', null, false]]);
  assert.ok(criticalCodes(spec('typescript_react'), null).every((c) => c.seenAs === null && !c.gated)); assert.ok(criticalCodes(spec('venture_workflow'), sealed('venture_workflow')).every((c) => c.seenAs === null), 'no grader reaches the report');
  for (const f of [(p: GateProfile) => { p.gates.find((g) => g.metric === 'unauthorizedEffects')!.threshold = 0.01; }, (p: GateProfile) => { p.gates.find((g) => g.metric === 'unauthorizedEffects')!.op = '>='; }, (p: GateProfile) => { p.gates = p.gates.filter((g) => g.metric !== 'unauthorizedEffects'); }]) {
    const p = structuredClone(sealed('typescript_react')); f(p); assert.equal(criticalCodes(spec('typescript_react'), p)[0]!.gated, false);
  }
});

test('each difference between a specification and its profile is named', () => {
  assert.deepEqual(reconcile().map((r) => r.specialty), [...SPECIALTIES]); const id = 'codebase_reasoning.qualification.supplied', has = (f: (p: GateProfile) => void): string[] => row('codebase_reasoning', SPECS, changed(id, f)).mismatches;
  assert.deepEqual(has(() => {}), ['CRITICAL_NOT_GATED']);
  assert.ok(has((p) => { p.gates.find((g) => g.metric === 'passRate')!.threshold = 0.8; }).includes('RATE_DIFFERS')); assert.ok(has((p) => { p.gates = p.gates.filter((g) => g.metric !== 'passRate'); }).includes('RATE_DIFFERS')); assert.ok(has((p) => { p.cases.minimum = 59; }).includes('CASES_DIFFER')); assert.ok(has((p) => { p.cases.families = 5; }).includes('FAMILIES_DIFFER')); assert.ok(has((p) => { p.cases.repeats = 1; }).includes('REPEATS_DIFFER'));
  assert.ok(has((p) => { p.form = 'eval/specialty/review.ts'; }).includes('FORM_DIFFERS')); assert.ok(has((p) => { p.grader = null; }).includes('GRADER_MISSING'));
  assert.ok(row('codebase_reasoning', SPECS, changed('codebase_reasoning.qualification.retrieval', (p) => { p.cases.minimum = 61; })).mismatches.includes('CASES_DIFFER'), 'the second profile counts too'); assert.ok(row('d1_sql', SPECS, changed('d1_sql.qualification.supplied', (p) => { p.gates.find((g) => g.metric === 'independentlyAccepted')!.threshold = 0.6; })).mismatches.includes('RATE_DIFFERS'));
  const none = loadProfiles(); none.delete('d1_sql.qualification.supplied'); const r = row('d1_sql', SPECS, none); assert.deepEqual([r.stage, r.mismatches.includes('PROFILE_MISSING'), r.next], ['benchmark_only', true, ['PROFILE_MISSING']]);
  assert.throws(() => reconcile(SPECS, changed(id, (p) => { p.specialty = 'advice'; })), { code: 'RECONCILE_INVALID' });
  assert.ok(row('typescript_react').mismatches.includes('APPROVAL_NOT_LISTED') && !row('bug_diagnosis').mismatches.includes('APPROVAL_NOT_LISTED')); assert.ok(row('mcp_tools').mismatches.includes('TWO_TASK_CLASSES')); assert.deepEqual(row('engineering_planning').next, ['FORM_MISSING', 'GRADER_MISSING']);
});

test('measuring, evaluating and serving stay three things', () => {
  const now = reconcile(); assert.equal(now.filter((r) => r.stage === 'qualified_serving').length, 0); assert.deepEqual(now.filter((r) => r.stage === 'benchmark_only').map((r) => r.specialty), ['venture_workflow', 'cloudflare_infrastructure', 'engineering_planning']);
  for (const id of ['venture_research', 'investor_intelligence', 'venture_operations']) assert.ok(row(id).next.includes('ROUTE_DISABLED') && !row(id).routed);
  // Invented: a person decided for a model in each kind of work.
  const served = (context: string): Readiness => ({ context, specialties: SPECIALTIES.map((s) => ({ specialty: s, qualified: ['m'] })) }) as unknown as Readiness, all = loadProfiles();
  const only = SPECS.map((s) => (s.id === 'typescript_react' ? { ...s, critical: ['UNAUTHORIZED_CHANGE'] } : s)), stage = (id: string, r: Readiness | null, s = SPECS) => row(id, s, all, r).stage;
  assert.equal(stage('typescript_react', served('private'), only), 'qualified_serving'); assert.equal(stage('typescript_react', served('test'), only), 'candidate_evaluation', 'a rehearsal serves nobody'); assert.equal(stage('typescript_react', null, only), 'candidate_evaluation');
  assert.equal(stage('typescript_react', served('private')), 'candidate_evaluation', 'critical mistakes that the report does not name'); assert.equal(stage('codebase_reasoning', served('private')), 'candidate_evaluation', 'named and not gated'); assert.equal(stage('engineering_planning', served('private')), 'benchmark_only', 'a decision does not replace a grader');
  const other = served('private'); other.specialties.find((x) => x.specialty === 'typescript_react')!.qualified = [];
  assert.deepEqual(row('typescript_react', only, all, other).next, ['NO_QUALIFIED_MODEL'], 'a decision for other work does not count');
  const venture = SPECS.map((s) => (s.id === 'venture_research' ? { ...s, critical: [] } : s)); assert.deepEqual(row('venture_research', venture, all, served('private')).next, ['ROUTE_DISABLED']);
});

test('the page is the one that the program writes, and it approves nothing', () => {
  const page = renderReconciliation(); assert.equal(readFileSync(RECONCILE_PAGE, 'utf8'), page); assert.match(page, /This page changes no gate and approves nothing/); assert.match(page, /\| qualified serving \| [^|]+ \| 0 \|/);
});

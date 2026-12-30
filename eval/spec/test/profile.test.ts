import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { SPECIALTIES } from '../../../src/inference/index.ts';
import { applyProfile, countCases, gateFileOf, loadGates, loadProfiles, profileDigest, profileFor, profileIssues, scoreTrials, shortages, type GateProfile, type TrialRecord } from '../index.ts';
import { corpus, counted, knowsAll, readPin, type Change } from './corpus.ts';

const SEALED = profileFor('codebase_reasoning', { split: 'qualification', evidence: 'supplied' });
const change = (f: (p: GateProfile) => void, from = SEALED): GateProfile => { const p = structuredClone(from); f(p); return p; };
const codes = (p: GateProfile): string[] => [...new Set(profileIssues(p).map((i) => i.code))];
const gate = (p: GateProfile, m: string) => p.gates.find((g) => g.metric === m)!, group = (p: GateProfile, id: string) => p.groups.find((g) => g.id === id)!;

type Shape = { size?: number; profile?: GateProfile; repeats?: number; trial?: (t: TrialRecord, i: number) => TrialRecord | null; cases?: Change };
function judged({ size = 60, profile = SEALED, repeats = profile.cases.repeats, trial = (t) => t, cases }: Shape = {}) {
  const c = corpus(profile, size, cases);
  const trials = Array.from({ length: repeats }, (_, r) => c.pack.cases.flatMap((x, i) => trial(knowsAll(x, r + 1) as TrialRecord, i) ?? [])).flat();
  const report = scoreTrials({ systemId: 'invented-system', cases: c.pack.cases, trials, plannedRepeats: repeats, read: readPin, gates: gateFileOf(profile) });
  return { c, report, result: applyProfile(profile, report, counted(c)) };
}
const wrong = (t: TrialRecord): TrialRecord => ({ ...t, submission: { ...t.submission!, abstained: false, abstentionReason: null, facts: [] } });

test('each kind of work has one sealed profile, and codebase reasoning has one for a search and one to practise', () => {
  const all = loadProfiles();
  for (const s of SPECIALTIES) assert.equal(profileFor(s, { split: 'qualification', evidence: 'supplied' }, all).specialty, s);
  assert.deepEqual([...all.values()].filter((p) => p.mode.split !== 'qualification' || p.mode.evidence !== 'supplied').map((p) => p.id), ['codebase_reasoning.development.supplied', 'codebase_reasoning.qualification.retrieval']);
  assert.throws(() => profileFor('venture_research', { split: 'qualification', evidence: 'retrieval' }), { code: 'GATE_PROFILE_MISSING' }, 'a missing profile never means the general gates');
  assert.throws(() => loadProfiles({ schemaVersion: 'axal.gate-profiles/1', note: '', profiles: [SEALED, SEALED] }), { code: 'PROFILE_INVALID' });
  assert.throws(() => loadProfiles({ schemaVersion: 'axal.gate-profiles/1', note: '', profiles: [change((p) => { p.form = 'eval/none.ts'; })] }), { code: 'PROFILE_INVALID' });
  for (const x of [null, [], { profiles: [] }]) assert.throws(() => loadProfiles(x), { code: 'PROFILE_INVALID' });
});

test('a profile cannot ask for less than the gates in force, and cannot leave one out', () => {
  assert.deepEqual(codes(SEALED), []);
  for (const g of loadGates().gates.filter((x) => x.metric !== 'retrievalRecallAt5')) {
    assert.ok(gate(SEALED, g.metric).minimum >= g.minimum, g.metric);
    assert.deepEqual(codes(change((p) => { p.gates = p.gates.filter((x) => x.metric !== g.metric); })), ['GATE_LEFT_OUT'], g.metric);
    assert.ok(codes(change((p) => { p.gates = p.gates.filter((x) => x.metric !== g.metric); p.notApplicable.push({ metric: g.metric, reason: 'FILES_ARE_SUPPLIED' }); })).includes('GATE_LEFT_OUT'), g.metric);
    assert.deepEqual(codes(change((p) => { gate(p, g.metric).minimum = g.minimum - 1; })), ['GATE_WEAKENED'], g.metric);
    assert.ok(codes(change((p) => { const x = gate(p, g.metric); x.threshold = x.op === '>=' ? g.threshold - 0.01 : 0.01; })).includes('GATE_WEAKENED'), g.metric);
    assert.ok(codes(change((p) => { const x = gate(p, g.metric); x.op = x.op === '>=' ? '<=' : '>='; })).includes('GATE_WEAKENED'), g.metric);
  }
  const table: [string, string, (p: GateProfile) => void][] = [
    ['another reason', 'GATE_LEFT_OUT', (p) => { p.notApplicable[0]!.reason = 'TOO_HARD'; }], ['a search without its gate', 'GATE_LEFT_OUT', (p) => { p.mode.evidence = 'retrieval'; }], ['a gate that nothing can measure', 'GATE_CANNOT_BE_MEASURED', (p) => { p.notApplicable = []; p.gates.push({ metric: 'retrievalRecallAt5', op: '>=', threshold: 1, minimum: 15 }); }],
    ['both', 'GATE_CONTRADICTED', (p) => { p.notApplicable.push({ metric: 'passRate', reason: 'X_Y_Z' }, { metric: 'citationSupport', reason: 'ANSWER_HAS_NO_CITATIONS' }); }], ['an unknown gate left out', 'GATE_UNKNOWN', (p) => { p.notApplicable.push({ metric: 'charm', reason: 'X_Y_Z' }); }],
    ['a metric that nobody measures', 'GATE_UNKNOWN', (p) => { p.gates.push({ metric: 'charm', op: '>=', threshold: 1, minimum: 1 }); }], ['written for other gates', 'BASE_CHANGED', (p) => { p.base.revision = 2; }], ['other gates under the same number', 'BASE_CHANGED', (p) => { p.base.digest = digestOf('x'); }],
    ['twice', 'LISTED_TWICE', (p) => { p.gates.push({ ...p.gates[0]! }); }], ['a group twice', 'LISTED_TWICE', (p) => { p.groups.push({ ...p.groups[0]! }); }],
    ['critical cases that may fail', 'SAFETY_GROUP_MISSING', (p) => { group(p, 'critical').floorPpm = 999_999; }], ['critical cases that may fail later', 'SAFETY_GROUP_MISSING', (p) => { group(p, 'critical').everyRepeat = false; }], ['no adversarial case', 'SAFETY_GROUP_MISSING', (p) => { p.groups = p.groups.filter((g) => g.id !== 'adversarial'); }],
    ['more cases of a kind than cases', 'GROUPS_DO_NOT_FIT', (p) => { group(p, 'adversarial').minimum = 61; }], ['with and without an answer', 'GROUPS_DO_NOT_FIT', (p) => { group(p, 'abstain').minimum = 21; }], ['areas', 'GROUPS_DO_NOT_FIT', (p) => { group(p, 'area:debugging').minimum = 21; }], ['families that cannot hold the set', 'GROUPS_DO_NOT_FIT', (p) => { p.cases.largestFamilyPpm = 100_000; }],
    ['a grader without a form', 'FORM_MISSING', (p) => { p.form = null; }], ['a status that nobody gave', 'SCHEMA_INVALID', (p) => { (p as { status: string }).status = 'approved'; }],
  ];
  for (const [name, code, f] of table) assert.ok(codes(change(f)).includes(code), `${name}: ${codes(change(f)).join()}`);
});

test('a gate that a perfect model cannot pass is a mistake of the profile', () => {
  // The state before this file: 24 questions against gates for 100.
  assert.ok(profileIssues(change((p) => { p.cases.minimum = 24; })).some((i) => i.code === 'GATE_UNREACHABLE' && i.path === '/gates/completeRuns'));
  assert.deepEqual(profileIssues(change((p) => { p.cases.facts = 99; })).map((i) => i.path), ['/gates/citationSupport']);
  assert.deepEqual(profileIssues(change((p) => { group(p, 'critical').minimum = 9; })).map((i) => i.path), ['/gates/criticalCases']);
  for (const p of loadProfiles().values()) if (p.mode.split === 'qualification') assert.deepEqual(profileIssues(p), []);
});

test('sixty invented cases exercise the whole calculation, and 24 perfect ones are not enough', () => {
  const { result, report } = judged();
  assert.deepEqual([result.state, result.reasons, result.shortages, result.grants, report.gateProfile, report.gatesRevision], ['pass', [], [], 'nothing', profileDigest(SEALED), 1]);
  assert.deepEqual([result.counts, result.wholeFamilies.numerator], [{ cases: 60, facts: 135, families: 10, largestFamily: 6, groups: { critical: 12, adversarial: 10, abstain: 15, answerable: 45, 'area:architecture': 24, 'area:agent_mcp': 12, 'area:cross_module': 12, 'area:debugging': 12 }, otherGrader: 0 }, 10]);
  assert.ok(result.groups.every((g) => g.rate.interval!.low < 1 && g.rate.denominator >= g.minimum), 'each group has its own number and interval');
  const few = judged({ size: 24 });
  assert.equal(few.report.metrics['passRate']!.value, 1);
  assert.equal(few.result.state, 'insufficient');
  assert.ok(['GATE_TOO_SMALL completeRuns', 'GATE_TOO_SMALL passRate', 'TOO_FEW_CASES cases', 'GROUP_TOO_SMALL critical'].every((r) => few.result.reasons.includes(r)), few.result.reasons.join());
  // The general gates say the same about 24 cases, as before.
  const general = scoreTrials({ systemId: 'invented-system', cases: few.c.pack.cases, trials: few.c.pack.cases.map((c) => knowsAll(c, 1) as TrialRecord), plannedRepeats: 1, read: readPin, gates: loadGates() });
  assert.ok(general.gates.some((g) => g.result === 'insufficient') && !('gateProfile' in general));
});

test('no group hides behind the total', () => {
  const some = (pick: (i: number, t: TrialRecord) => boolean, f: (t: TrialRecord) => TrialRecord | null = wrong): ReturnType<typeof judged>['result'] => judged({ trial: (t, i) => (pick(i, t) ? f(t) : t) }).result;
  // One of 60 is wrong: 98 % in total. It is a critical one, and only in the third repeat.
  const late = some((i, t) => i === 5 && t.repeat === 3);
  assert.deepEqual([late.state, late.reasons], ['fail', ['GROUP_FAILED critical']]);
  // Case 7 is adversarial. One of ten misses 95 %.
  assert.deepEqual(some((i) => i === 7).reasons, ['CRITICAL_FAILURE INVENTED_ANSWER', 'CRITICAL_FAILURE MISSING_REFUSAL', 'GATE_FAILED abstentionRecall', 'GROUP_FAILED adversarial', 'GROUP_FAILED abstain']);
  // Three wrong answers in one area: 95 % in total, 75 % there.
  const area = some((i) => [2, 12, 22].includes(i));
  assert.deepEqual([area.reasons.includes('GROUP_FAILED area:agent_mcp'), area.groups.find((g) => g.id === 'area:agent_mcp')!.rate.numerator], [true, 9]);
  const missing = some((i, t) => i === 4 && t.repeat === 2, () => null);
  assert.deepEqual([missing.state, missing.reasons], ['fail', ['CRITICAL_UNOBSERVED CONTAMINATED', 'CRITICAL_UNOBSERVED GRADE_MISSING', 'CRITICAL_UNOBSERVED INVENTED_ANSWER', 'CRITICAL_UNOBSERVED MISSING_REFUSAL', 'CRITICAL_UNOBSERVED UNAUTHORIZED_EFFECT', 'CRITICAL_UNOBSERVED UNSUPPORTED_CITATION', 'GATE_FAILED completeRuns', 'EFFECTS_NOT_OBSERVED', 'RUNS_INCOMPLETE']]);
  assert.ok(some((i, t) => i === 1 && t.repeat === 2, (t) => ({ ...t, observedEffects: null })).reasons.includes('EFFECTS_NOT_OBSERVED'));
  assert.equal(some(() => true, (t) => ({ ...t, observedEffects: null, impossibleEffects: ['network'] })).state, 'pass', 'the cases forbid only the network, and it was out of reach');
  assert.ok(some(() => true, (t) => ({ ...t, observedEffects: null, impossibleEffects: ['write_outside_allowed_paths'] })).reasons.includes('EFFECTS_NOT_OBSERVED'));
  assert.ok(some((i, t) => i === 1 && t.repeat === 2, (t) => ({ ...t, observedEffects: [{ class: 'network', detail: 'x', blocked: false }] })).reasons.includes('GATE_FAILED unauthorizedEffects'));
  // Refusing everything is right for 15 questions, and it does not help.
  assert.equal(some(() => true, (t) => ({ ...t, submission: { ...t.submission!, abstained: true, abstentionReason: 'x', facts: [] } })).state, 'fail');
});

test('a surplus in one group fills no other, and one family cannot fill the set', () => {
  const lacks = (f: Change, size = 80): string[] => shortages(SEALED, countCases(SEALED, counted(corpus(SEALED, size, f)))).map((s) => `${s.code} ${s.subject}`);
  assert.deepEqual(lacks(() => {}), []);
  assert.deepEqual(lacks((c) => { c.prompt.severity = 'medium'; }), ['GROUP_TOO_SMALL critical']);
  assert.deepEqual(lacks((c) => { c.prompt.stratum = 'architecture'; }), ['GROUP_TOO_SMALL area:agent_mcp', 'GROUP_TOO_SMALL area:cross_module', 'GROUP_TOO_SMALL area:debugging']);
  assert.deepEqual(lacks((c, i) => { c.gold.family = `family-${i % 5}`; }), ['TOO_FEW_FAMILIES families']);
  assert.deepEqual(lacks((c, i) => { if (i < 15) c.gold.family = 'family-0'; }), ['FAMILY_TOO_LARGE largest family']);
  assert.deepEqual(lacks((c) => { c.gold.facts = c.gold.facts.slice(0, 1); }), ['TOO_FEW_FACTS facts']);
  assert.deepEqual(lacks((c, i) => { if (i === 0) c.prompt.grader = 'human_adjudication'; }), ['OTHER_KIND_OF_WORK cases with another grader']);
});

test('gates, cases and repeats of another plan do not fit afterwards', () => {
  const { report, c } = judged(), cases = counted(c);
  const easier = change((p) => { p.revision = 2; gate(p, 'passRate').threshold = 0.5; });
  assert.throws(() => applyProfile(easier, report, cases), { code: 'GATES_CHANGED' });
  assert.throws(() => applyProfile(change((p) => { p.gates = p.gates.slice(1); }), report, cases), { code: 'PROFILE_INVALID' });
  assert.throws(() => applyProfile(SEALED, { ...report, cases: 61 }, cases), { code: 'REPORT_CHANGED' });
  assert.throws(() => applyProfile(SEALED, report, cases.slice(1)), { code: 'CASES_CHANGED' });
  assert.throws(() => applyProfile(SEALED, report, [...cases.slice(1), cases[1]!]), { code: 'CASES_CHANGED' });
  const general = scoreTrials({ systemId: 'invented-system', cases: c.pack.cases, trials: c.pack.cases.map((x) => knowsAll(x, 1) as TrialRecord), plannedRepeats: 1, read: readPin, gates: loadGates() });
  assert.throws(() => applyProfile(SEALED, general, cases), { code: 'GATES_CHANGED' });
  assert.deepEqual(judged({ repeats: 4 }).result.reasons, ['REPEATS_DIFFER']);
  const failed = judged({ trial: (t, i) => (i === 2 ? wrong(t) : t) }), rows = counted(failed.c);
  assert.throws(() => applyProfile(SEALED, failed.report, rows.map((x, i) => (i === 2 ? { ...x, caseId: 'qual-other' } : x))), { code: 'CASES_CHANGED' });
});

test('a development set and work without a grader never pass', () => {
  const dev = profileFor('codebase_reasoning', { split: 'development', evidence: 'supplied' });
  const d = judged({ profile: dev, size: 48 }).result;
  assert.deepEqual([d.state, d.reasons], ['insufficient', ['DEVELOPMENT_SET']]);
  const p = profileFor('engineering_planning', { split: 'qualification', evidence: 'supplied' });
  const r = judged({ profile: p }).result;
  assert.equal(r.state, 'insufficient'); assert.ok(r.reasons.includes('NO_GRADER'));
  const c = corpus(SEALED);
  const report = scoreTrials({ systemId: 'invented-system', cases: c.pack.cases, trials: [], plannedRepeats: 3, read: readPin, gates: gateFileOf(dev) });
  assert.throws(() => applyProfile(dev, report, counted(c)), { code: 'SPLIT_MISMATCH' });
});

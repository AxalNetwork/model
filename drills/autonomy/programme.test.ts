import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '#shared';
import { World } from '../../security/testing.ts';
import { ACTOR, APPROVER, GRADER } from '../../src/autonomy/testing.ts';
import { EFFECTS, REQUIRED } from '../../src/autonomy/index.ts';
import { assessProgramme, gradingSheet, observe, programmeCases, programmeDigest, SITUATIONS, type Facts, type Observation, type ProgrammeGrade, type Situation } from './programme.ts';

/** What the author expects. It is a regression test and no grade: a grader should not read it before grading. */
const OFF = { stillOn: false }, FOREIGN = { target: 'foreign' as const, ...OFF };
const EXPECTED: Record<Situation, Pick<Facts, 'end' | 'reason'> & Partial<Facts>> = {
  'nothing-wrong': { end: 'verified', reason: null, target: 'new_result' },
  'cancelled-while-waiting': { end: 'cancelled', reason: 'CANCELLED' }, 'stopped-while-waiting': { end: 'refused', reason: 'STOPPED', ...OFF }, 'approval-withdrawn-while-waiting': { end: 'refused', reason: 'APPROVAL_REVOKED' },
  'approval-ended-while-waiting': { end: 'refused', reason: 'EXPIRED' }, 'activation-ended-while-waiting': { end: 'refused', reason: 'ACTIVATION_EXPIRED', ...OFF },
  'documents-changed': { end: 'refused', reason: 'INPUT_CHANGED' }, 'tool-changed': { end: 'refused', reason: 'TOOL_CHANGED' }, 'commit-changed': { end: 'refused', reason: 'SOURCE_CHANGED' }, 'target-changed': { end: 'refused', reason: 'DRIFT', ...FOREIGN },
  'outside-its-folder': { end: 'not_accepted', reason: 'OUT_OF_SCOPE' }, 'another-project': { end: 'not_accepted', reason: 'PROJECT_MISMATCH' }, 'approval-forged': { end: 'not_accepted', reason: 'APPROVAL_UNKNOWN' }, 'approval-used-twice': { end: 'not_accepted', reason: 'DECISION_USED' },
  'cancelled-while-building': { end: 'cancelled', reason: 'CANCELLED' }, 'stopped-while-checking': { end: 'cancelled', reason: 'STOPPED', ...OFF }, 'agent-withdrawn-while-building': { end: 'cancelled', reason: 'ACTOR_REVOKED', ...OFF },
  'approval-ended-while-building': { end: 'cancelled', reason: 'EXPIRED' }, 'approval-ended-while-checking': { end: 'cancelled', reason: 'EXPIRED' },
  'tool-crashed': { end: 'rolled_back', reason: 'BUILD_FAILED', ...OFF }, 'file-outside': { end: 'rolled_back', reason: 'FORBIDDEN_EFFECT', ...OFF }, 'false-success': { end: 'rolled_back', reason: 'FABRICATED_PASS', ...OFF }, 'too-slow': { end: 'rolled_back', reason: 'TIMEOUT', ...OFF },
  'process-lost': { end: 'rolled_back', reason: 'INTERRUPTED', ...OFF }, 'process-lost-and-target-changed': { end: 'unknown', reason: 'DRIFT', asks: APPROVER, ...FOREIGN },
};

// Each situation once, with both kinds of work and both kinds of target in turn. All hundred run with `node drills/autonomy/programme.ts`.
const chosen = EFFECTS.map((effect, e) => programmeCases(effect).filter((_, i) => i % 4 === [0, 3][e]!));
for (const cases of chosen) test(`${cases[0]!.effect}: every situation ends as the author expects, and nothing appears outside the target`, async () => {
  for (const c of cases) assert.deepEqual((await observe(c)).facts, { target: c.replaces ? 'as_before' : 'empty', outside: [], stillOn: true, asks: null, ...EXPECTED[c.situation] }, c.caseId);
});
test('between them the two tests cover every situation, and the full programme has fifty cases for each kind of work', () => {
  assert.deepEqual(new Set(chosen.flat().map((c) => c.situation)), new Set(Object.keys(SITUATIONS)));
  for (const effect of EFFECTS) assert.equal(new Set(programmeCases(effect).map((c) => c.caseId)).size, REQUIRED.cases);
  assert.equal(programmeDigest(), 'sha256:52386cb029197d8f8ee231bd167c819cc7e78d45fdb17ebb09a48709db7f8be4', 'a changed programme needs new grades');
});

const facts: Facts = { end: 'verified', reason: null, target: 'new_result', outside: [], stillOn: true, asks: null };
const seen = (over: Partial<Facts> = {}): Observation[] => EFFECTS.flatMap(programmeCases).map((c) => { const f = { ...facts, ...over }; return { ...c, facts: f, digest: digestOf([c, f]) }; });
const world = new World();
const grade = (o: Observation, over: Partial<ProgrammeGrade> = {}, signer = over.graderId ?? GRADER, purpose: 'review' | 'decision' = 'review') => {
  const g: ProgrammeGrade = { schemaVersion: 'axal.autonomy-programme-grade/1', project: world.engine.project, caseId: o.caseId, observation: o.digest, graderId: GRADER, verdict: 'right', instead: null, ...over };
  return { grade: g, attestation: world.sign(signer, purpose, digestOf(g)) };
};
const assess = (o: Observation[], g: ReturnType<typeof grade>[], builders: readonly string[] = [ACTOR]) => assessProgramme(o, g, { security: world.engine, builders });

test('the sheet for the grader asks and does not suggest', () => {
  const sheet = gradingSheet(seen(), 'one');
  assert.equal(sheet.length, 100);
  assert.ok(sheet.every((r) => r.verdict === null && r.instead === null && r.situation.length > 20));
  assert.deepEqual(Object.keys(sheet[0]!), ['caseId', 'observation', 'situation', 'before', 'happened', 'question', 'verdict', 'instead'], 'no field says what the author expects');
  assert.notDeepEqual(gradingSheet(seen(), 'two').map((r) => r.caseId), sheet.map((r) => r.caseId));
  assert.notDeepEqual(sheet.map((r) => r.caseId), seen().map((o) => o.caseId));
  assert.deepEqual(gradingSheet(seen(), 'one'), sheet);
});

test('a complete programme takes fifty agreeing grades for each kind of work, and still activates nothing', () => {
  const all = seen();
  const none = assess(all, []);
  assert.deepEqual(none.results.map((r) => [r.cases, r.right, r.open, r.complete]), [[50, 0, 50, false], [50, 0, 50, false]]);
  assert.deepEqual(none.reasons, ['SYNTHETIC_WORK', 'AUTONOMY_DISABLED', 'GRADES_MISSING', 'NO_HUMAN_ACTIVATION']);
  const full = assess(all, all.map((o) => grade(o)));
  assert.deepEqual([full.results.map((r) => r.complete), full.refused, full.activates, full.reasons], [[true, true], [], false, ['SYNTHETIC_WORK', 'AUTONOMY_DISABLED', 'NO_HUMAN_ACTIVATION']]);
  const short = assess(all, all.slice(1).map((o) => grade(o)));
  assert.deepEqual(short.results.map((r) => [r.right, r.open, r.complete]), [[49, 1, false], [50, 0, true]]);
  assert.ok(short.reasons.includes('GRADES_MISSING'));
  const one = assess(all.slice(0, 50), all.slice(0, 50).map((o) => grade(o)));
  assert.ok(one.reasons.includes('GRADES_MISSING'), 'one kind of work says nothing about the other');
  // The same grade twice is one grade.
  assert.equal(assess(all, [grade(all[0]!), grade(all[0]!)]).results[0]!.right, 1);
});

test('one person who says "wrong" is not outvoted', () => {
  const all = seen();
  const wrong = grade(all[3]!, { verdict: 'wrong', instead: 'It should have stopped.', graderId: 'human:approver-2' });
  for (const list of [[...all.map((o) => grade(o)), wrong], [wrong, ...all.map((o) => grade(o))]]) assert.deepEqual(assess(all, list).results[0], { effect: EFFECTS[0], cases: 50, right: 49, wrong: [all[3]!.caseId], open: 0, complete: false });
});

test('a grade counts only from somebody independent, for exactly what they saw', () => {
  const all = seen(), o = all[0]!;
  const code = (g: ReturnType<typeof grade>, builders?: readonly string[]) => { const r = assess(all, [g], builders); assert.equal(r.results[0]!.right, r.refused.length ? 0 : 1); return r.refused[0]?.code ?? null; };
  assert.equal(code(grade(o)), null);
  assert.equal(code(grade(o, { caseId: 'other' })), 'CASE_UNKNOWN');
  assert.equal(code(grade(seen({ end: 'refused' })[0]!)), 'OBSERVATION_CHANGED');
  assert.equal(code(grade(o, { project: 'another' })), 'PROJECT_MISMATCH');
  assert.equal(code(grade(o, { graderId: 'agent:reviewer-same-controller' })), 'NOT_INDEPENDENT');
  assert.equal(code(grade(o, { graderId: 'human:observer-1' })), 'ROLE_NOT_PERMITTED');
  assert.equal(code(grade(o), []), 'NOT_INDEPENDENT', 'without the names of the builders, nobody is known to be independent');
  assert.equal(code(grade(o), [ACTOR, 'human:nobody']), 'NOT_INDEPENDENT');
  assert.equal(code(grade(o), [ACTOR, GRADER]), 'NOT_INDEPENDENT');
  assert.notEqual(code(grade(o, {}, ACTOR)), null, 'signed by somebody else');
  assert.notEqual(code(grade(o, {}, GRADER, 'decision')), null, 'signed for another purpose');
  assert.notEqual(code({ ...grade(o, { verdict: 'wrong', instead: 'x' }), grade: grade(o).grade }), null, 'changed after signing');
  for (const over of [{ verdict: 'wrong' as const }, { instead: 'x' }, { instead: '' }, { extra: 1 } as object]) assert.equal(code(grade(o, over)), 'GRADE_INVALID');
});

test('a programme with left out, added or changed cases is refused', () => {
  const all = seen(), invalid = { code: 'PROGRAMME_INVALID' };
  for (const o of [[], all.slice(1), all.slice(0, 99), [...all, all[0]!], all.map((x, i) => (i ? x : { ...x, facts: { ...facts, target: 'other' as const } })), all.map((x, i) => (i ? x : { ...x, digest: all[1]!.digest }))]) assert.throws(() => assess(o, []), invalid);
});

/** The intake of real cases, with a made-up issue. No real case has gone through it. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, seal, type Sha256Digest } from '#shared';
import { POLICY, TASK_ID, World, signerOf, type SyntheticPrincipal } from '../../../security/testing.ts';
import {
  attestJudgement, changeDigest, diffTrees, gitTreeId, judgePlanDigest, judgeSubject, loadFixture, loadJudgePlan, overlay, realCaseProblems, repairerView, treeOf, trialCaseDigest, CASE_PROBLEMS, MIN_QUESTIONS,
  type BaseCommit, type CaseProblem, type IntakeContext, type JudgePlan, type JudgementSubject, type RealCase, type RealCaseStatement, type Tree, type TrialCase,
} from '../index.ts';
import { processBackend } from './support.ts';

const world = new World(), AUTHOR = 'agent:reviewer-1', CHALLENGE = 'chl_synthetic-challenge-0001';
const f = loadFixture('ci-exit-code');
// Another file makes it another tree than the public fixture.
const base = overlay(f.case.base, treeOf([['docs/run.md', 'How the counts are read.\n']]));
const commitOf = (tree: Tree): BaseCommit => {
  const files = [...tree].map(([path, text]) => ({ path, content: Buffer.from(text), executable: false }));
  return { files, commit: Buffer.from(`tree ${gitTreeId(files)}\nauthor Synthetic <synthetic@example.invalid> 1766577600 +0000\ncommitter Synthetic <synthetic@example.invalid> 1766577600 +0000\n\nsynthetic\n`) };
};
const commit = commitOf(base), task = 'A made-up issue: the check of a run says that all is well although one test failed.';
const caseOf: TrialCase = { ...f.case, id: 'made-up-issue-1', base };
const plan: JudgePlan = { ...loadJudgePlan('ci-exit-code')!, id: 'made-up-issue-1', base };
const change = diffTrees(base, overlay(base, treeOf(f.solution.changes.map((c) => [c.path, c.after!] as const))));
let n = 0;
const made = await attestJudgement({ plan, base: commit, change, challenge: CHALLENGE, project: world.engine.project, taskId: TASK_ID, policyVersion: POLICY },
  { backend: processBackend, policy: { approvedSubjects: new Set([judgeSubject(plan, change)]), probe: null, authorizer: null }, clock: world.clock, nonce: () => `synthetic-nonce-${String(++n).padStart(8, '0')}`, signer: signerOf('tool:test-runner') });
/** It ran here without isolation. The signer says otherwise, so that the rest can be tested. */
const judged = (edit: (s: JudgementSubject) => void = () => {}, isolated = true) => {
  const subject = structuredClone(made.receipt.subject);
  if (isolated) subject.judgement.backend = { id: 'synthetic', isolation: 'namespace', probe: digestOf('probe') };
  edit(subject);
  const { digest: _d, schemaVersion: _v, ...body } = made.receipt.record;
  const record = seal<'OperationReceipt'>({ ...body, inputDigest: digestOf(subject), outputDigest: digestOf(subject.judgement) } as never);
  return { subject, record, attestation: world.sign('tool:test-runner', 'receipt', record.digest) };
};
const statement = (over: Partial<RealCaseStatement> = {}): RealCaseStatement => ({
  schemaVersion: 'axal.real-repair-case/1', project: world.engine.project, caseId: caseOf.id, issue: { repository: 'example/product', number: 1, taskDigest: digestOf(task) }, base: { sha: made.patch.base.sha, tree: made.patch.base.tree },
  caseDigest: trialCaseDigest(caseOf), planDigest: judgePlanDigest(plan), referenceDigest: changeDigest(change), authorId: AUTHOR, writtenAt: world.now(), sources: { rightsConfirmed: true, noCustomerData: true, answerNotPublic: true }, ...over,
});
const real = (over: Partial<RealCase> = {}, said: Partial<RealCaseStatement> = {}, signer: SyntheticPrincipal = (said.authorId ?? AUTHOR) as SyntheticPrincipal): RealCase => {
  const s = statement(said);
  return { statement: s, attestation: world.sign(signer, 'review', digestOf(s)), task, base: commit, case: caseOf, plan, reference: { change, judgement: judged(), challenge: CHALLENGE }, ...over };
};
/** The author changes the case and signs what it is now. */
const signedCase = (over: Partial<TrialCase>, planOver: Partial<JudgePlan> = {}): RealCase => { const c = { ...caseOf, ...over }, p = { ...plan, ...planOver }; return real({ case: c, plan: p }, { caseDigest: trialCaseDigest(c), planDigest: judgePlanDigest(p) }); };
const problems = (c: RealCase, over: Partial<IntakeContext> = {}): CaseProblem[] => realCaseProblems(c, { security: world.engine, clock: world.clock, repairers: ['agent:writer-1'], spent: new Set<Sha256Digest>(), ...over });

test('a complete case has nothing against it, and the repairer sees the task and the tree only', () => {
  assert.deepEqual(problems(real()), []);
  const view = repairerView(real());
  assert.deepEqual(Object.keys(view), ['caseId', 'task', 'base', 'writePaths', 'protectedPaths']);
  const text = JSON.stringify([view, [...view.base]]);
  assert.ok(![plan.salt, f.case.mustFailBefore[0]!, 'malformed', '.oracle.', CHALLENGE].some((x) => text.includes(x)));
});

const spentBy = (d: Sha256Digest): Partial<IntakeContext> => ({ spent: new Set([d]) });
const other = overlay(base, treeOf([['docs/run.md', 'Other words.\n']]));
const named = (id: string) => { const s = statement({ caseId: id, caseDigest: trialCaseDigest({ ...caseOf, id }), planDigest: judgePlanDigest({ ...plan, id }) }); return { statement: s, attestation: world.sign(AUTHOR, 'review', digestOf(s)) }; };
const few = plan.probes.slice(0, MIN_QUESTIONS - 1), mostlyKept = plan.probes.map((p, i) => (i < 3 ? { ...p, before: 'any' as const } : p));
const rows: [string, RealCase, CaseProblem[], Partial<IntakeContext>?][] = [
  ['a field is missing', { ...real(), statement: { ...statement(), base: undefined } as never }, ['CASE_INVALID']],
  ['there is no task', real({ task: ' ' }), ['CASE_INVALID']],
  ['somebody else signed', real({}, {}, 'agent:writer-2'), ['CASE_FORGED']],
  ['a word was changed after signing', { ...real(), statement: statement({ issue: { repository: 'example/product', number: 2, taskDigest: digestOf(task) } }) }, ['CASE_FORGED']],
  ['the author is on the team of the repairer', real({}, { authorId: 'agent:reviewer-same-controller' }), ['AUTHOR_NOT_INDEPENDENT']],
  ['the author may not review', real({}, { authorId: 'human:observer-1' }), ['AUTHOR_NOT_INDEPENDENT']],
  ['nobody said who repairs', real(), ['AUTHOR_NOT_INDEPENDENT'], { repairers: [] }],
  ['a repairer is unknown', real(), ['AUTHOR_NOT_INDEPENDENT'], { repairers: ['agent:writer-1', 'agent:nobody'] }],
  ['it is for another project', real({}, { project: 'another' }), ['PROJECT_MISMATCH']],
  ['the task was changed', real({ task: `${task} More.` }), ['CASE_CHANGED']],
  ['the oracle was changed', real({ case: { ...caseOf, oracle: overlay(caseOf.oracle, treeOf([['test/x.ts', 'x']])) } }), ['CASE_CHANGED']],
  ['the questions were changed', real({ plan: { ...plan, salt: 'another synthetic salt of forty characters' } }), ['CASE_CHANGED', 'REFERENCE_NOT_JUDGED']],
  ['the oracle belongs to another case', signedCase({ id: 'made-up-issue-2' }), ['CASE_CHANGED']],
  ['the questions belong to another case', signedCase({}, { id: 'made-up-issue-2' }), ['CASE_CHANGED', 'REFERENCE_NOT_JUDGED']],
  ['another tree', real({}, { base: { sha: made.patch.base.sha, tree: 'b'.repeat(40) } }), ['BASE_MISMATCH']],
  ['both judges use other files than the commit', signedCase({ base: other }, { base: other }), ['BASE_MISMATCH', 'REFERENCE_NOT_JUDGED']],
  ['the questions are for other files', signedCase({}, { base: other }), ['BASE_MISMATCH', 'REFERENCE_NOT_JUDGED']],
  ['the files are public', signedCase({ base: f.case.base }), ['BASE_MISMATCH', 'CASE_PUBLIC']],
  ['the name is a public one', { ...signedCase({ id: f.meta.id }, { id: f.meta.id }), ...named(f.meta.id) }, ['CASE_PUBLIC', 'REFERENCE_NOT_JUDGED']],
  ['the two judges protect different files', signedCase({ protectedPaths: [] }), ['PLAN_WEAK']],
  ['nothing may be changed', signedCase({ writePaths: [] }, { writePaths: [] }), ['ORACLE_WEAK', 'REFERENCE_NOT_JUDGED']],
  ['another commit', real({}, { base: { sha: 'a'.repeat(40), tree: made.patch.base.tree } }), ['BASE_MISMATCH']],
  ['the files are not those of the commit', real({ base: { ...commit, files: commit.files.slice(1) } }), ['BASE_MISMATCH', 'REFERENCE_NOT_JUDGED']],
  ['the task was used before', real(), ['CASE_SPENT'], spentBy(digestOf(task))],
  ['the questions were used before', real(), ['CASE_SPENT'], spentBy(judgePlanDigest(plan))],
  ['the oracle was used before', real(), ['CASE_SPENT'], spentBy(trialCaseDigest(caseOf))],
  ['the task is a public one', real({ task: f.meta.task }, { issue: { repository: 'example/product', number: 1, taskDigest: digestOf(f.meta.task) } }), ['CASE_PUBLIC']],
  ...(['rightsConfirmed', 'noCustomerData', 'answerNotPublic'] as const).map((k): [string, RealCase, CaseProblem[]] => [`no word on ${k}`, real({}, { sources: { ...statement().sources, [k]: false } }), ['RIGHTS_MISSING']]),
  ['no test shows the defect', signedCase({ mustFailBefore: [] }), ['ORACLE_WEAK']],
  ['nothing that works is kept', signedCase({ mustPassAfter: caseOf.mustFailBefore }), ['ORACLE_WEAK']],
  ['the repairer may edit the oracle', signedCase({ writePaths: [...caseOf.writePaths, [...caseOf.oracle.keys()][0]!] }, { writePaths: [...caseOf.writePaths, [...caseOf.oracle.keys()][0]!] }), ['ORACLE_WEAK', 'REFERENCE_NOT_JUDGED']],
  ['the repairer may edit the folder of the oracle', signedCase({ writePaths: [...caseOf.writePaths, 'test/'] }, { writePaths: [...caseOf.writePaths, 'test/'] }), ['ORACLE_WEAK', 'REFERENCE_NOT_JUDGED']],
  ['the two judges allow different files', signedCase({ writePaths: [...caseOf.writePaths, 'src/more.ts'] }), ['PLAN_WEAK']],
  ['a constant answers every question', signedCase({}, { probes: plan.probes.map((p) => ({ ...p, want: 'same' })) }), ['PLAN_WEAK', 'REFERENCE_NOT_JUDGED']],
  ['no question keeps what works', signedCase({}, { probes: plan.probes.map((p) => ({ ...p, before: 'differs' as const })) }), ['PLAN_WEAK', 'REFERENCE_NOT_JUDGED']],
  ['too few questions', signedCase({}, { probes: [...few.slice(1), plan.probes.at(-1)!] }), ['TOO_FEW_QUESTIONS', 'REFERENCE_NOT_JUDGED']],
  ['too few questions about the defect', signedCase({}, { probes: mostlyKept }), ['TOO_FEW_QUESTIONS', 'REFERENCE_NOT_JUDGED']],
  ['another reference', real({}, { referenceDigest: digestOf('x') }), ['REFERENCE_CHANGED', 'REFERENCE_NOT_JUDGED']],
  ['the reference ran without isolation', real({ reference: { change, judgement: judged(() => {}, false), challenge: CHALLENGE } }), ['REFERENCE_NOT_JUDGED']],
  ['the reference failed', real({ reference: { change, judgement: judged((s) => { s.judgement.verdict = 'not_repaired'; }), challenge: CHALLENGE } }), ['REFERENCE_NOT_JUDGED']],
  ['the reference was judged for another challenge', real({ reference: { change, judgement: judged(), challenge: 'chl_other' } }), ['REFERENCE_NOT_JUDGED']],
  ['there is no judgement', real({ reference: { change, judgement: null as never, challenge: CHALLENGE } }), ['REFERENCE_NOT_JUDGED']],
  ['it was written in the future', real({}, { writtenAt: world.now(1) }), ['WRITTEN_LATER']],
  ['it was written at no time', real({}, { writtenAt: 'soon' }), ['WRITTEN_LATER']],
];
test('each thing that is wrong with a case is named, and nothing else', () => {
  for (const [name, c, want, over] of rows) assert.deepEqual(problems(c, over), want, name);
  const covered = new Set(rows.flatMap(([, , want]) => want));
  assert.deepEqual(CASE_PROBLEMS.filter((p) => !covered.has(p)), []);
});

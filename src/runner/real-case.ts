/**
 * Takes in a repair case for a real issue, written by somebody who does not write the repair (#17, #26). The case stays outside
 * Git: this only says what is missing before it may be used. It runs nothing, and a usable case qualifies nobody.
 */
import { compileSchema, digestOf, parseUtc, type Clock, type Sha256Digest } from '#shared';
import type { Attestation, PolicyEngine } from '../../security/index.ts';
import { fixtureIds, loadFixture } from './fixtures.ts';
import { judgePlanDigest, planIssues, verifyJudgement, type JudgePlan, type JudgementReceipt } from './judge.ts';
import { patchManifestOf, type BaseCommit, type CanonicalPatch } from './manifest.ts';
import { changeDigest, granted, treeDigest, type ChangeSet } from './tree.ts';
import type { TrialCase } from './trial.ts';

/** What the author of a case signs, with the purpose `review`. */
export interface RealCaseStatement {
  schemaVersion: 'axal.real-repair-case/1'; project: string; caseId: string;
  issue: { repository: string; number: number; /** Digest of the text that a repairer gets. */ taskDigest: Sha256Digest };
  base: { sha: string; tree: string }; caseDigest: Sha256Digest; planDigest: Sha256Digest; /** The fix that shows that the case can be solved. */ referenceDigest: Sha256Digest;
  authorId: string; writtenAt: string;
  /** The author's word. Nothing here can check it. */ sources: { rightsConfirmed: boolean; noCustomerData: boolean; answerNotPublic: boolean };
}
export interface RealCase { statement: RealCaseStatement; attestation: Attestation; task: string; base: BaseCommit; case: TrialCase; plan: JudgePlan; reference: { change: ChangeSet; judgement: JudgementReceipt; challenge: string } }
export interface IntakeContext {
  security: PolicyEngine; clock: Clock;
  /** Principals who will propose repairs, or who built the runner and the judge. */ repairers: readonly string[];
  /** Digests of tasks, plans and cases that anybody could read or that were used before. */ spent: ReadonlySet<Sha256Digest>;
}
export const CASE_PROBLEMS = ['CASE_INVALID', 'CASE_FORGED', 'AUTHOR_NOT_INDEPENDENT', 'PROJECT_MISMATCH', 'CASE_CHANGED', 'BASE_MISMATCH', 'CASE_SPENT', 'CASE_PUBLIC', 'RIGHTS_MISSING', 'ORACLE_WEAK', 'PLAN_WEAK', 'TOO_FEW_QUESTIONS', 'REFERENCE_CHANGED', 'REFERENCE_NOT_JUDGED', 'WRITTEN_LATER'] as const;
export type CaseProblem = (typeof CASE_PROBLEMS)[number];
export const MIN_QUESTIONS = 6;
const MIN_DEFECT_QUESTIONS = 3;

/** All that decides about a repair in the trial. */
export const trialCaseDigest = (c: TrialCase): Sha256Digest => digestOf({ ...c, base: treeDigest(c.base), oracle: treeDigest(c.oracle) });

const text = { type: 'string', minLength: 1, maxLength: 200 }, digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, commit = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const statementIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.real-repair-case/1' }, project: text, caseId: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,99}$' }, issue: closed({ repository: { type: 'string', pattern: '^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$' }, number: { type: 'integer', minimum: 1 }, taskDigest: digest }),
  base: closed({ sha: commit, tree: commit }), caseDigest: digest, planDigest: digest, referenceDigest: digest, authorId: text, writtenAt: { type: 'string', maxLength: 40 }, sources: closed({ rightsConfirmed: { type: 'boolean' }, noCustomerData: { type: 'boolean' }, answerNotPublic: { type: 'boolean' } }),
}));

/** Every reason why this case may not be used yet. An empty list says that it is well formed, never that a model is good. */
export function realCaseProblems(c: RealCase, { security, clock, repairers, spent }: IntakeContext): CaseProblem[] {
  const s = c?.statement;
  if (statementIssues(s).length || typeof c.task !== 'string' || !c.task.trim()) return ['CASE_INVALID'];
  const out = new Set<CaseProblem>(), must = (ok: boolean, code: CaseProblem): void => { if (!ok) out.add(code); };
  const { directory } = security, author = directory.get(s.authorId), team = repairers.map((r) => directory.get(r)?.controller);
  must(security.signatureRefusal(c.attestation, { purpose: 'review', digest: digestOf(s), principalId: s.authorId }) === null, 'CASE_FORGED');
  must(!!author?.active && author.roles.some((r) => r === 'review' || r === 'approve') && team.length > 0 && !team.includes(undefined) && !team.includes(author.controller), 'AUTHOR_NOT_INDEPENDENT');
  must(s.project === security.project, 'PROJECT_MISMATCH');
  const plan = judgePlanDigest(c.plan), task = digestOf(c.task), whole = trialCaseDigest(c.case);
  must(s.issue.taskDigest === task && s.caseDigest === whole && s.planDigest === plan && s.caseId === c.case.id && s.caseId === c.plan.id, 'CASE_CHANGED');
  must(![task, plan, whole].some((d) => spent.has(d)), 'CASE_SPENT');
  const base = treeDigest(c.case.base);
  // The commit is the one of the product, down to its id, and the reference belongs to it.
  let patch: CanonicalPatch | null = null;
  try { patch = patchManifestOf(c.base, c.reference.change); } catch { /* the files are not those of the commit, or the reference does not fit them */ }
  must(patch !== null && patch.base.sha === s.base.sha && patch.base.tree === s.base.tree && treeDigest(patch.text) === base && treeDigest(c.plan.base) === base, 'BASE_MISMATCH');
  must(!fixtureIds().some((id) => { const f = loadFixture(id); return id === s.caseId || f.meta.task === c.task || treeDigest(f.case.base) === base; }), 'CASE_PUBLIC');
  must(s.sources.rightsConfirmed && s.sources.noCustomerData && s.sources.answerNotPublic, 'RIGHTS_MISSING');
  // The oracle has to show the defect and keep something that works, and nobody may edit either of the two judges.
  must(c.case.mustFailBefore.length > 0 && c.case.mustPassAfter.some((n) => !c.case.mustFailBefore.includes(n)) && c.case.writePaths.length > 0 && [...c.case.oracle.keys()].every((p) => !granted(p, c.case.writePaths)), 'ORACLE_WEAK');
  const same = (a: readonly string[], b: readonly string[]): boolean => digestOf([...a].sort()) === digestOf([...b].sort());
  must(planIssues(c.plan).length === 0 && c.plan.probes.some((p) => p.before === 'agrees') && same(c.plan.writePaths, c.case.writePaths) && same(c.plan.protectedPaths, c.case.protectedPaths), 'PLAN_WEAK');
  must(c.plan.probes.length >= MIN_QUESTIONS && c.plan.probes.filter((p) => p.before === 'differs').length >= MIN_DEFECT_QUESTIONS, 'TOO_FEW_QUESTIONS');
  must(s.referenceDigest === changeDigest(c.reference.change), 'REFERENCE_CHANGED');
  let written = Infinity;
  try { written = parseUtc(s.writtenAt); } catch { /* no time */ }
  const { judgement: j, challenge } = c.reference;
  // Asked as of the end of that judgement: a reference stays a reference, whatever its age.
  must(patch !== null && verifyJudgement(j, { plan: c.plan, patch, change: s.referenceDigest, policyVersion: security.policy.version, challenge, now: j?.subject?.judgement?.finishedAt ?? '', isolation: ['namespace', 'external'] }, { engine: security, authorId: s.authorId, taskId: j?.record?.taskId ?? '' }).length === 0, 'REFERENCE_NOT_JUDGED');
  must(written <= clock.nowMs(), 'WRITTEN_LATER');
  return CASE_PROBLEMS.filter((p) => out.has(p));
}
/** What a repairer may see. The oracle, the questions, the answers and the reference stay with the author. */
export const repairerView = (c: RealCase): { caseId: string; task: string; base: TrialCase['base']; writePaths: string[]; protectedPaths: string[] } =>
  ({ caseId: c.statement.caseId, task: c.task, base: c.case.base, writePaths: [...c.case.writePaths], protectedPaths: [...c.case.protectedPaths] });

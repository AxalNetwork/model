import { AxalError, compileSchema, deriveId, digestOf, linkTo, seal, validateRecord, type Budget, type Claim, type Link, type SourceRef, type Task } from '#shared';
import { settledBefore, topologicalOrder } from './dag.ts';
import { coveredBy } from './paths.ts';
import type { Profile } from './profiles.ts';

/** One proposed step. It can come from a template or from a model; either way it is untrusted input. */
export type StepProposal = {
  key: string; title: string; objective: string; taskType: Task['taskType']; profile: string; assignee: string;
  dependsOn: string[];
  /** The step whose output this step tests or reviews. Required for test and review roles, null for others. */
  verifies: string | null;
  readPaths: string[]; writePaths: string[]; tests: string[]; budget: Budget;
};
export type PlanStep = {
  key: string; task: Task; assignee: string; role: Profile['role'];
  /** Task id of the step this one verifies. */
  verifies: string | null;
  tests: string[];
};
export type Plan = {
  planVersion: '1.0.0'; id: string; project: string; rootTaskId: string; rootDigest: string; sourceSha: string; policyVersion: string; createdAt: string; requestedBy: string;
  /** In execution order. */
  steps: PlanStep[];
  sources: Link[];
  /** Every claim the plan rests on. Links only: the text of a claim must be removable without the plan. */
  claims: { claim: Link; state: Claim['evidenceState']; uncertain: boolean }[];
  exclusions: string[]; rollback: string; budget: Budget; totals: Omit<Budget, 'currency' | 'maxAttempts'>;
  /** The digest a Decision must name. Changing anything in the plan changes it. */
  digest: string;
};
export type PlanRequest = {
  root: Task; steps: unknown; sources: readonly SourceRef[]; claims: readonly Claim[]; rollback: string; now: string;
  profiles: ReadonlyMap<string, Profile>; limits?: Partial<PlanLimits>;
};
export type PlanLimits = { maxSteps: number; maxFanOut: number };
export const DEFAULT_LIMITS: PlanLimits = { maxSteps: 20, maxFanOut: 4 };

export type PlanCode =
  | 'ROOT_INVALID' | 'PROPOSAL_INVALID' | 'DUPLICATE_STEP' | 'UNKNOWN_DEPENDENCY' | 'CYCLE' | 'TOO_MANY_STEPS' | 'FAN_OUT_EXCEEDED' | 'RECURSION_LIMIT' | 'ROOT_BLOCKED'
  | 'UNKNOWN_PROFILE' | 'PROFILE_MISMATCH' | 'PATH_NOT_GRANTED' | 'MULTIPLE_WRITERS' | 'WRITERS_NOT_ORDERED' | 'NO_WRITER'
  | 'INVALID_VERIFICATION' | 'REVIEWER_IS_AUTHOR' | 'REVIEWER_IS_TESTER' | 'MISSING_REVIEW' | 'MISSING_TESTS' | 'MISSING_SOURCES' | 'MISSING_ROLLBACK' | 'SOURCE_INVALID' | 'CLAIM_INVALID'
  | 'BUDGET_EXCEEDED' | 'DEADLINE_PASSED';
export type PlanIssue = { code: PlanCode; message: string; step: string | null };
export type PlanResult = { ok: true; plan: Plan } | { ok: false; issues: PlanIssue[] };

const COMMON = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs/';
const ref = (name: string) => ({ $ref: `${COMMON}${name}` });
const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const many = (items: object, maxItems: number) => ({ type: 'array', items, maxItems, uniqueItems: true });
const KEY = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,40}$' };
const properties = {
  key: KEY, title: text(200), objective: text(4000), taskType: { enum: ['question', 'research', 'change', 'review', 'diagnosis', 'benchmark'] }, profile: ref('ProfileId'), assignee: ref('ActorId'),
  dependsOn: many(KEY, 50), verifies: { anyOf: [KEY, { type: 'null' }] }, readPaths: many(ref('RepoPath'), 500), writePaths: many(ref('RepoPath'), 200), tests: many(text(300), 100), budget: ref('Budget'),
};
const checkSteps = compileSchema({ type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } });

/**
 * Turns a root task and proposed steps into a reviewable plan, or refuses with every reason found.
 * Pure: no network, no clock, no storage, no execution. The same request gives the same plan digest,
 * whenever it is made: `now` only decides whether the deadline has passed.
 */
export function createPlan(request: PlanRequest): PlanResult {
  const issues: PlanIssue[] = [];
  const add = (code: PlanCode, message: string, step: string | null = null): void => { issues.push({ code, message, step }); };
  const { root, profiles, now } = request;
  const limits = { ...DEFAULT_LIMITS, ...request.limits };

  const rootCheck = validateRecord(root, { project: root.project, kind: 'Task' });
  if (!rootCheck.ok) return { ok: false, issues: rootCheck.issues.map((i) => ({ code: 'ROOT_INVALID', message: `${i.code} ${i.path} ${i.message}`, step: null })) };
  const shape = checkSteps(request.steps);
  if (shape.length) return { ok: false, issues: shape.map((i) => ({ code: 'PROPOSAL_INVALID', message: `${i.path} ${i.message}`, step: null })) };
  const proposals = request.steps as StepProposal[];
  const byKey = new Map(proposals.map((s) => [s.key, s]));
  const edges = new Map(proposals.map((s) => [s.key, s.dependsOn]));

  // Shape of the graph
  if (root.parentTaskId !== null) add('RECURSION_LIMIT', 'a step of a plan cannot be planned again');
  if (root.dependsOn.length) add('ROOT_BLOCKED', 'the root task depends on other tasks; plan it when they are complete');
  if (now >= root.deadline) add('DEADLINE_PASSED', 'the deadline has passed');
  if (proposals.length > limits.maxSteps) add('TOO_MANY_STEPS', `at most ${limits.maxSteps} steps`);
  if (byKey.size !== proposals.length) add('DUPLICATE_STEP', 'step keys must be unique');
  const dependents = new Map<string, number>();
  for (const s of proposals) for (const d of s.dependsOn) {
    if (!byKey.has(d)) add('UNKNOWN_DEPENDENCY', `depends on ${d}, which does not exist`, s.key);
    dependents.set(d, (dependents.get(d) ?? 0) + 1);
  }
  for (const [key, n] of dependents) if (n > limits.maxFanOut) add('FAN_OUT_EXCEEDED', `${n} steps depend on it; the limit is ${limits.maxFanOut}`, key);
  const sorted = topologicalOrder(edges);
  if (!sorted.ok) add('CYCLE', sorted.cycle.join(' -> '));

  // Profiles, paths and roles
  const roleOf = (key: string): Profile['role'] | undefined => profiles.get(byKey.get(key)?.profile ?? '')?.role;
  const producers = proposals.filter((s) => { const r = roleOf(s.key); return r !== 'review' && r !== 'test'; });
  for (const s of proposals) {
    const profile = profiles.get(s.profile);
    if (!profile) { add('UNKNOWN_PROFILE', `no profile ${s.profile}`, s.key); continue; }
    if (!profile.taskTypes.includes(s.taskType)) add('PROFILE_MISMATCH', `${s.profile} does not take ${s.taskType} tasks`, s.key);
    if (s.budget.maxInputTokens > profile.limits.maxInputTokens || s.budget.maxOutputTokens > profile.limits.maxOutputTokens || s.budget.maxWallMs > profile.limits.maxWallMs || s.budget.maxAttempts > profile.limits.maxAttempts) add('BUDGET_EXCEEDED', `over the limits of ${s.profile}`, s.key);
    for (const path of s.readPaths) if (!coveredBy([...root.readPaths, ...root.writePaths], path)) add('PATH_NOT_GRANTED', `the task does not grant reading ${path}`, s.key);
    for (const path of s.writePaths) {
      if (!coveredBy(root.writePaths, path)) add('PATH_NOT_GRANTED', `the task does not grant writing ${path}`, s.key);
      if (!coveredBy(profile.writeScopes, path)) add('PATH_NOT_GRANTED', `${s.profile} cannot write ${path}`, s.key);
    }
    if (profile.role === 'write' && s.writePaths.length === 0) add('PROFILE_MISMATCH', 'a change step needs write paths', s.key);
    const verifier = profile.role === 'review' || profile.role === 'test';
    if (verifier !== (s.verifies !== null)) add('INVALID_VERIFICATION', verifier ? 'a test or review step must name the step it verifies' : 'only a test or review step can verify another', s.key);
    if (s.verifies !== null) {
      const target = byKey.get(s.verifies);
      if (!target || !producers.includes(target) || !s.dependsOn.includes(s.verifies)) add('INVALID_VERIFICATION', `cannot verify ${s.verifies}: it must be a producing step that this one depends on`, s.key);
    }
    // A verifier that also produced anything in this plan would be checking its own side's work.
    if (verifier && producers.some((p) => p.assignee === s.assignee)) add('REVIEWER_IS_AUTHOR', `${s.assignee} also produces work in this plan`, s.key);
    if (profile.role === 'review' && proposals.some((p) => roleOf(p.key) === 'test' && p.assignee === s.assignee)) add('REVIEWER_IS_TESTER', `${s.assignee} also tests in this plan`, s.key);
    if (profile.role === 'review' && proposals.some((p) => roleOf(p.key) === 'test' && p.verifies === s.verifies && !s.dependsOn.includes(p.key))) add('INVALID_VERIFICATION', 'a review must depend on the tests of the same step', s.key);
  }

  // One writer per tree, in one order
  const writers = proposals.filter((s) => roleOf(s.key) === 'write');
  if (new Set(writers.map((s) => s.assignee)).size > 1) add('MULTIPLE_WRITERS', 'one plan has one tree and one writer');
  const verifies = new Map(proposals.map((s) => [s.key, s.verifies]));
  const settled = new Map(writers.map((s) => [s.key, settledBefore(edges, verifies, s.key)]));
  // Reviewed, not only tested: a review can still send the earlier step back to change the tree again.
  if (sorted.ok) for (const [i, a] of writers.entries()) for (const b of writers.slice(i + 1)) if (!settled.get(a.key)?.has(b.key) && !settled.get(b.key)?.has(a.key)) add('WRITERS_NOT_ORDERED', `one of ${a.key} and ${b.key} must depend on the other itself, not only on its tests or review`);
  if (root.taskType === 'change' && writers.length === 0) add('NO_WRITER', 'a change needs a change step');

  // What every accepted plan contains
  const reviewed = new Set(proposals.filter((s) => roleOf(s.key) === 'review').map((s) => s.verifies));
  const tested = new Set(proposals.filter((s) => roleOf(s.key) === 'test').map((s) => s.verifies));
  for (const s of writers) {
    if (!reviewed.has(s.key)) add('MISSING_REVIEW', 'no independent review', s.key);
    if (!tested.has(s.key)) add('MISSING_TESTS', 'no test step', s.key);
  }
  for (const s of producers) if (!dependents.has(s.key)) add('MISSING_REVIEW', 'nothing checks this result', s.key);
  if (reviewed.size === 0) add('MISSING_REVIEW', 'the plan has no review');
  for (const s of proposals) if (s.tests.length === 0 && roleOf(s.key) !== 'read' && roleOf(s.key) !== 'coordinate') add('MISSING_TESTS', 'name the tests or checks for this step', s.key);
  if (!request.rollback.trim() || request.rollback.length > 2000 || !request.rollback.isWellFormed()) add('MISSING_ROLLBACK', 'say in up to 2000 characters how to undo the work');

  // Evidence
  if (request.sources.length === 0) add('MISSING_SOURCES', 'a plan cites at least one source');
  for (const s of request.sources) {
    const r = validateRecord(s, { project: root.project, kind: 'SourceRef' });
    if (!r.ok) add('SOURCE_INVALID', `${s.id}: ${r.issues[0]?.code ?? 'invalid'}`);
    else if (s.sourceSha !== root.sourceSha) add('SOURCE_INVALID', `${s.id}: pinned to another commit`);
    else if (s.rights !== 'permitted' || s.sensitivity === 'restricted') add('SOURCE_INVALID', `${s.id}: not permitted`);
    else if (s.evidenceState !== 'observed' && s.evidenceState !== 'verified') add('SOURCE_INVALID', `${s.id}: ${s.evidenceState}`);
  }
  for (const c of request.claims) {
    const r = validateRecord(c, { project: root.project, kind: 'Claim' });
    if (!r.ok || c.sourceSha !== root.sourceSha) add('CLAIM_INVALID', `${c.id}: ${r.ok ? 'pinned to another commit' : (r.issues[0]?.code ?? 'invalid')}`);
    else if (c.evidenceState === 'revoked') add('CLAIM_INVALID', `${c.id}: revoked`);
  }

  // Money, tokens and time. A step budget covers all of its attempts.
  const sum = (field: keyof Omit<Budget, 'currency' | 'maxAttempts'>): number => proposals.reduce((n, s) => n + s.budget[field], 0);
  const totals = { maxCostMicros: sum('maxCostMicros'), maxInputTokens: sum('maxInputTokens'), maxOutputTokens: sum('maxOutputTokens'), maxWallMs: sum('maxWallMs') };
  for (const [field, total] of Object.entries(totals)) if (total > root.budget[field as keyof typeof totals]) add('BUDGET_EXCEEDED', `${field}: the steps need ${total}, the task allows ${root.budget[field as keyof typeof totals]}`);
  for (const s of proposals) if (s.budget.currency !== root.budget.currency) add('BUDGET_EXCEEDED', 'currency differs from the task', s.key);

  if (issues.length || !sorted.ok) return { ok: false, issues };

  const taskIds = new Map(proposals.map((s) => [s.key, deriveId('task', root.digest, s.key)]));
  const id = (key: string): string => taskIds.get(key) ?? '';
  const steps: PlanStep[] = [];
  for (const key of sorted.order) {
    const s = byKey.get(key) as StepProposal;
    let task: Task;
    try { task = seal<'Task'>({
      kind: 'Task', id: id(key), taskId: id(key), project: root.project, sourceSha: root.sourceSha, policyVersion: root.policyVersion, createdAt: root.createdAt, actor: root.actor, links: [linkTo('parent', root)],
      taskType: s.taskType, title: s.title, objective: s.objective, parentTaskId: root.id, dependsOn: [...s.dependsOn].sort().map(id), profile: s.profile, readPaths: [...s.readPaths].sort(), writePaths: [...s.writePaths].sort(),
      preconditions: root.preconditions, exclusions: root.exclusions, acceptance: s.tests.length ? s.tests : root.acceptance, budget: s.budget, deadline: root.deadline, riskTier: root.riskTier, idempotencyKey: `step:${id(key)}`,
    }); } catch (error) {
      if (!(error instanceof AxalError)) throw error;
      add('PROPOSAL_INVALID', error.message, key);
      continue;
    }
    steps.push({ key, task, assignee: s.assignee, role: (profiles.get(s.profile) as Profile).role, verifies: s.verifies === null ? null : id(s.verifies), tests: s.tests });
  }
  if (issues.length) return { ok: false, issues };
  const body: Omit<Plan, 'digest'> = {
    planVersion: '1.0.0', id: deriveId('art', 'plan', root.digest), project: root.project, rootTaskId: root.id, rootDigest: root.digest, sourceSha: root.sourceSha, policyVersion: root.policyVersion, createdAt: root.createdAt, requestedBy: root.actor.id, steps,
    sources: request.sources.map((s) => linkTo('input', s)).sort((a, b) => (a.id < b.id ? -1 : 1)),
    claims: request.claims.map((c) => ({ claim: linkTo('input', c), state: c.evidenceState, uncertain: c.uncertainty !== null || (c.evidenceState !== 'verified' && c.evidenceState !== 'observed') })).sort((a, b) => (a.claim.id < b.claim.id ? -1 : 1)),
    exclusions: root.exclusions, rollback: request.rollback, budget: root.budget, totals,
  };
  return { ok: true, plan: { ...body, digest: digestOf(body) } };
}

const REMOVED = '[removed]';
/** The plan without any free text: who, where, when and how much stay. It keeps the approved digest. */
export function withoutText(plan: Plan): Plan {
  const steps = plan.steps.map((s) => ({ ...s, tests: [], task: { ...s.task, title: REMOVED, objective: REMOVED, preconditions: [], exclusions: [], acceptance: [REMOVED] as [string] } }));
  return { ...plan, steps, exclusions: [], rollback: REMOVED };
}
export const planDigest = (plan: Plan): string => { const { digest: _digest, ...body } = plan; return digestOf(body); };

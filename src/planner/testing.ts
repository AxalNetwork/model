/** Synthetic people, tasks and executors for planner tests and drills. Nothing here runs real work. */
import { deriveId, digestOf, linkTo, ManualClock, nowUtc, openDatabase, seal, type Database, type Decision, type Draft, type OperationReceipt, type Review, type Task } from '#shared';
import { actor, POLICY, PROJECT, SOURCE_SHA, sourceRef, T0, T2, task } from '#test-support/records';
import { decompose, type Assignments } from './decompose.ts';
import { PlannerEngine, type Authority, type EngineOptions, type StepLease } from './engine.ts';
import type { Plan, PlanRequest, PlanStep, StepProposal } from './plan.ts';
import { loadProfiles } from './profiles.ts';
import type { StepExecutor, StepResult } from './runner.ts';

export const ASSIGN: Assignments = { reader: 'agent:reader-1', writer: 'agent:writer-1', tester: 'agent:tester-1', reviewer: 'agent:reviewer-1', securityReviewer: 'agent:security-1' };
export const PROFILES = loadProfiles();
export const TESTS = ['cloudflare-worker/test/example.test.ts'];

export const rootTask = (name = 'root', over: Partial<Draft<'Task'>> = {}): Task => {
  const id = deriveId('task', name);
  return task({ id, taskId: id, profile: null, idempotencyKey: `root:${id}`, budget: { currency: 'USD', maxCostMicros: 6_000_000, maxInputTokens: 60_000, maxOutputTokens: 12_000, maxWallMs: 3_600_000, maxAttempts: 2 }, ...over });
};
export const steps = (root: Task): StepProposal[] => {
  const d = decompose(root, { profiles: PROFILES, assign: ASSIGN, tests: TESTS });
  if (!d.ok) throw new Error(d.message);
  return d.steps;
};
export const request = (root = rootTask(), over: Partial<PlanRequest> = {}): PlanRequest => ({ root, steps: steps(root), sources: [sourceRef()], claims: [], rollback: 'Delete the worktree. Nothing else changes.', now: T0, profiles: PROFILES, ...over });

export type Harness = { db: Database; clock: ManualClock; engine: PlannerEngine; authority: Authority & { revoked: Set<string> } };
export function harness(over: Partial<EngineOptions> = {}, path = ':memory:'): Harness {
  const clock = new ManualClock(T0);
  const db = over.db ?? openDatabase(path, { clock });
  const revoked = new Set<string>();
  const authority = { revoked, mayDecide: (id: string) => id.startsWith('human:approver'), isAuthentic: (d: Decision) => !revoked.has(d.id) };
  return { db, clock, authority, engine: new PlannerEngine({ db, clock, project: PROJECT, policyVersion: POLICY, authority, ...over }) };
}

export const decide = (h: Harness, subject: { id: string; digest: string }, actions: string[], over: Partial<Draft<'Decision'>> = {}): Decision => seal<'Decision'>({
  kind: 'Decision', id: deriveId('dec', subject.digest, actions, nowUtc(h.clock), over.outcome ?? 'approved'), project: PROJECT, taskId: deriveId('task', 'decisions'), sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: nowUtc(h.clock), actor: actor('human', 'approver-1'), links: [],
  decisionType: 'task_authorization', subject: { rel: 'subject', kind: 'Artifact', id: subject.id, digest: subject.digest }, requestedBy: 'agent:coordinator-1', outcome: 'approved', reasons: [{ code: 'WITHIN_SCOPE', message: 'Synthetic.' }], actions, expiresAt: T2, ...over,
});

export function approvedPlan(h: Harness, root = rootTask()): Plan {
  const p = h.engine.propose(request(root));
  if (!p.ok) throw new Error(p.message);
  const a = h.engine.authorize({ requestId: `authorize:${root.id}`, planId: p.value.id, decision: decide(h, p.value, ['plan.run']) });
  if (!a.ok) throw new Error(`${a.code} ${a.message}`);
  return p.value;
}

export function receiptFor(h: Harness, step: PlanStep, lease: StepLease, over: Partial<Draft<'OperationReceipt'>> = {}): OperationReceipt {
  const now = nowUtc(h.clock);
  const decision = over.authorization ?? authorizationOf(h, step);
  return seal<'OperationReceipt'>({
    kind: 'OperationReceipt', id: deriveId('rcp', step.task.id, lease.attempt, over.operation ?? 'step'), project: PROJECT, taskId: step.task.id, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: now, actor: actor('tool', 'synthetic-executor'), links: [],
    operation: 'step.run', idempotencyKey: `${step.task.id}:${lease.attempt}`, attempt: lease.attempt, status: 'succeeded', effect: 'none', startedAt: now, finishedAt: now, authorization: decision, fence: lease.fence, inputDigest: step.task.digest as string,
    outputDigest: digestOf([step.key, lease.attempt]), exitCode: 0, cost: { currency: 'USD', state: 'settled', reservedMicros: lease.budget.costMicros, billedMicros: 1000 }, error: null, evidenceState: 'observed', ...over,
  });
}
const authorizationOf = (h: Harness, step: PlanStep) => {
  const id = h.db.get('SELECT decision_id FROM planner_plans WHERE id = (SELECT plan_id FROM planner_steps WHERE task_id = ?)', [step.task.id])?.['decision_id'];
  const decision = h.engine.records.get('Decision', String(id));
  if (!decision) throw new Error('the plan has no decision');
  return linkTo('authorized_by', decision);
};
export const failure = (code: string, retryable = false): Partial<Draft<'OperationReceipt'>> => ({ status: 'failed', outputDigest: null, exitCode: 1, error: { code, message: 'Synthetic failure.', retryable } });

/** A review with one check of its own, plus the receipt that carries it. */
export function reviewFor(h: Harness, plan: Plan, step: PlanStep, lease: StepLease, over: Partial<Draft<'Review'>> = {}): Required<Pick<StepResult, 'receipt' | 'review' | 'evidence' | 'usage'>> {
  const target = plan.steps.find((s) => s.task.id === step.verifies);
  const subject = h.engine.outputOf(step.verifies ?? '');
  if (!target || !subject) throw new Error('nothing to review');
  const own = receiptFor(h, step, lease, { operation: 'review.check' });
  const review: Review = seal<'Review'>({
    kind: 'Review', id: deriveId('rev', step.task.id, lease.attempt), project: PROJECT, taskId: step.task.id, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: nowUtc(h.clock), actor: actor('agent', step.assignee.slice('agent:'.length), step.task.profile), links: [],
    subject, authorId: target.assignee, verdict: 'accepted', checks: [{ name: 'replay', status: 'passed', receipt: linkTo('receipt', own) }], findings: [], limitations: ['Synthetic.'], ...over,
  });
  return { review, evidence: [own], receipt: receiptFor(h, step, lease, { outputDigest: review.digest }), usage: { inputTokens: 10, outputTokens: 5 } };
}

/** Succeeds at everything, unless `script` answers for a step key and attempt such as `change-worker:1`. */
export class SyntheticExecutor implements StepExecutor {
  readonly log: string[] = [];
  readonly #h: Harness;
  readonly #plan: Plan;
  readonly #script: Record<string, (step: PlanStep, lease: StepLease) => StepResult>;
  constructor(h: Harness, plan: Plan, script: Record<string, (step: PlanStep, lease: StepLease) => StepResult> = {}) { this.#h = h; this.#plan = plan; this.#script = script; }
  async execute(step: PlanStep, lease: StepLease): Promise<StepResult> {
    const name = `${step.key}:${lease.attempt}`;
    this.log.push(name);
    this.#h.clock.advance(1000);
    const scripted = this.#script[name];
    if (scripted) return scripted(step, lease);
    return step.role === 'review' ? reviewFor(this.#h, this.#plan, step, lease) : { receipt: receiptFor(this.#h, step, lease), usage: { inputTokens: 10, outputTokens: 5 } };
  }
}

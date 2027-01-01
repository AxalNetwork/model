import {
  AxalError, canonicalize, decisionRefusal, deriveId, digestOf, nowUtc, RecordStore, schemaState, toUtc, validateRecord,
  type Clock, type Database, type Decision, type Link, type Migration, type OperationReceipt, type Review, type SchemaState, type TaskState,
} from '#shared';
import { Leases, type Lease } from './leases.ts';
import { coveredBy, overlaps } from './paths.ts';
import { createPlan, planDigest, withoutText, type Plan, type PlanIssue, type PlanRequest, type PlanStep } from './plan.ts';

export type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string; retryable: boolean };
export type Usage = { inputTokens: number; outputTokens: number };
export type AttemptBudget = { costMicros: number; inputTokens: number; outputTokens: number; wallMs: number };
export type StepLease = Lease & { taskId: string; attempt: number; budget: AttemptBudget };
export type StepStatus = { key: string; taskId: string; state: TaskState; reason: string | null; attempt: number; outputDigest: string | null };

/** Owned by #4. An error from either function counts as a refusal. */
export interface Authority {
  /** Whether this authenticated actor may take this kind of decision. */
  mayDecide(actorId: string, action: string): boolean;
  /**
   * Whether this exact record was signed by its actor and is not revoked. Compare the digest, not only
   * the id: anybody can put the id of a genuine decision on another one and compute a new digest.
   */
  isAuthentic(decision: Decision): boolean;
}
/**
 * Asks the money ledger (#12) whether the account of a step can still cover an attempt. Null means yes.
 * It holds nothing: each operation inside the step reserves for itself, and a second reservation for
 * the whole step would leave those nothing. The planner's own ceilings apply with or without a ledger.
 */
export interface BudgetGate { refusal(request: { taskId: string; currency: string; micros: number }): string | null }
export type EngineOptions = {
  db: Database; clock: Clock; project: string;
  /** The policy in force now. A plan or decision made under another policy is refused. */
  policyVersion: string;
  authority: Authority; budget?: BudgetGate;
  /** Steps of one plan that may run at once. Stays 1 until parallel readers are evaluated (#22). */
  maxParallel?: number;
};

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'planner', sql: `
  CREATE TABLE planner_plans (id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, body TEXT NOT NULL, decision_id TEXT, cancelled INTEGER NOT NULL DEFAULT 0, reauthorize_after TEXT NOT NULL) STRICT;
  CREATE TABLE planner_steps (
    task_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES planner_plans (id), position INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('proposed', 'authorized', 'running', 'awaiting_review', 'refused', 'complete', 'unknown')),
    reason TEXT, attempt INTEGER NOT NULL DEFAULT 0, fence INTEGER, started_ms INTEGER, changed_at TEXT NOT NULL, output_digest TEXT, receipt_id TEXT,
    spent_cost INTEGER NOT NULL DEFAULT 0, spent_input INTEGER NOT NULL DEFAULT 0, spent_output INTEGER NOT NULL DEFAULT 0, spent_wall INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE planner_leases (resource TEXT PRIMARY KEY, holder TEXT, fence INTEGER NOT NULL, expires_ms INTEGER NOT NULL) STRICT;
  CREATE TABLE planner_requests (request_id TEXT PRIMARY KEY, input_digest TEXT NOT NULL, result TEXT NOT NULL) STRICT;
  CREATE TABLE planner_halts (id TEXT PRIMARY KEY, digest TEXT NOT NULL, by_actor TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL, cleared_by TEXT) STRICT;
  CREATE TABLE planner_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT NOT NULL, task_id TEXT NOT NULL, at TEXT NOT NULL, from_state TEXT NOT NULL, to_state TEXT NOT NULL, reason TEXT, attempt INTEGER NOT NULL) STRICT;
  CREATE TRIGGER planner_events_no_update BEFORE UPDATE ON planner_events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
  CREATE TRIGGER planner_events_no_delete BEFORE DELETE ON planner_events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
` }, { id: 2, name: 'fence_floor', sql: `
  CREATE TABLE planner_fence_floor (only INTEGER PRIMARY KEY CHECK (only = 1), floor INTEGER NOT NULL) STRICT;
` }, { id: 3, name: 'attempt_decision_and_erasure', sql: `
  ALTER TABLE planner_steps ADD COLUMN decision_id TEXT;
  ALTER TABLE planner_plans ADD COLUMN erased TEXT;
` }];

type StepRow = StepStatus & { plan: Plan; step: PlanStep; fence: number | null; decisionId: string | null; startedMs: number; changedAt: string; receiptId: string | null; spent: AttemptBudget };
type PlanRow = { plan: Plan; decisionId: string | null; cancelled: boolean; reauthorizeAfter: string };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const no = (code: string, message: string, retryable = false): { ok: false; code: string; message: string; retryable: boolean } => ({ ok: false, code, message, retryable });
const isTtl = (ms: number): boolean => Number.isSafeInteger(ms) && ms > 0;
/** The first moment that is surely later than `at`. A decision from the same millisecond may be older. */
const after = (at: string): string => toUtc(Date.parse(at) + 1);
const isDone = (s: TaskState): boolean => s === 'complete' || s === 'refused';

/**
 * Durable execution state of approved plans. It runs nothing itself: a caller starts a step, does the
 * work elsewhere, and submits the receipt. Every command is one transaction, takes a request id that
 * makes a repeat harmless, and answers with a refusal code instead of throwing.
 *
 *   proposed -> authorized -> running -> awaiting_review -> complete
 *   Any of them can end in refused. Work whose effects are uncertain becomes unknown, and only an
 *   explicit reconciliation decision moves it on, back to proposed or to refused.
 */
export class PlannerEngine {
  readonly #o: EngineOptions;
  readonly #db: Database;
  readonly records: RecordStore;
  readonly leases: Leases;

  constructor(options: EngineOptions, initialize = true) {
    this.#o = options;
    this.#db = options.db;
    if (initialize) this.#db.migrate('planner', MIGRATIONS);
    this.records = new RecordStore(options.db, options.project, initialize);
    this.leases = new Leases(options.db, options.clock);
  }

  /** Plans the root task and stores the plan as proposed. The same root and steps return the same plan. */
  propose(request: Omit<PlanRequest, 'now'>): Outcome<Plan> | { ok: false; code: 'PLAN_REFUSED'; message: string; retryable: false; issues: PlanIssue[] } {
    if (request.root.project !== this.#o.project) return no('PROJECT_MISMATCH', 'the task belongs to another project');
    if (request.root.policyVersion !== this.#o.policyVersion) return no('POLICY_CHANGED', 'the task was written under another policy');
    const result = createPlan({ ...request, now: this.#now() });
    if (!result.ok) return { ok: false, code: 'PLAN_REFUSED', message: result.issues.map((i) => i.code).join(', '), retryable: false, issues: result.issues };
    const { plan } = result;
    return this.#command((): Outcome<Plan> => {
      const existing = this.#db.get('SELECT digest FROM planner_plans WHERE root_task_id = ?', [plan.rootTaskId]);
      if (existing) return existing['digest'] === plan.digest ? ok(plan) : no('IDEMPOTENCY_CONFLICT', 'this task already has a different plan');
      this.records.put(request.root);
      for (const record of [...request.sources, ...request.claims, ...plan.steps.map((s) => s.task)]) this.records.put(record);
      // A decision from before a halt or a restore stays void, also for a plan that is proposed again after it.
      const last = this.#db.get('SELECT max(at) AS at FROM planner_halts')?.['at'], halted = last ? after(String(last)) : '';
      this.#db.run('INSERT INTO planner_plans (id, root_task_id, digest, body, reauthorize_after) VALUES (?, ?, ?, ?, ?)', [plan.id, plan.rootTaskId, plan.digest, canonicalize(plan), halted > plan.createdAt ? halted : plan.createdAt]);
      plan.steps.forEach((s, i) => this.#db.run("INSERT INTO planner_steps (task_id, plan_id, position, state, changed_at) VALUES (?, ?, ?, 'proposed', ?)", [s.task.id, plan.id, i, this.#now()]));
      return ok(plan);
    });
  }

  /** Applies a decision on the exact plan digest. A denial refuses the plan. An approval can also renew an expired one. */
  authorize(input: { requestId: string; planId: string; decision: Decision }): Outcome<StepStatus[]> {
    return this.#once('authorize', input, () => {
      const row = this.#plan(input.planId);
      if (!row) return no('NOT_FOUND', 'no such plan');
      if (row.cancelled) return no('CANCELLED', 'the plan was cancelled');
      if (this.haltId()) return no('HALTED', 'lift the halt first');
      const { plan } = row;
      const denied = input.decision.outcome === 'denied';
      const refusal = this.#decision(input.decision, plan, 'plan.run', denied);
      if (refusal) return refusal;
      if (input.decision.requestedBy !== plan.requestedBy) return no('SCOPE_MISMATCH', 'the decision answers another requester');
      if (plan.steps.some((s) => s.assignee === input.decision.actor.id)) return no('SEPARATION_OF_DUTIES', 'an approver cannot also work on the plan');
      if (input.decision.createdAt < row.reauthorizeAfter) return no('REAUTHORIZATION_REQUIRED', 'the decision is older than the last interruption');
      this.records.put(input.decision);
      if (denied) this.#stopAll(plan, 'AUTHORIZATION_DENIED');
      else {
        this.#db.run('UPDATE planner_plans SET decision_id = ? WHERE id = ?', [input.decision.id, plan.id]);
        for (const s of this.#steps(plan)) if (s.state === 'proposed') this.#move(s, 'authorized', null);
      }
      return ok(this.status(plan.id));
    });
  }

  /** Steps that could start now, in plan order. Changes nothing. */
  ready(planId: string): PlanStep[] {
    const row = this.#plan(planId);
    if (!row || row.cancelled || this.haltId()) return [];
    const steps = this.#steps(row.plan);
    return steps.filter((s) => s.state === 'authorized' && this.#waitingFor(s, steps) === null).map((s) => s.step);
  }

  /** Checks everything again at the moment of use, then grants a fenced lease for one attempt. */
  start(input: { requestId: string; taskId: string; actorId: string; ttlMs: number }): Outcome<StepLease> {
    if (!isTtl(input.ttlMs)) return no('TTL_INVALID', 'ttlMs must be a positive whole number');
    return this.#once('start', input, () => {
      const s = this.#step(input.taskId);
      if (!s) return no('NOT_FOUND', 'no such step');
      const row = this.#plan(s.plan.id) as PlanRow;
      if (this.haltId()) return no('HALTED', 'the planner is halted');
      if (row.cancelled) return no('CANCELLED', 'the plan was cancelled');
      if (s.step.assignee !== input.actorId) return no('NOT_ASSIGNED', 'the step is assigned to someone else');
      if (s.state !== 'authorized') return no('NOT_AUTHORIZED', `the step is ${s.state}`);
      const refusal = this.#authorization(row);
      if (refusal) return refusal;
      const { budget, deadline } = s.step.task;
      if (this.#now() >= deadline) return this.#refuse(s, 'DEADLINE_PASSED');
      if (s.attempt >= budget.maxAttempts) return this.#refuse(s, 'ATTEMPTS_EXHAUSTED');
      const attemptBudget = this.#attemptBudget(s, s.attempt);
      if (attemptBudget.wallMs < 1 || (budget.maxInputTokens > 0 && attemptBudget.inputTokens < 1) || (budget.maxOutputTokens > 0 && attemptBudget.outputTokens < 1) || (budget.maxCostMicros > 0 && attemptBudget.costMicros < 1)) return this.#refuse(s, 'BUDGET_EXHAUSTED');
      const steps = this.#steps(s.plan);
      const waiting = this.#waitingFor(s, steps);
      if (waiting) return no('DEPENDENCY_PENDING', `waiting for ${waiting}`, true);
      if (steps.filter((x) => x.state === 'running').length >= (this.#o.maxParallel ?? 1)) return no('PLAN_BUSY', 'another step of this plan is running', true);
      if (s.step.role === 'write' && this.#pathBusy(s)) return no('WRITE_PATH_BUSY', 'another plan is changing these paths', true);
      const short = this.#budgetRefusal({ taskId: s.taskId, currency: budget.currency, micros: attemptBudget.costMicros });
      if (short) return no(short, 'the budget ledger does not cover this attempt');
      const attempt = s.attempt + 1;
      const lease = this.leases.acquire(resourceOf(s), input.actorId, Math.min(input.ttlMs, attemptBudget.wallMs));
      this.#db.run('UPDATE planner_steps SET attempt = ?, fence = ?, started_ms = ?, decision_id = ? WHERE task_id = ?', [attempt, lease.fence, this.#o.clock.nowMs(), row.decisionId, s.taskId]);
      this.#move({ ...s, attempt }, 'running', null);
      return ok({ ...lease, taskId: s.taskId, attempt, budget: attemptBudget });
      // A repeat may return the lease only while it can still be used.
    }, (lease) => this.#leaseRefusal(this.#step(input.taskId), { actorId: input.actorId, fence: lease.fence }));
  }

  /** Extends the lease of a running step, never past its time budget. */
  renew(input: { taskId: string; actorId: string; fence: number; ttlMs: number }): Outcome<Lease> {
    if (!isTtl(input.ttlMs)) return no('TTL_INVALID', 'ttlMs must be a positive whole number');
    return this.#command(() => {
      const s = this.#step(input.taskId);
      const refusal = this.#useRefusal(s, input);
      if (!s || refusal) return refusal ?? no('NOT_FOUND', 'no such step');
      const left = this.#attemptBudget(s, s.attempt - 1).wallMs - (this.#o.clock.nowMs() - s.startedMs);
      if (left < 1) return no('BUDGET_EXHAUSTED', 'the time budget of this attempt is used up');
      return ok(this.leases.renew({ resource: resourceOf(s), holder: input.actorId, fence: input.fence, expiresAt: '' }, Math.min(input.ttlMs, left)));
    });
  }

  /** For the sandbox (#16), before every write. Null means this fence may write this path now. */
  writeRefusal(input: { taskId: string; actorId: string; fence: number; path: string }): string | null {
    const refusal = this.leaseRefusal(input);
    if (refusal) return refusal;
    const step = this.#step(input.taskId)?.step;
    return step?.role === 'write' && coveredBy(step.task.writePaths, input.path) ? null : 'PATH_NOT_GRANTED';
  }
  /** For any other effect of a running step, such as creating a sandbox. Null means the lease is current. */
  leaseRefusal(input: { taskId: string; actorId: string; fence: number }): string | null {
    const s = this.#step(input.taskId);
    if (this.haltId()) return 'HALTED';
    const refusal = this.#useRefusal(s, input);
    return !s || refusal ? refusal?.code ?? 'NOT_FOUND' : null;
  }

  /** Ends an attempt with its receipt. A review step also hands in its Review and the receipts of its own checks. */
  submit(input: { requestId: string; taskId: string; actorId: string; fence: number; receipt: OperationReceipt; usage: Usage; review?: Review; evidence?: OperationReceipt[] }): Outcome<StepStatus> {
    return this.#once('submit', input, () => {
      const s = this.#step(input.taskId);
      const refusal = this.#leaseRefusal(s, input);
      if (!s || refusal) return refusal ?? no('NOT_FOUND', 'no such step');
      const { receipt, usage } = input;
      const bad = this.#receiptProblem(s, receipt, usage) ?? this.#evidenceProblem(s, input.evidence ?? []) ?? this.#reviewProblem(s, receipt, input.review, input.evidence ?? []);
      if (bad) return bad;
      const authorization = this.#authorization(this.#plan(s.plan.id) as PlanRow);

      const wallMs = this.#o.clock.nowMs() - s.startedMs;
      const reserved = this.#attemptBudget(s, s.attempt - 1);
      const cost = receipt.cost.state === 'not_applicable' ? 0 : (receipt.cost.billedMicros ?? Math.max(reserved.costMicros, receipt.cost.reservedMicros)); // an unknown charge counts in full
      this.#spend(s, { costMicros: cost, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, wallMs });
      this.leases.revoke(resourceOf(s));
      for (const record of [receipt, ...(input.evidence ?? [])]) this.records.put(record);
      if (input.review) this.records.put(input.review);
      this.#db.run('UPDATE planner_steps SET receipt_id = ? WHERE task_id = ?', [receipt.id, s.taskId]);

      if (receipt.status === 'unknown' || receipt.effect === 'unknown' || (receipt.status === 'failed' && receipt.effect !== 'none')) this.#uncertain(s, receipt.error?.code ?? 'EFFECT_UNKNOWN');
      // Writes stop when a decision expires, so work finished in time still counts. Any other loss of authority does not.
      else if (authorization && authorization.code !== 'EXPIRED') { if (s.step.role === 'write') this.#uncertain(s, authorization.code); else this.#refuse(s, authorization.code); }
      else if (this.#overBudget(s.taskId)) this.#refuse(s, 'BUDGET_EXHAUSTED');
      else if (receipt.status === 'succeeded') this.#succeed(s, receipt, input.review);
      else if (receipt.status === 'failed' && s.step.role === 'test') this.#rework(s, 'TESTS_FAILED'); // a failing test goes back to the writer; it is never rerun until it passes
      else if (receipt.status === 'failed' && receipt.error?.retryable && s.attempt < s.step.task.budget.maxAttempts) this.#move(s, 'authorized', receipt.error.code);
      else this.#refuse(s, receipt.error?.code ?? 'FAILED');
      return ok(this.#status(this.#step(s.taskId) as StepRow));
    });
  }

  /** Stops the plan for good. A running writer becomes unknown, because its tree may have changed. */
  cancel(input: { requestId: string; planId: string; actorId: string }): Outcome<StepStatus[]> {
    return this.#once('cancel', input, () => {
      const row = this.#plan(input.planId);
      if (!row) return no('NOT_FOUND', 'no such plan');
      if (input.actorId !== row.plan.requestedBy && !this.#asks(() => this.#o.authority.mayDecide(input.actorId, 'plan.cancel'))) return no('NOT_ALLOWED', 'only the requester or an authorized actor can cancel');
      this.#db.run('UPDATE planner_plans SET cancelled = 1 WHERE id = ?', [row.plan.id]);
      this.#stopAll(row.plan, 'CANCELLED');
      return ok(this.status(row.plan.id));
    });
  }

  /**
   * Finds steps whose lease ran out and plans whose deadline passed. Safe to run at any time, and
   * always before resuming after a crash. A lost reader can try again; a lost writer is unknown.
   */
  recover(): StepStatus[] {
    return this.#db.transaction(() => {
      const changed: string[] = [];
      for (const { task_id: id } of this.#db.all('SELECT task_id FROM planner_steps ORDER BY plan_id, position')) {
        const s = this.#readable(String(id));
        if (!s) continue; // every command on a damaged plan is refused, and the others must still move
        if (s.state === 'running' && this.leases.isExpired(resourceOf(s))) { this.#lose(s, 'LEASE_EXPIRED'); changed.push(s.taskId); }
        else if ((s.state === 'proposed' || s.state === 'authorized' || s.state === 'awaiting_review') && this.#now() >= s.step.task.deadline) { this.#refuse(s, 'DEADLINE_PASSED'); changed.push(s.taskId); }
      }
      return changed.map((id) => this.#status(this.#step(id) as StepRow));
    });
  }

  /**
   * Settles an unknown step. `discarded` means that the tree was destroyed and nothing else changed, so
   * the step can be proposed again. `abandon` refuses it. Needs a decision made after the uncertainty.
   */
  reconcile(input: { requestId: string; taskId: string; result: 'discarded' | 'abandon'; decision: Decision }): Outcome<StepStatus> {
    return this.#once('reconcile', input, () => {
      const s = this.#step(input.taskId);
      if (!s) return no('NOT_FOUND', 'no such step');
      if (s.state !== 'unknown') return no('NOT_UNKNOWN', `the step is ${s.state}`);
      const refusal = this.#decision(input.decision, s.plan, 'step.reconcile', false);
      if (refusal) return refusal;
      if (s.plan.steps.some((x) => x.assignee === input.decision.actor.id)) return no('SEPARATION_OF_DUTIES', 'an assignee cannot reconcile the plan');
      if (input.decision.createdAt < s.changedAt) return no('REAUTHORIZATION_REQUIRED', 'the decision is older than the uncertainty');
      this.records.put(input.decision);
      const cancelled = (this.#plan(s.plan.id) as PlanRow).cancelled;
      if (cancelled || input.result === 'abandon') this.#refuse(s, cancelled ? 'CANCELLED' : 'ABANDONED');
      else if (s.attempt >= s.step.task.budget.maxAttempts) this.#refuse(s, 'ATTEMPTS_EXHAUSTED');
      else if (this.#steps(s.plan).some((x) => x.step.verifies === s.taskId && x.state === 'refused')) this.#refuse(s, 'DEPENDENCY_REFUSED'); // nobody is left to check it, so it must not write again
      else this.#move(s, 'proposed', 'RECONCILED');
      return ok(this.#status(this.#step(s.taskId) as StepRow));
    });
  }

  /** Emergency stop. Anyone can pull it. Every lease ends at once, and approved work needs a new decision. */
  halt(input: { actorId: string; reason: string }): { id: string; digest: string } {
    return this.#db.transaction(() => {
      const active = this.#db.get('SELECT id, digest FROM planner_halts WHERE cleared_by IS NULL');
      if (active) return { id: String(active['id']), digest: String(active['digest']) };
      const at = this.#now();
      const sequence = this.#db.all('SELECT id FROM planner_halts').length + 1;
      const halt = { id: deriveId('art', 'halt', sequence, at), digest: digestOf({ sequence, at, by: input.actorId, reason: input.reason }) };
      this.#db.run('INSERT INTO planner_halts VALUES (?, ?, ?, ?, ?, NULL)', [halt.id, halt.digest, input.actorId, input.reason, at]);
      this.#db.run('UPDATE planner_plans SET reauthorize_after = ?', [after(at)]);
      this.#db.run('UPDATE planner_leases SET holder = NULL, fence = fence + 1, expires_ms = 0');
      // Everything is stopped now. The rest is bookkeeping, and no damaged plan may undo the stop.
      for (const row of this.#db.all("SELECT task_id, plan_id, state, attempt FROM planner_steps WHERE state IN ('running', 'authorized')")) {
        const s = this.#readable(String(row['task_id']));
        if (!s) {
          // Whether it was a writer is unknown too, so a running step counts as one.
          const to = row['state'] === 'running' ? 'unknown' : 'proposed';
          this.#record({ planId: String(row['plan_id']), taskId: String(row['task_id']), from: String(row['state']), to, reason: 'HALTED', attempt: Number(row['attempt']) });
          continue;
        }
        if (s.state === 'running') this.#lose(s, 'HALTED');
        const after = this.#step(s.taskId) as StepRow;
        if (after.state === 'authorized') this.#move(after, 'proposed', 'HALTED');
      }
      return halt;
    });
  }

  /**
   * Call once on a database restored from a copy, before anything else uses it. Decisions and leases
   * made after the copy are not in it, so it halts even if the copy was already halted, and it lifts
   * every future fence above any number that could have been granted meanwhile.
   */
  afterRestore(input: { actorId: string; reason: string }): { id: string; digest: string } {
    return this.#db.transaction(() => {
      this.leases.raiseFloor();
      this.#db.run("UPDATE planner_halts SET cleared_by = 'superseded' WHERE cleared_by IS NULL");
      return this.halt(input);
    });
  }

  /** The halt in force, if any. */
  haltId(): string | null { return readHalt(this.#db); }

  /** Lifts the halt named by the decision. It resumes nothing: every plan still needs a new authorization. */
  clearHalt(input: { requestId: string; decision: Decision }): Outcome<null> {
    return this.#once('clearHalt', input, () => {
      const row = this.#db.get('SELECT id, digest, at, by_actor FROM planner_halts WHERE cleared_by IS NULL');
      if (!row) return no('NOT_FOUND', 'there is no halt');
      const refusal = this.#decision(input.decision, { id: String(row['id']), digest: String(row['digest']), project: this.#o.project }, 'planner.resume', false);
      if (refusal) return refusal;
      if (input.decision.actor.type !== 'human') return no('NOT_ALLOWED', 'only a person can lift a halt');
      this.records.put(input.decision);
      this.#db.run('UPDATE planner_halts SET cleared_by = ? WHERE id = ?', [input.decision.id, String(row['id'])]);
      return ok(null);
    });
  }

  planIds(): string[] { return readPlanIds(this.#db); }
  isCancelled(planId: string): boolean { return this.#plan(planId)?.cancelled ?? false; }
  /** Every record whose text a plan rests on or repeats: its sources, claims and tasks. */
  recordsOf(planId: string): string[] { const plan = this.#plan(planId)?.plan; return plan ? [...plan.sources.map((l) => l.id), ...plan.claims.map((c) => c.claim.id), plan.rootTaskId, ...plan.steps.map((s) => s.task.id)] : []; }

  /**
   * Removes the free text of a plan that has ended, because a record behind it was revoked. States,
   * events, paths and the approved digest stay. Proposing the same task again stores nothing.
   */
  eraseText(planId: string): Outcome<null> {
    return this.#command(() => {
      const row = this.#plan(planId);
      if (!row) return no('NOT_FOUND', 'no such plan');
      if (!row.cancelled && !this.#steps(row.plan).every((s) => isDone(s.state))) return no('NOT_ENDED', 'cancel the plan first');
      const plan = withoutText(row.plan);
      this.#db.run('UPDATE planner_plans SET body = ?, erased = ? WHERE id = ?', [canonicalize(plan), planDigest(plan), planId]);
      return ok(null);
    });
  }

  status(planId: string): StepStatus[] {
    const row = this.#plan(planId);
    return row ? this.#steps(row.plan).map((s) => this.#status(s)) : [];
  }

  planState(planId: string): TaskState | null { return readPlanState(this.#db, planId); }

  events(planId: string): { taskId: string; at: string; from: string; to: string; reason: string | null; attempt: number }[] {
    return this.#db.all('SELECT * FROM planner_events WHERE plan_id = ? ORDER BY seq', [planId]).map((r) => ({ taskId: String(r['task_id']), at: String(r['at']), from: String(r['from_state']), to: String(r['to_state']), reason: r['reason'] === null ? null : String(r['reason']), attempt: Number(r['attempt']) }));
  }

  /** The artifact a review of this step must name. Null until the step has an output. */
  outputOf(taskId: string): Link | null {
    const s = this.#step(taskId);
    return s?.outputDigest ? { rel: 'subject', kind: 'Artifact', id: outputId(s), digest: s.outputDigest } : null;
  }

  // ---- Transitions ----

  #succeed(s: StepRow, receipt: OperationReceipt, review: Review | undefined): void {
    this.#db.run('UPDATE planner_steps SET output_digest = ? WHERE task_id = ?', [receipt.outputDigest, s.taskId]);
    if (s.step.role === 'review' && review) {
      if (review.verdict === 'changes_requested') return this.#rework(s, 'CHANGES_REQUESTED');
      this.#move(s, 'complete', null);
      const target = this.#step(s.step.verifies ?? '') as StepRow;
      if (review.verdict === 'rejected') this.#refuse(target, 'REJECTED');
      else if (review.verdict === 'abstained') this.#refuse(target, 'REVIEW_ABSTAINED');
      else if (this.#reviewersOf(target).every((r) => r.state === 'complete')) this.#move(target, 'complete', null);
      return;
    }
    this.#move(s, this.#reviewersOf(s).length ? 'awaiting_review' : 'complete', null);
  }

  /** Sends the verified step back to its producer, and resets everything that checked the old output. */
  #rework(verifier: StepRow, code: string): void {
    const target = this.#step(verifier.step.verifies ?? '') as StepRow;
    // Other steps may have used the output of a step that is complete, so it cannot go back. The plan ends instead.
    if (isDone(target.state)) { this.#refuse(verifier, code); return; }
    if (target.attempt >= target.step.task.budget.maxAttempts) { this.#refuse(target, code); return; }
    for (const s of [target, ...this.#steps(target.plan).filter((x) => x.step.verifies === target.taskId)]) {
      if (s.state === 'unknown') continue; // only a reconciliation decision moves it on
      this.#db.run('UPDATE planner_steps SET output_digest = NULL, receipt_id = NULL WHERE task_id = ?', [s.taskId]);
      if (s.state === 'running' && s.taskId !== verifier.taskId) this.leases.revoke(resourceOf(s));
      if (s.state !== 'authorized') this.#move(s, 'authorized', code);
    }
  }

  /** The holder disappeared or was stopped. The attempt's reservation counts as spent, because nobody knows better. */
  #lose(s: StepRow, code: string): void {
    this.leases.revoke(resourceOf(s));
    this.#spend(s, this.#attemptBudget(s, s.attempt - 1));
    if (s.step.role === 'write') this.#uncertain(s, code);
    else if (s.attempt < s.step.task.budget.maxAttempts) this.#move(s, 'authorized', code);
    else this.#refuse(s, 'ATTEMPTS_EXHAUSTED');
  }

  #uncertain(s: StepRow, code: string): void {
    this.#move(s, 'unknown', code);
    this.#db.run('UPDATE planner_plans SET reauthorize_after = ? WHERE id = ?', [after(this.#now()), s.plan.id]);
  }

  /** Refuses a step and everything that can no longer finish without it. */
  #refuse(s: StepRow, code: string): { ok: false; code: string; message: string; retryable: boolean } {
    if (!isDone(s.state)) this.#move(s, 'refused', code);
    for (const x of this.#steps(s.plan)) {
      const blocked = x.step.task.dependsOn.includes(s.taskId) || (s.step.verifies === x.taskId && x.state === 'awaiting_review');
      if (blocked && !isDone(x.state) && x.state !== 'unknown') { if (x.state === 'running') this.leases.revoke(resourceOf(x)); this.#refuse(x, 'DEPENDENCY_REFUSED'); }
    }
    return no(code, 'the step was refused');
  }

  #stopAll(plan: Plan, code: string): void {
    for (const { taskId } of this.#steps(plan)) {
      const s = this.#step(taskId) as StepRow;
      if (isDone(s.state) || s.state === 'unknown') continue;
      if (s.state === 'running') {
        this.leases.revoke(resourceOf(s));
        this.#spend(s, this.#attemptBudget(s, s.attempt - 1));
        if (s.step.role === 'write') { this.#uncertain(s, code); continue; }
      }
      this.#move(s, 'refused', code);
    }
  }

  #move(s: StepRow, to: TaskState, reason: string | null): void {
    this.#record({ planId: s.plan.id, taskId: s.taskId, from: s.state, to, reason, attempt: s.attempt });
  }
  #record(m: { planId: string; taskId: string; from: string; to: TaskState; reason: string | null; attempt: number }): void {
    const at = this.#now();
    this.#db.run('UPDATE planner_steps SET state = ?, reason = ?, changed_at = ? WHERE task_id = ?', [m.to, m.reason, at, m.taskId]);
    this.#db.run('INSERT INTO planner_events (plan_id, task_id, at, from_state, to_state, reason, attempt) VALUES (?, ?, ?, ?, ?, ?, ?)', [m.planId, m.taskId, at, m.from, m.to, m.reason, m.attempt]);
  }

  // ---- Checks ----

  #decision(decision: Decision, subject: { id: string; digest: string; project: string }, action: string, denial: boolean): ReturnType<typeof no> | null {
    const valid = validateRecord(decision, { project: this.#o.project, kind: 'Decision' });
    if (!valid.ok) return no('DECISION_INVALID', valid.issues[0]?.code ?? 'invalid');
    let expired = false;
    if (denial) { if (decision.subject.id !== subject.id || decision.subject.digest !== subject.digest) return no('SUBJECT_CHANGED', 'the decision is about something else'); }
    else {
      const refusal = decisionRefusal(decision, { subject, action, policyVersion: this.#o.policyVersion, now: this.#now() });
      expired = refusal === 'EXPIRED';
      if (refusal && !expired) return no(refusal, `the decision does not cover ${action}`);
    }
    if (!this.#asks(() => this.#o.authority.mayDecide(decision.actor.id, action))) return no('NOT_ALLOWED', 'this actor cannot decide this');
    if (!this.#asks(() => this.#o.authority.isAuthentic(decision))) return no('NOT_AUTHENTIC', 'the decision is not signed by its actor, or was revoked');
    // Last, because work that ended in time survives an expiry but not a revocation. The expiry must not hide one.
    return expired ? no('EXPIRED', `the decision does not cover ${action}`) : null;
  }

  /** Whether the plan's stored decision still holds. Asked at every start, renewal, write and submission. */
  #authorization(row: PlanRow): ReturnType<typeof no> | null {
    const decision = row.decisionId === null ? undefined : this.records.get('Decision', row.decisionId);
    if (!decision) return no('NOT_APPROVED', 'the plan has no decision');
    if (decision.createdAt < row.reauthorizeAfter) return no('REAUTHORIZATION_REQUIRED', 'work was interrupted after this decision');
    return this.#decision(decision, row.plan, 'plan.run', false);
  }

  /** An authority that fails gives no authority. */
  #asks(question: () => boolean): boolean { try { return question() === true; } catch { return false; } }

  #leaseRefusal(s: StepRow | undefined, by: { actorId: string; fence: number }): ReturnType<typeof no> | null {
    if (!s) return no('NOT_FOUND', 'no such step');
    const refusal = this.leases.refusal(resourceOf(s), by.actorId, by.fence);
    if (refusal) return no(refusal, 'this lease is not current');
    return s.state === 'running' && s.fence === by.fence ? null : no('STALE_FENCE', 'this lease belongs to another step');
  }

  /** Whether a running step may go on. A receipt can still arrive after the deadline, new effects cannot. */
  #useRefusal(s: StepRow | undefined, by: { actorId: string; fence: number }): ReturnType<typeof no> | null {
    const refusal = this.#leaseRefusal(s, by);
    if (refusal || !s) return refusal;
    if (this.#now() >= s.step.task.deadline) return no('DEADLINE_PASSED', 'the deadline has passed');
    return this.#authorization(this.#plan(s.plan.id) as PlanRow);
  }

  /** The approval can be renewed during an attempt. Work done under the earlier one still counts. */
  #coversAttempt(s: StepRow, decisionId: string | undefined): boolean {
    return decisionId !== undefined && (decisionId === s.decisionId || decisionId === this.#plan(s.plan.id)?.decisionId);
  }

  #receiptProblem(s: StepRow, receipt: OperationReceipt, usage: Usage): ReturnType<typeof no> | null {
    const valid = validateRecord(receipt, { project: this.#o.project, kind: 'OperationReceipt' });
    if (!valid.ok) return no('RECEIPT_INVALID', valid.issues[0]?.code ?? 'invalid');
    if (receipt.taskId !== s.taskId || receipt.sourceSha !== s.plan.sourceSha || receipt.fence !== s.fence || receipt.attempt !== s.attempt || !this.#coversAttempt(s, receipt.authorization?.id) || receipt.cost.currency !== s.step.task.budget.currency) return no('RECEIPT_MISMATCH', 'the receipt is for another attempt');
    if (![usage.inputTokens, usage.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) return no('RECEIPT_INVALID', 'usage must be whole numbers');
    return null;
  }

  #evidenceProblem(s: StepRow, evidence: readonly OperationReceipt[]): ReturnType<typeof no> | null {
    if (evidence.length && s.step.role !== 'review') return no('RECEIPT_INVALID', 'only a review step hands in extra receipts');
    // An operation inside the step counts its own attempts, and needs no lease if it changes nothing.
    const author = this.#step(s.step.verifies ?? '')?.step.assignee;
    const started = toUtc(s.startedMs);
    for (const e of evidence) {
      const valid = validateRecord(e, { project: this.#o.project, kind: 'OperationReceipt' });
      if (!valid.ok) return no('RECEIPT_INVALID', valid.issues[0]?.code ?? 'invalid');
      if (e.taskId !== s.taskId || e.sourceSha !== s.plan.sourceSha || !this.#coversAttempt(s, e.authorization?.id) || (e.fence === null ? e.effect !== 'none' : e.fence !== s.fence)) return no('RECEIPT_MISMATCH', 'the evidence is for another step');
      if (e.startedAt < started) return no('EVIDENCE_STALE', 'the evidence is older than this attempt');
      if (e.actor.id === author) return no('EVIDENCE_NOT_INDEPENDENT', 'the author made this evidence');
    }
    return null;
  }

  #reviewProblem(s: StepRow, receipt: OperationReceipt, review: Review | undefined, evidence: readonly OperationReceipt[]): ReturnType<typeof no> | null {
    if (s.step.role !== 'review') return review ? no('REVIEW_INVALID', 'only a review step hands in a review') : null;
    if (receipt.status !== 'succeeded') return review ? no('REVIEW_INVALID', 'a review needs a successful receipt') : null;
    if (!review) return no('REVIEW_INVALID', 'a review step must hand in its review');
    const valid = validateRecord(review, { project: this.#o.project, kind: 'Review' });
    if (!valid.ok) return no('REVIEW_INVALID', valid.issues[0]?.code ?? 'invalid');
    const target = this.#step(s.step.verifies ?? '');
    if (!target || target.state !== 'awaiting_review') return no('REVIEW_INVALID', 'the reviewed step is not awaiting review');
    if (review.taskId !== s.taskId || review.actor.id !== s.step.assignee || review.authorId !== target.step.assignee) return no('REVIEW_INVALID', 'the review names other people or another step');
    if (review.subject.id !== outputId(target) || review.subject.digest !== target.outputDigest) return no('SUBJECT_CHANGED', 'the review is about another output');
    if (receipt.outputDigest !== review.digest) return no('REVIEW_INVALID', 'the receipt must name the review as its output');
    if (review.verdict !== 'accepted') return null;
    // Each passing check must point at evidence this plan really holds, and not at the author's own word.
    const steps = this.#steps(s.plan);
    for (const check of review.checks) {
      const own = evidence.find((e) => e.id === check.receipt?.id);
      const cited = own ?? (check.receipt && this.records.get('OperationReceipt', check.receipt.id));
      if (!cited || cited.digest !== check.receipt?.digest || cited.status !== 'succeeded') return no('EVIDENCE_MISSING', `${check.name}: no matching successful receipt`);
      if (own) continue;
      const from = steps.find((x) => x.receiptId === cited.id);
      if (!from) return no('EVIDENCE_STALE', `${check.name}: the receipt is not from the current attempt`);
      if (from.step.assignee === target.step.assignee || cited.actor.id === target.step.assignee) return no('EVIDENCE_NOT_INDEPENDENT', `${check.name}: the receipt is the author's own`);
    }
    return null;
  }

  /** What the step waits for, or null. A verifier can start once its target is awaiting review. */
  #waitingFor(s: StepRow, steps: readonly StepRow[]): string | null {
    for (const id of s.step.task.dependsOn) {
      const dep = steps.find((x) => x.taskId === id);
      if (dep?.state === 'complete' || (dep?.state === 'awaiting_review' && s.step.verifies === id)) continue;
      return dep?.key ?? id;
    }
    return null;
  }

  #pathBusy(s: StepRow): boolean {
    return this.#db.all("SELECT task_id FROM planner_steps WHERE plan_id <> ? AND state IN ('running', 'awaiting_review', 'unknown')", [s.plan.id])
      .some((r) => {
        // Another plan may be damaged. Its sealed task still says where it writes, and without that every path counts as busy.
        const id = String(r['task_id']), other = this.#readable(id);
        if (other) return other.step.role === 'write' && overlaps(other.step.task.writePaths, s.step.task.writePaths);
        try { const task = this.records.get('Task', id); return !task || overlaps(task.writePaths, s.step.task.writePaths); } catch { return true; }
      });
  }

  // ---- Budget ----

  /** What is left, shared equally between the attempts that remain after `used`. */
  #attemptBudget(s: StepRow, used: number): AttemptBudget {
    const b = s.step.task.budget;
    const left = Math.max(1, b.maxAttempts - used);
    const part = (max: number, spent: number): number => Math.max(0, Math.floor((max - spent) / left));
    return { costMicros: part(b.maxCostMicros, s.spent.costMicros), inputTokens: part(b.maxInputTokens, s.spent.inputTokens), outputTokens: part(b.maxOutputTokens, s.spent.outputTokens), wallMs: part(b.maxWallMs, s.spent.wallMs) };
  }

  /** A ledger that cannot answer covers nothing. */
  #budgetRefusal(request: { taskId: string; currency: string; micros: number }): string | null {
    if (!this.#o.budget) return null;
    try { const answer: unknown = this.#o.budget.refusal(request); return answer === null ? null : typeof answer === 'string' ? answer : 'BUDGET_UNAVAILABLE'; } catch { return 'BUDGET_UNAVAILABLE'; }
  }

  #spend(s: StepRow, used: AttemptBudget): void {
    this.#db.run('UPDATE planner_steps SET spent_cost = spent_cost + ?, spent_input = spent_input + ?, spent_output = spent_output + ?, spent_wall = spent_wall + ? WHERE task_id = ?', [used.costMicros, used.inputTokens, used.outputTokens, used.wallMs, s.taskId]);
  }

  #overBudget(taskId: string): boolean {
    const { spent, step } = this.#step(taskId) as StepRow;
    const b = step.task.budget;
    return spent.costMicros > b.maxCostMicros || spent.inputTokens > b.maxInputTokens || spent.outputTokens > b.maxOutputTokens || spent.wallMs > b.maxWallMs;
  }

  // ---- Storage ----

  #now(): string { return nowUtc(this.#o.clock); }

  #command<T>(work: () => Outcome<T>): Outcome<T> {
    try { return this.#db.transaction(work); } catch (error) {
      if (error instanceof AxalError) return no(error.code, error.message, error.retryable);
      throw error;
    }
  }

  /** Only a success is remembered. A refused request can be sent again and is judged again. */
  #once<T>(operation: string, input: { requestId: string }, work: () => Outcome<T>, stale: (value: T) => ReturnType<typeof no> | null = () => null): Outcome<T> {
    return this.#command(() => {
      const digest = digestOf({ operation, input: JSON.parse(JSON.stringify(input)) as unknown });
      const before = this.#db.get('SELECT input_digest, result FROM planner_requests WHERE request_id = ?', [input.requestId]);
      if (before) {
        if (before['input_digest'] !== digest) return no('IDEMPOTENCY_CONFLICT', 'this request id was used for something else');
        const value = JSON.parse(String(before['result'])) as T;
        return stale(value) ?? ok(value);
      }
      const outcome = work();
      if (outcome.ok) this.#db.run('INSERT INTO planner_requests VALUES (?, ?, ?)', [input.requestId, digest, JSON.stringify(outcome.value)]);
      return outcome;
    });
  }

  /** The step, or undefined when its plan is damaged. Only for work that must go on for the other plans. */
  #readable(taskId: string): StepRow | undefined {
    try { return this.#step(taskId); } catch { return undefined; }
  }

  #plan(id: string): PlanRow | undefined { return readPlan(this.#db, id); }
  #steps(plan: Plan): StepRow[] { return readSteps(this.#db, plan); }

  #step(taskId: string): StepRow | undefined {
    const planId = this.#db.get('SELECT plan_id FROM planner_steps WHERE task_id = ?', [taskId])?.['plan_id'];
    const row = planId === undefined ? undefined : this.#plan(String(planId));
    return row && this.#steps(row.plan).find((s) => s.taskId === taskId);
  }

  #reviewersOf(s: StepRow): StepRow[] { return this.#steps(s.plan).filter((x) => x.step.role === 'review' && x.step.verifies === s.taskId); }

  #status(s: StepRow): StepStatus { return { key: s.key, taskId: s.taskId, state: s.state, reason: s.reason, attempt: s.attempt, outputDigest: s.outputDigest }; }
}

/** Writers of one plan share one tree, so they share one lease. */
const resourceOf = (s: { plan: Plan; step: PlanStep }): string => (s.step.role === 'write' ? `tree:${s.plan.id}` : `task:${s.step.task.id}`);
const outputId = (s: { taskId: string; outputDigest: string | null }): string => deriveId('art', 'output', s.taskId, s.outputDigest);

// ── Reading only. Shared with the engine, so a diagnosis and the engine agree ──

function readPlan(db: Database, id: string): PlanRow | undefined {
  const row = db.get('SELECT * FROM planner_plans WHERE id = ?', [id]);
  if (!row) return undefined;
  let plan: Plan;
  try { plan = JSON.parse(String(row['body'])) as Plan; } catch { throw new AxalError('STORAGE_CORRUPT', `plan ${id} is not readable`); }
  if (planDigest(plan) !== (row['erased'] ?? plan.digest) || row['digest'] !== plan.digest) throw new AxalError('STORAGE_CORRUPT', `plan ${id} does not match its digest`);
  return { plan, decisionId: row['decision_id'] === null ? null : String(row['decision_id']), cancelled: row['cancelled'] === 1, reauthorizeAfter: String(row['reauthorize_after']) };
}

function readSteps(db: Database, plan: Plan): StepRow[] {
  return db.all('SELECT * FROM planner_steps WHERE plan_id = ? ORDER BY position', [plan.id]).map((r) => {
    const step = plan.steps[Number(r['position'])];
    if (!step || step.task.id !== r['task_id']) throw new AxalError('STORAGE_CORRUPT', `the steps of ${plan.id} do not match the plan`);
    const text = (name: string): string | null => (r[name] === null ? null : String(r[name]));
    return {
      plan, step, key: step.key, taskId: step.task.id, state: r['state'] as TaskState, reason: text('reason'), attempt: Number(r['attempt']), outputDigest: text('output_digest'), receiptId: text('receipt_id'), changedAt: String(r['changed_at']),
      fence: r['fence'] === null ? null : Number(r['fence']), decisionId: text('decision_id'), startedMs: Number(r['started_ms'] ?? 0),
      spent: { costMicros: Number(r['spent_cost']), inputTokens: Number(r['spent_input']), outputTokens: Number(r['spent_output']), wallMs: Number(r['spent_wall']) },
    };
  });
}

const readHalt = (db: Database): string | null => { const row = db.get('SELECT id FROM planner_halts WHERE cleared_by IS NULL'); return row ? String(row['id']) : null; };
const readPlanIds = (db: Database): string[] => db.all('SELECT id FROM planner_plans ORDER BY rowid').map((r) => String(r['id']));
function readPlanState(db: Database, planId: string): TaskState | null {
  const row = readPlan(db, planId);
  const states = row ? readSteps(db, row.plan).map((s) => s.state) : [];
  if (states.length === 0) return null;
  // The state that most needs attention wins.
  for (const state of ['unknown', 'running', 'awaiting_review', 'authorized', 'proposed', 'refused'] as const) if (states.includes(state)) return state;
  return 'complete';
}

export type PlannerInspection = { haltId: string | null; plans: { id: string; state: TaskState | null }[] };
export const plannerSchema = (db: Database): SchemaState => schemaState(db, 'planner', MIGRATIONS);
/** For a diagnosis: needs a current schema and no engine, whose constructor would migrate. Works on a read-only database. */
/** The halt marker is available even when an older planner schema prevents a full inspection. */
export const inspectPlanner = (db: Database, includePlans = true): PlannerInspection => ({
  haltId: readHalt(db), plans: includePlans ? readPlanIds(db).map((id) => ({ id, state: readPlanState(db, id) })) : [],
});

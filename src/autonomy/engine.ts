import { AxalError, canonicalize, deriveId, digestOf, nowUtc, parseUtc, type Clock, type Database, type Decision, type Migration, type Row, type Sha256Digest } from '#shared';
import { autonomyProblems, loadAutonomyPolicy, type Attestation, type AutonomyAction, type AutonomyBinding, type AutonomyPolicy, type AutonomyUse, type PolicyEngine, type Purpose } from '../../security/index.ts';
import { contentDigest, isFileName, type Files, type VersionedStore } from './store.ts';
import { parse, REQUIRED, type Activation, type Effect, type Environment, type Operation, type RollbackDrill, type TaskClass } from './types.ts';

/** Does the work and returns files. It gets no path, so the engine alone writes. What it claims is checked, never believed. */
export interface Builder { build(operation: Operation, signal: AbortSignal): Promise<{ files: Files; claimed: 'passed' | 'failed'; costMicros: number | null }> }
/** Written and run by somebody other than the builder. */
export interface Checker {
  /** What holds at this moment. A difference from the approved operation stops it. */
  current(operation: Operation): { toolDigest: Sha256Digest; modelDigest: Sha256Digest | null; sourceSha: string; inputs: Record<string, Sha256Digest> };
  /** Codes of the conditions that the files on disk do not meet. */
  verify(operation: Operation, files: Files, signal: AbortSignal): Promise<string[]>;
}
export type AutonomyOptions = {
  db: Database; clock: Clock; security: PolicyEngine; store: VersionedStore; environment: Environment;
  procedures: Partial<Record<Effect, { builder: Builder; checker: Checker }>>;
  /** How often a running operation asks whether it is still allowed. */
  recheckMs?: number;
  /**
   * For tests and drills with a synthetic class: every condition is checked, but not the switch that keeps autonomy off.
   * The policy in force has no way to turn that switch on, so without this nothing is activated and nothing runs.
   */
  rehearsal?: boolean;
};
/** What a person signed: the binding that they saw, and their decision. */
export type Approval = { binding: AutonomyBinding; decisionId: string };
/** What the approver chooses. All other fields of a binding follow from the record. */
export type BindingTerms = { taskId: string; sourceSha: string } | { notBefore: string; expiresAt: string };

export type RunState = 'queued' | 'running' | 'applying' | 'verified' | 'refused' | 'cancelled' | 'rolled_back' | 'unknown';
export type Run = { id: string; state: RunState; code: string | null; operation: Operation; approval: Approval; previous: Sha256Digest | null; next: Sha256Digest | null };
export type Result<T> = { ok: true; value: T } | { ok: false; code: string };
export type Readiness = {
  classDigest: Sha256Digest; environment: Environment; ready: boolean; missing: string[]; gradedCases: number; rollbackDrills: number;
  /** What a person approves. It changes with every new piece of evidence. */
  digest: Sha256Digest;
};
type EventKind = 'class' | 'shadow' | 'grade' | 'drill' | 'activation' | 'suspension' | 'incident';
type Stored = { sequence: number; kind: EventKind; classDigest: string; subject: string; at: string; body: any };

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'autonomy', sql: `
  CREATE TABLE autonomy_events (sequence INTEGER PRIMARY KEY, kind TEXT NOT NULL, class_id TEXT NOT NULL, class_digest TEXT NOT NULL, subject TEXT NOT NULL, environment TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (kind, subject, environment)) STRICT;
  CREATE INDEX autonomy_events_class ON autonomy_events (class_id, kind);
  CREATE TRIGGER autonomy_events_no_update BEFORE UPDATE ON autonomy_events BEGIN SELECT RAISE(ABORT, 'the register is append-only'); END;
  CREATE TRIGGER autonomy_events_no_delete BEFORE DELETE ON autonomy_events BEGIN SELECT RAISE(ABORT, 'the register is append-only'); END;
  CREATE TABLE autonomy_runs (id TEXT PRIMARY KEY, class_digest TEXT NOT NULL, target TEXT NOT NULL, operation TEXT NOT NULL, decision_id TEXT NOT NULL UNIQUE, activation_id TEXT NOT NULL, state TEXT NOT NULL, code TEXT, previous TEXT, next TEXT) STRICT;
  CREATE TABLE autonomy_approved (target TEXT PRIMARY KEY, digest TEXT NOT NULL) STRICT;
` }, { id: 2, name: 'autonomy bindings', sql: "ALTER TABLE autonomy_runs ADD COLUMN binding TEXT NOT NULL DEFAULT 'null'" }, { id: 3, name: 'autonomy cancellations', sql: `
  CREATE TABLE autonomy_cancellations (run_id TEXT PRIMARY KEY REFERENCES autonomy_runs(id), at TEXT NOT NULL) STRICT;
` }];
/** Applies to every class. */
const ALL = '*';
const bySubject = (a: Stored, b: Stored): number => a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0;
const OPEN: readonly RunState[] = ['running', 'applying', 'unknown'];
/** Ends a run with a code. `incident` says that the class did something wrong, not that somebody stopped it. */
class Halt extends Error {
  readonly code: string; readonly incident: boolean;
  constructor(code: string, incident: boolean) { super(code); this.code = code; this.incident = incident; }
}
const failure = (code: string): never => { throw new Halt(code, true); };
const withdrawn = (code: string): never => { throw new Halt(code, false); };
const no = (code: string): { ok: false; code: string } => ({ ok: false, code });

/**
 * Lets a registered agent do one reversible local job after a person approved that exact job. It starts switched off.
 * A class needs graded shadow cases, rehearsed rollbacks and a signed activation that ends by itself. Every check is
 * made again right before the effect, and anything unclear refuses.
 */
export class AutonomyEngine {
  readonly #o: AutonomyOptions;
  readonly #running = new Map<string, { stop: AbortController; done: Promise<unknown> }>();
  readonly #policy: AutonomyPolicy = loadAutonomyPolicy();
  constructor(options: AutonomyOptions) {
    if (options.rehearsal && options.environment !== 'synthetic') throw new AxalError('REHEARSAL_NOT_SYNTHETIC', 'only synthetic work can be rehearsed');
    this.#o = options;
    options.db.migrate('autonomy', MIGRATIONS);
  }

  /** Adds a class or a newer version of one. It grants nothing. */
  register(value: unknown): Sha256Digest {
    const c = parse('TaskClass', value);
    const digest = digestOf(c);
    return this.#o.db.transaction(() => {
      const known = this.#events('class', c.id);
      if (known.some((k) => k.classDigest === digest)) return digest;
      if (known.some((k) => k.body.version >= c.version)) throw new AxalError('CLASS_CONFLICT', 'a changed class needs a higher version');
      this.#record('class', c.id, digest, digest, c);
      return digest;
    });
  }

  /** Does the work without writing it, and records what would have happened. The prediction is stored before anybody grades it. */
  async shadow(value: unknown): Promise<Result<{ caseId: string }>> {
    const op = parse('Operation', value);
    const known = this.#class(op.classDigest);
    if (!known) return no('CLASS_UNKNOWN');
    const wrong = this.#operationRefusal(op, known);
    if (wrong) return no(wrong);
    const caseId = deriveId('art', 'shadow', digestOf(op));
    if (this.#one('shadow', caseId)) return { ok: true, value: { caseId } };
    const key = `shadow:${caseId}`;
    if (this.#running.has(key)) return no('ALREADY_RUNNING');
    return this.#guarded(key, known, () => null, async (signal) => {
      let code: string | null = null;
      try {
        const files = await this.#build(op, known, signal, () => {});
        await this.#verify(op, files, signal);
      } catch (error) {
        if (!(error instanceof Halt)) throw error;
        if (!error.incident) return no(error.code);
        code = error.code;
      }
      this.#o.db.transaction(() => {
        this.#record('shadow', known.id, op.classDigest, caseId, { operation: op, code });
        if (code) this.#incident(known, op.classDigest, code, caseId);
      });
      return { ok: true, value: { caseId } };
    });
  }

  /** What the grader may see: the class and the question, not the prediction. */
  openCases(classDigest: Sha256Digest): { caseId: string; taskId: string; sourceSha: string }[] {
    const c = this.#class(classDigest);
    if (!c) return [];
    const graded = new Set(this.#events('grade', c.id).map((g) => g.subject));
    return this.#events('shadow', c.id).filter((s) => s.classDigest === classDigest && !graded.has(s.subject)).map((s) => ({ caseId: s.subject, taskId: s.body.operation.taskId, sourceSha: s.body.operation.sourceSha }));
  }

  /** Records what an independent person or reviewer would have done. A difference counts against the class. */
  grade(value: unknown, attestation: Attestation): Result<{ agreed: boolean }> {
    const g = parse('Grade', value);
    return this.#o.db.transaction(() => {
      const shadow = this.#one('shadow', g.caseId);
      const c = shadow && this.#class(shadow.classDigest);
      if (!shadow || !c) return no('CASE_UNKNOWN');
      if (g.suiteDigest !== c.suiteDigest) return no('SUITE_CHANGED');
      const refused = this.#signerRefusal(c, g.graderId, ['review', 'approve'], 'review', digestOf(g), attestation) ?? (g.project === this.#o.security.project ? null : 'PROJECT_MISMATCH');
      if (refused) return no(refused);
      if (this.#one('grade', g.caseId)) return no('ALREADY_GRADED');
      const op = shadow.body.operation as Operation;
      const agreed = g.action !== null && digestOf(g.action) === digestOf({ target: op.target, inputs: op.inputs });
      this.#record('grade', c.id, shadow.classDigest, g.caseId, { grade: g, attestation, agreed });
      if (!agreed) this.#incident(c, shadow.classDigest, 'SHADOW_DISAGREED', g.caseId);
      return { ok: true, value: { agreed } };
    });
  }

  recordDrill(value: unknown, attestation: Attestation): Result<null> {
    const d = parse('RollbackDrill', value);
    return this.#o.db.transaction(() => {
      const c = this.#class(d.classDigest);
      if (!c) return no('CLASS_UNKNOWN');
      const refused = this.#signerRefusal(c, d.operatorId, ['test', 'review', 'approve'], 'receipt', digestOf(d), attestation) ?? (d.project === this.#o.security.project ? null : 'PROJECT_MISMATCH');
      if (refused) return no(refused);
      const id = deriveId('art', 'drill', d.classDigest, d.trial);
      if (this.#one('drill', id)) return no('DRILL_REPEATED');
      this.#record('drill', c.id, d.classDigest, id, { drill: d, attestation });
      if (!d.restored) this.#incident(c, d.classDigest, 'DRILL_FAILED', id);
      else if (c.recoveryTargetMs !== null && d.recoveryMs > c.recoveryTargetMs) this.#incident(c, d.classDigest, 'RECOVERY_TOO_SLOW', id);
      return { ok: true, value: null };
    });
  }

  /** Whether the evidence allows a person to activate this exact class. It never activates anything itself. */
  readiness(classDigest: Sha256Digest): Readiness {
    const c = this.#class(classDigest);
    // An incident voids all evidence before it.
    const since = c ? this.#events('incident', c.id).at(-1)?.sequence ?? 0 : 0;
    const mine = (kind: EventKind): Stored[] => (c ? this.#events(kind, c.id).filter((e) => e.classDigest === classDigest && e.sequence > since) : []);
    // The same question asked fifty times is one case.
    const shadows = new Map(mine('shadow').map((s) => { const { target, inputs, sourceSha } = s.body.operation as Operation; return [s.subject, digestOf({ target, inputs, sourceSha })]; }));
    const cases: Stored[] = [], drills: Stored[] = [];
    if (c) {
      const distinct = new Map<string, Stored>();
      for (const g of mine('grade').sort(bySubject)) {
        const shadow = shadows.get(g.subject);
        if (shadow === undefined || g.body.agreed !== true || distinct.has(shadow)) continue;
        const { grade, attestation } = g.body;
        if (!this.#signerRefusal(c, grade.graderId, ['review', 'approve'], 'review', digestOf(grade), attestation)) distinct.set(shadow, g);
      }
      cases.push(...distinct.values());
      for (const entry of mine('drill').sort(bySubject)) {
        const { drill, attestation } = entry.body as { drill: RollbackDrill; attestation: Attestation };
        if (drill.restored && c.recoveryTargetMs !== null && drill.recoveryMs <= c.recoveryTargetMs && !this.#signerRefusal(c, drill.operatorId, ['test', 'review', 'approve'], 'receipt', digestOf(drill), attestation)) drills.push(entry);
      }
    }
    const missing: string[] = [];
    if (!c) missing.push('CLASS_UNKNOWN'); else if (this.#superseded(c)) missing.push('CLASS_SUPERSEDED');
    if (cases.length < REQUIRED.cases) missing.push('SHADOW_CASES_MISSING');
    if (drills.length < REQUIRED.drills) missing.push('ROLLBACK_DRILLS_MISSING');
    if (c?.recoveryTargetMs === null) missing.push('RECOVERY_TARGET_NOT_AGREED');
    const body = { classDigest, environment: this.#o.environment, ready: missing.length === 0, missing, gradedCases: cases.length, rollbackDrills: drills.length };
    return { ...body, digest: digestOf({ ...body, policy: this.#o.security.policy.digest, evidence: [...cases, ...drills].map((e) => [e.kind, e.subject]) }) };
  }

  /**
   * What a person has to approve for this activation or operation. The decision names `autonomySubject` of the result.
   * An activation takes its times and uses from the record. A single operation gets its times from the approver.
   */
  binding(record: Activation | Operation, terms: BindingTerms): AutonomyBinding {
    const c = this.#class(record.classDigest) ?? raise('CLASS_UNKNOWN', 'there is no such class');
    const { security } = this.#o;
    const same = { schemaVersion: 'axal.autonomy-binding/1' as const, policyVersion: security.policy.version, autonomyVersion: this.#policy.version };
    if ('target' in record) {
      if (!('notBefore' in terms)) throw new AxalError('RECORD_INVALID', 'an operation needs the times of its approval');
      const { uses: _uses, ...use } = this.#runUse(record, c);
      return { ...same, project: record.project, ...use, maxUses: 1, notBefore: terms.notBefore, expiresAt: terms.expiresAt };
    }
    if (!('taskId' in terms)) throw new AxalError('RECORD_INVALID', 'an activation needs the task and the commit that it was decided on');
    const { uses: _uses, ...use } = this.#activationUse(record, c, terms, 0);
    return { ...same, project: record.project, ...use, maxUses: record.maxUses, notBefore: record.notBefore, expiresAt: record.expiresAt };
  }

  /** Switches a class on. A person must have signed the binding of exactly this activation. */
  activate(value: unknown, approval: Approval): Result<{ activationId: string }> {
    const a = parse('Activation', value);
    return this.#o.db.transaction(() => {
      const c = this.#class(a.classDigest);
      if (!c) return no('CLASS_UNKNOWN');
      const evidence = this.readiness(a.classDigest);
      if (!evidence.ready) return no(evidence.missing[0]!);
      if (a.evidenceDigest !== evidence.digest) return no('EVIDENCE_CHANGED');
      if (parseUtc(a.expiresAt) - this.#o.clock.nowMs() > this.#o.security.policy.limits.maxGrantMs) return no('ACTIVATION_TOO_LONG');
      const refused = this.#approvalRefusal(this.#activationUse(a, c, approval.binding, 0), approval, c);
      if (refused) return no(refused);
      const id = deriveId('art', 'activation', digestOf(a));
      if (this.#one('activation', id)) return no('ACTIVATION_REPEATED');
      this.#record('activation', c.id, a.classDigest, id, { activation: a, approval });
      return { ok: true, value: { activationId: id } };
    });
  }

  /** Accepts one approved operation. The same delivery twice is one run, and a decision works for one run only. */
  enqueue(value: unknown, approval: Approval): Result<{ runId: string; duplicate: boolean }> {
    const op = parse('Operation', value);
    const { decisionId, binding } = approval;
    return this.#o.db.transaction(() => {
      const runId = deriveId('run', digestOf(op), decisionId);
      if (this.#o.db.get('SELECT id FROM autonomy_runs WHERE id = ?', [runId])) return { ok: true, value: { runId, duplicate: true } };
      if (this.#o.db.get('SELECT id FROM autonomy_runs WHERE decision_id = ?', [decisionId])) return no('DECISION_USED');
      const gate = this.#gate(op, approval, null);
      if (!gate.ok) return gate;
      this.#o.db.run('INSERT INTO autonomy_runs (id, class_digest, target, operation, decision_id, activation_id, state, binding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [runId, op.classDigest, op.target, canonicalize(op), decisionId, gate.value, 'queued', canonicalize(binding)]);
      return { ok: true, value: { runId, duplicate: false } };
    });
  }

  run(runId: string): Run | null {
    const row = this.#o.db.get('SELECT * FROM autonomy_runs WHERE id = ?', [runId]);
    return row ? runOf(row) : null;
  }

  /** Does one queued run. The answer is the state on disk, not what the builder said. */
  async execute(runId: string): Promise<Run> {
    const { db, store, security } = this.#o;
    const start = db.transaction((): { run: Run; c: TaskClass; previous: Sha256Digest | null } | null => {
      const run = this.run(runId) ?? raise('RUN_UNKNOWN', 'there is no such run');
      if (run.state !== 'queued') return null;
      const gate = this.#gate(run.operation, run.approval, runId);
      if (!gate.ok) { this.#move(run, 'queued', 'refused', gate.code); return null; }
      if (db.get(`SELECT id FROM autonomy_runs WHERE target = ? AND state IN (${OPEN.map(() => '?').join()})`, [run.operation.target, ...OPEN])) throw new AxalError('TARGET_BUSY', 'another run of this target is open. Recover it first', { retryable: true });
      const c = this.#class(run.operation.classDigest)!;
      const previous = this.#approved(run.operation.target);
      if (store.current(run.operation.target) !== previous) { this.#move(run, 'queued', 'refused', 'DRIFT'); this.#incident(c, run.operation.classDigest, 'DRIFT', runId); return null; }
      if (security.budget.reserve({ key: runId, taskId: run.operation.taskId, currency: 'USD', micros: c.maxCostMicros }).ok !== true) { this.#move(run, 'queued', 'refused', 'BUDGET_EXHAUSTED'); return null; }
      this.#move(run, 'queued', 'running', null, { previous });
      return { run, c, previous };
    });
    if (!start) return this.run(runId)!;
    const { run, c, previous } = start;
    const { operation: op } = run;
    const allowed = (): string | null => { const g = this.#gate(op, run.approval, runId); return g.ok ? null : g.code; };
    const recheck = (): void => { const code = allowed(); if (code) withdrawn(code); };
    let cost: number | null = null;
    let state: RunState = 'running';
    return this.#guarded(runId, c, allowed, async (signal) => {
      let end: Halt | null = null;
      try {
        const files = await this.#build(op, c, signal, (micros) => { cost = micros; });
        recheck();
        if (signal.aborted) throw stopped(signal);
        const next = store.stage(op.target, files);
        db.transaction(() => {
          recheck();
          if (signal.aborted) throw stopped(signal);
          if (store.current(op.target) !== previous) failure('DRIFT');
          this.#move(run, 'running', 'applying', null, { previous, next });
        });
        state = 'applying';
        // A second step, so that a crash in between is known as `applying`. By now another process may have undone this run.
        db.transaction(() => {
          this.#own(run, 'applying');
          recheck();
          if (signal.aborted) throw stopped(signal);
          if (store.current(op.target) !== previous) failure('DRIFT');
          store.point(op.target, next);
        });
        await this.#verify(op, store.read(op.target, next) ?? failure('POSTCONDITION_FAILED'), signal);
        db.transaction(() => {
          recheck();
          if (signal.aborted) throw stopped(signal);
          if (store.current(op.target) !== next) failure('DRIFT');
          this.#move(run, 'applying', 'verified', null, { previous, next });
          db.run('INSERT INTO autonomy_approved VALUES (?, ?) ON CONFLICT (target) DO UPDATE SET digest = excluded.digest', [op.target, next]);
        });
      } catch (error) {
        end = error instanceof Halt ? error : new Halt(error instanceof AxalError ? error.code : 'BUILD_FAILED', true);
      }
      if (end) this.#undo(run, state, previous, end, c);
      try { security.budget.settle(runId, cost); } catch { /* The reservation stays, so the money counts as spent. */ }
      return this.run(runId)!;
    });
  }

  /** Ends one run. A queued one never starts; a running one is undone first. */
  async cancel(runId: string): Promise<Run | null> {
    this.#o.db.transaction(() => {
      const run = this.run(runId);
      if (run?.state === 'queued') this.#move(run, 'queued', 'cancelled', 'CANCELLED');
      else if (run?.state === 'running' || run?.state === 'applying') this.#o.db.run('INSERT INTO autonomy_cancellations VALUES (?, ?) ON CONFLICT DO NOTHING', [runId, nowUtc(this.#o.clock)]);
    });
    const active = this.#running.get(runId);
    active?.stop.abort('CANCELLED');
    await active?.done;
    return this.run(runId);
  }

  /**
   * The emergency stop. It needs no permission. It ends every activation and approval given so far, also for another
   * process that uses this register, and returns when nothing is running here. Only a new activation starts work again.
   */
  async stop(by: string, reason: string): Promise<void> {
    const at = nowUtc(this.#o.clock);
    this.#record('suspension', ALL, ALL, deriveId('art', 'stop', at, by, this.#count()), { by, code: 'STOPPED', reason: reason.slice(0, 200) });
    const active = [...this.#running.values()];
    for (const a of active) a.stop.abort('STOPPED');
    await Promise.allSettled(active.map((a) => a.done));
  }

  /**
   * After a crash: puts every open target back to its last approved version. What the lost process did is unknown, so its
   * result is never kept, even if it looks complete. Call it before any work, while no other process uses the register.
   */
  recover(): Run[] {
    const open = this.#o.db.all(`SELECT * FROM autonomy_runs WHERE state IN (${OPEN.map(() => '?').join()}) ORDER BY id`, [...OPEN]).map(runOf).filter((r) => !this.#running.has(r.id));
    for (const run of open) {
      const c = this.#class(run.operation.classDigest)!;
      let found: Sha256Digest | null | undefined;
      try { found = this.#o.store.current(run.operation.target); } catch { found = undefined; }
      // Somebody else changed the target. Overwriting that could destroy their work, so a person decides.
      const foreign = found === undefined || (found !== run.previous && (run.state === 'running' || found !== run.next));
      if (foreign) { this.#o.db.transaction(() => { this.#move(run, run.state, 'unknown', 'DRIFT'); this.#incident(c, run.operation.classDigest, 'DRIFT', `${run.id}:${this.#count()}`); }); continue; }
      this.#undo(run, run.state, run.previous, new Halt(this.#cancelled(run.id) ? 'CANCELLED' : 'INTERRUPTED', false), c);
      this.#record('suspension', c.id, run.operation.classDigest, `${run.id}:interrupted:${this.#count()}`, { by: 'recovery', code: 'INTERRUPTED', reason: 'the process ended during a run' });
      try { this.#o.security.budget.settle(run.id, null); } catch { /* The reservation stays. */ }
    }
    return open.map((r) => this.run(r.id)!);
  }

  /** For people and dashboards. `reasons` says what keeps the class off, and is empty only while it is on. */
  status(classDigest: Sha256Digest): { classDigest: Sha256Digest; environment: Environment; active: boolean; reasons: string[]; readiness: Readiness; incidents: { code: string; at: string }[]; escalation: string | null } {
    const c = this.#class(classDigest);
    const readiness = this.readiness(classDigest);
    const activation = c ? this.#activation(classDigest, c) : no('CLASS_UNKNOWN');
    const superseded = c && this.#superseded(c) ? ['CLASS_SUPERSEDED'] : [];
    const reasons = activation.ok ? superseded : [...new Set([activation.code, ...readiness.missing])];
    return { classDigest, environment: this.#o.environment, active: reasons.length === 0, reasons, readiness, incidents: c ? this.#events('incident', c.id).map((e) => ({ code: e.body.code, at: e.at })) : [], escalation: c?.escalation ?? null };
  }

  /** Every condition of one use. Returns the activation that covers it. */
  #gate(op: Operation, approval: Approval, runId: string | null): Result<string> {
    if (runId !== null && this.#cancelled(runId)) return no('CANCELLED');
    const c = this.#class(op.classDigest);
    if (!c) return no('CLASS_UNKNOWN');
    const wrong = this.#operationRefusal(op, c);
    if (wrong) return no(wrong);
    const activation = this.#activation(op.classDigest, c, runId);
    if (!activation.ok) return activation;
    const refused = this.#approvalRefusal(this.#runUse(op, c), approval, c);
    return refused ? no(refused) : { ok: true, value: activation.value.id };
  }

  #operationRefusal(op: Operation, c: TaskClass): string | null {
    const { security } = this.#o;
    if (op.project !== security.project) return 'PROJECT_MISMATCH';
    if (op.policyVersion !== security.policy.version) return 'POLICY_CHANGED';
    if (this.#superseded(c)) return 'CLASS_SUPERSEDED';
    if (!op.target.startsWith(c.scope)) return 'OUT_OF_SCOPE';
    const actor = security.directory.get(c.actorId);
    if (!actor?.active || security.isRevoked('principal', c.actorId)) return 'ACTOR_REVOKED';
    if (security.isRevoked('tool', c.tool.id)) return 'TOOL_REVOKED';
    const checker = this.#o.procedures[c.effect]?.checker;
    if (!checker) return 'PROCEDURE_MISSING';
    let now: ReturnType<Checker['current']>;
    try { now = checker.current(op); } catch { return 'STATE_UNKNOWN'; }
    if (now.toolDigest !== c.tool.digest) return 'TOOL_CHANGED';
    if (now.modelDigest !== (c.model?.digest ?? null)) return 'MODEL_CHANGED';
    if (now.sourceSha !== op.sourceSha) return 'SOURCE_CHANGED';
    return digestOf(now.inputs) === digestOf(op.inputs) ? null : 'INPUT_CHANGED';
  }

  #activation(classDigest: Sha256Digest, c: TaskClass, runId: string | null = null): Result<{ id: string }> {
    const last = this.#events('activation', c.id).filter((e) => e.classDigest === classDigest).at(-1);
    if (!last) return no('NOT_ACTIVATED');
    const { activation: a, approval } = last.body as { activation: Activation; approval: Approval };
    if (this.#events('incident', c.id).some((e) => e.sequence > last.sequence)) return no('REQUALIFICATION_REQUIRED');
    const now = nowUtc(this.#o.clock);
    if (now < a.notBefore) return no('ACTIVATION_NOT_YET_VALID');
    if (now >= a.expiresAt) return no('ACTIVATION_EXPIRED');
    const uses = Number(this.#o.db.get('SELECT count(*) AS n FROM autonomy_runs WHERE activation_id = ? AND id IS NOT ?', [last.subject, runId])?.['n']);
    if (uses >= a.maxUses) return no('ACTIVATION_EXHAUSTED');
    const refused = this.#approvalRefusal(this.#activationUse(a, c, approval.binding, uses), approval, c);
    if (refused) return no(refused);
    const evidence = this.readiness(classDigest);
    return evidence.ready && evidence.digest === a.evidenceDigest ? { ok: true, value: { id: last.subject } } : no('REQUALIFICATION_REQUIRED');
  }

  /** What is about to happen, from this engine's own records. An approval must have named exactly this. */
  #runUse(op: Operation, c: TaskClass): AutonomyUse { return { ...this.#use('autonomy.run', c, op), resource: op.target, taskId: op.taskId, sourceSha: op.sourceSha, uses: 0 }; }
  #activationUse(a: Activation, c: TaskClass, terms: { taskId: string; sourceSha: string } | null, uses: number): AutonomyUse { return { ...this.#use('autonomy.activate', c, a), resource: c.scope.slice(0, -1), taskId: terms?.taskId ?? '', sourceSha: terms?.sourceSha ?? '', uses }; }
  #use(action: AutonomyAction, c: TaskClass, record: Activation | Operation) { return { action, environment: this.#o.environment, subjectDigest: digestOf(record), actorId: c.actorId }; }

  /** The policy judges the approval and says every time whether autonomy is on at all. This adds the emergency stop. */
  #approvalRefusal(use: AutonomyUse, { binding, decisionId }: Approval, c: TaskClass): string | null {
    const { security, clock } = this.#o;
    const problems = autonomyProblems({ engine: security, policy: this.#policy, clock }, use, binding, decisionId).filter((p) => !(this.#o.rehearsal && p === 'AUTONOMY_DISABLED'));
    if (problems.length) return problems[0]!;
    const found = security.usableDecision(decisionId);
    return found.ok ? (this.#suspended(c, found.decision) ? 'STOPPED' : null) : found.code;
  }

  /** A stop ends everything decided up to that moment. */
  #suspended(c: TaskClass, decision: Decision): boolean {
    return [ALL, c.id].some((id) => this.#events('suspension', id).some((e) => decision.createdAt <= e.at));
  }
  #sameController(c: TaskClass, principalId: string): boolean {
    const [a, b] = [this.#o.security.directory.get(c.actorId), this.#o.security.directory.get(principalId)];
    return !a || !b || a.controller === b.controller;
  }
  #signerRefusal(c: TaskClass, principalId: string, roles: readonly string[], purpose: Purpose, digest: string, attestation: Attestation): string | null {
    const { security } = this.#o;
    const refusal = security.signatureRefusal(attestation, { purpose, digest, principalId });
    if (refusal) return refusal;
    if (!security.directory.get(principalId)?.roles.some((r) => roles.includes(r))) return 'ROLE_NOT_PERMITTED';
    return this.#sameController(c, principalId) ? 'NOT_INDEPENDENT' : null;
  }

  async #build(op: Operation, c: TaskClass, signal: AbortSignal, cost: (micros: number | null) => void): Promise<Files> {
    const { builder } = this.#o.procedures[c.effect]!;
    const built = await stoppable(() => builder.build(structuredClone(op), signal), signal, 'BUILD_FAILED');
    const files: [string, string][] = Object.entries(built.files);
    cost(Number.isSafeInteger(built.costMicros) && built.costMicros! >= 0 ? built.costMicros : null);
    if (built.claimed !== 'passed') failure('BUILD_FAILED');
    if (files.length === 0 || files.some(([path, text]) => typeof text !== 'string' || !isFileName(path)) || files.length > c.maxFiles || files.reduce((n, [, text]) => n + Buffer.byteLength(text), 0) > c.maxBytes) failure('FORBIDDEN_EFFECT');
    if (built.costMicros !== null && built.costMicros > c.maxCostMicros) failure('COST_EXCEEDED');
    return Object.fromEntries(files);
  }
  /** The builder already said that it passed, so a failed check means that it was wrong about its own work. */
  async #verify(op: Operation, files: Files, signal: AbortSignal): Promise<void> {
    const c = this.#class(op.classDigest)!;
    const before = contentDigest(files);
    const codes = await stoppable(() => this.#o.procedures[c.effect]!.checker.verify(structuredClone(op), Object.freeze({ ...files }), signal), signal, 'CHECK_FAILED');
    if (!Array.isArray(codes) || codes.length || contentDigest(files) !== before) failure('FABRICATED_PASS');
  }

  /** One place for the time limit, the stop signal and the regular question whether this is still allowed. */
  #guarded<T>(key: string, c: TaskClass, allowed: () => string | null, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const stop = new AbortController();
    const limit = setTimeout(() => stop.abort('TIMEOUT'), c.maxWallMs);
    const poll = setInterval(() => { let code: string | null; try { code = allowed(); } catch { code = 'STATE_UNKNOWN'; } if (code) stop.abort(code); }, this.#o.recheckMs ?? 250);
    const done = work(stop.signal).finally(() => { clearTimeout(limit); clearInterval(poll); this.#running.delete(key); });
    this.#running.set(key, { stop, done });
    return done;
  }

  #undo(run: Run, from: RunState, previous: Sha256Digest | null, end: Halt, c: TaskClass): void {
    const { db, store } = this.#o;
    const { target, classDigest } = run.operation;
    let state: RunState = end.incident || end.code === 'INTERRUPTED' ? 'rolled_back' : 'cancelled';
    let { code, incident } = end;
    db.transaction(() => {
      // Another process recovered this run. The target may hold newer work by now, so it is not touched.
      const journal = this.run(run.id);
      if (!journal || journal.state !== from) return;
      try {
        const current = store.current(target);
        if (current !== previous && (from === 'running' || current !== journal.next)) {
          state = 'unknown'; code = 'DRIFT'; incident = true;
        } else {
          if (previous !== null && !store.read(target, previous)) throw new Error('the approved version is unreadable');
          if (current !== previous) store.point(target, previous);
          if (store.current(target) !== previous) throw new Error('not restored');
        }
      } catch { state = 'unknown'; code = 'ROLLBACK_FAILED'; incident = true; }
      this.#move(run, from, state, code);
      if (incident) this.#incident(c, classDigest, code, `${run.id}:${this.#count()}`);
    });
  }

  #own(run: Run, state: RunState): void { if (this.run(run.id)?.state !== state) throw new Halt('RUN_CONFLICT', false); }
  /** Moves a run only from the state that the caller saw. */
  #move(run: Run, from: RunState, to: RunState, code: string | null, versions?: { previous: Sha256Digest | null; next?: Sha256Digest }): void {
    const { changes } = versions
      ? this.#o.db.run('UPDATE autonomy_runs SET state = ?, code = ?, previous = ?, next = ? WHERE id = ? AND state = ?', [to, code, versions.previous, versions.next ?? null, run.id, from])
      : this.#o.db.run('UPDATE autonomy_runs SET state = ?, code = ? WHERE id = ? AND state = ?', [to, code, run.id, from]);
    if (changes !== 1) throw new Halt('RUN_CONFLICT', false);
  }

  #cancelled(id: string): boolean { return !!this.#o.db.get('SELECT 1 FROM autonomy_cancellations WHERE run_id = ?', [id]); }
  #approved(target: string): Sha256Digest | null { return (this.#o.db.get('SELECT digest FROM autonomy_approved WHERE target = ?', [target])?.['digest'] ?? null) as Sha256Digest | null; }
  #superseded(c: TaskClass): boolean { return this.#events('class', c.id).some((e) => e.body.version > c.version); }
  #class(digest: string): TaskClass | null {
    const row = this.#o.db.get("SELECT body FROM autonomy_events WHERE kind = 'class' AND class_digest = ?", [digest]);
    return row ? JSON.parse(String(row['body'])) as TaskClass : null;
  }
  #incident(c: TaskClass, classDigest: string, code: string, subject: string): void { this.#record('incident', c.id, classDigest, subject, { code }); }
  #record(kind: EventKind, classId: string, classDigest: string, subject: string, body: unknown): void {
    this.#o.db.run('INSERT INTO autonomy_events (kind, class_id, class_digest, subject, environment, at, body) VALUES (?, ?, ?, ?, ?, ?, ?)', [kind, classId, classDigest, subject, this.#o.environment, nowUtc(this.#o.clock), canonicalize(body)]);
  }
  #count(): number { return Number(this.#o.db.get('SELECT coalesce(max(sequence), 0) AS n FROM autonomy_events')?.['n']); }
  /** Stops, incidents and classes count whoever recorded them. Evidence and activations count in their own environment only. */
  #events(kind: EventKind, classId: string): Stored[] {
    const shared = kind === 'class' || kind === 'suspension' || kind === 'incident' ? 1 : 0;
    return this.#o.db.all('SELECT * FROM autonomy_events WHERE kind = ? AND class_id = ? AND (environment = ? OR ? = 1) ORDER BY sequence', [kind, classId, this.#o.environment, shared]).map(storedOf);
  }
  #one(kind: EventKind, subject: string): Stored | null {
    const row = this.#o.db.get('SELECT * FROM autonomy_events WHERE kind = ? AND subject = ? AND environment = ?', [kind, subject, this.#o.environment]);
    return row ? storedOf(row) : null;
  }
}

const raise = (code: string, message: string): never => { throw new AxalError(code, message); };
const storedOf = (r: Row): Stored => ({ sequence: Number(r['sequence']), kind: r['kind'] as EventKind, classDigest: String(r['class_digest']), subject: String(r['subject']), at: String(r['at']), body: JSON.parse(String(r['body'])) });
const runOf = (r: Row): Run => ({ id: String(r['id']), state: r['state'] as RunState, code: r['code'] as string | null, operation: JSON.parse(String(r['operation'])) as Operation, approval: { decisionId: String(r['decision_id']), binding: JSON.parse(String(r['binding'])) as AutonomyBinding }, previous: r['previous'] as Sha256Digest | null, next: r['next'] as Sha256Digest | null });

/** Running out of time is the fault of the class. Every other stop comes from outside. */
const stopped = (signal: AbortSignal): Halt => new Halt(String(signal.reason), signal.reason === 'TIMEOUT');

/** Stops waiting at once when the signal fires, even if the work ignores it. A late result is dropped. */
function stoppable<T>(work: () => Promise<T>, signal: AbortSignal, code: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => { reject(stopped(signal)); };
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve().then(work).then(resolve, () => { reject(new Halt(code, true)); }).finally(() => { signal.removeEventListener('abort', stop); });
  });
}

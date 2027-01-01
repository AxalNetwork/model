import { AxalError, deriveId, digestOf, nowUtc, parseUtc, toUtc, type Clock, type Database, type Decision, type Migration } from '#shared';
import { refusalOf, type Rules } from '../../../src/coordination/index.ts';
import type { MockExecutor, Plan, Step, Target } from './contract.ts';
import { dispatchBlockers } from './boundary.ts';
import { assertPlan, deriveSteps } from './plan.ts';
import { stateDigest } from './state.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'operations', sql: `
  CREATE TABLE cf_operations (id TEXT PRIMARY KEY, target TEXT NOT NULL, digest TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, decision TEXT, created_at TEXT NOT NULL, finished_at TEXT) STRICT;
  CREATE TABLE cf_steps (operation TEXT NOT NULL REFERENCES cf_operations(id), seq INTEGER NOT NULL, direction TEXT NOT NULL CHECK (direction IN ('do','undo')), state TEXT NOT NULL CHECK (state IN ('sent','done','refused','not_applied','unknown')), sent_at TEXT NOT NULL, code TEXT, PRIMARY KEY (operation, seq, direction)) STRICT;
  CREATE TABLE cf_locks (target TEXT PRIMARY KEY, operation TEXT NOT NULL, holder TEXT NOT NULL, fence INTEGER NOT NULL, until TEXT NOT NULL) STRICT;
  CREATE TABLE cf_stop (only INTEGER PRIMARY KEY CHECK (only = 1), stopped INTEGER NOT NULL, at TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
` }, { id: 2, name: 'cancel-and-scope', sql: `
  CREATE TABLE cf_cancelled (operation TEXT PRIMARY KEY REFERENCES cf_operations(id), at TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
  CREATE TABLE cf_operation_scope (operation TEXT PRIMARY KEY REFERENCES cf_operations(id), scope TEXT NOT NULL) STRICT;
` }, { id: 3, name: 'objections', sql: 'CREATE TABLE cf_objections (plan TEXT PRIMARY KEY, decision TEXT NOT NULL, at TEXT NOT NULL) STRICT;' }];
/** A person reads a plan soon after it was made, or gets a new one. */
export const PLAN_MAX_AGE_MS = 86_400_000;

/**
 * succeeded     every step and every postcondition was read back
 * recovered     something failed, and the old state was read back
 * refused       nothing was sent
 * unknown       the service did not say whether a step happened. another `run` finds out by reading
 * needs_person  the state is not one this plan can explain. Nothing more is sent
 */
export type OperationState = 'approved' | 'running' | 'succeeded' | 'recovered' | 'refused' | 'unknown' | 'needs_person';
export type OperationResult = { id: string; state: OperationState; reason: string | null; steps: { seq: number; direction: 'do' | 'undo'; action: Step['action']; state: string; code: string | null }[]; applied: number; /** When the operation ended, as this engine wrote it down. */ finishedAt: string | null };
/** One more look after the end. It sends nothing. */
export type Recheck = { operation: string; /** Why the approval no longer holds. Null while it does. That it ran out after the change is no reason, and neither is a stop. */ decision: string | null; state: 'as_planned' | 'changed' | 'unreadable' | 'not_finished'; readAt: string };
const FINAL = new Set<OperationState>(['succeeded', 'recovered', 'refused', 'needs_person']);

export type EngineOptions = {
  db: Database; port: MockExecutor; rules: Rules; clock: Clock;
  /** Names this process. Two engines on one database must have different names. */
  holder: string;
  /** Asked before every step, like the approval. */
  scopeIsCurrent: () => boolean;
  /** A digest of what the session may do now. With it, an operation runs only under the scope that it was submitted with. */
  scopeRef?: (() => string) | undefined;
  /** How long a change that got no answer may still arrive. */
  settleMs?: number; leaseMs?: number;
};
type Gate = string | null;

/** Runs approved plans against a mock, one at a time for each target. Every change is written down before it is sent. */
export class OperationEngine {
  readonly #o: Required<Omit<EngineOptions, 'scopeRef'>> & Pick<EngineOptions, 'scopeRef'>;
  /** The operations that this process runs now, with the fence that it holds for each. */
  readonly #active = new Map<string, number>();
  constructor(options: EngineOptions) {
    if (options.port.kind !== 'mock') throw new AxalError('LIVE_EXECUTION_DISABLED', 'only a mock executor is allowed');
    this.#o = { settleMs: 120_000, leaseMs: 60_000, ...options };
    this.#o.db.migrate('cloudflare_operations', MIGRATIONS);
  }

  /** Anyone may stop, at any time. An approval from before a stop never counts again. */
  stop(reason: string): void { this.#o.db.run('INSERT OR REPLACE INTO cf_stop VALUES (1, 1, ?, ?)', [nowUtc(this.#o.clock), reason]); }
  /** Lifts the stop. It revives no approval: each plan needs a new one. */
  allow(decision: Decision, project: string): void {
    const stop = this.stopped(project);
    if (!stop) return;
    const refusal = refusalOf(this.#o.rules, decision, stop, 'cloudflare.resume') ?? (decision.actor.type === 'human' ? null : 'HUMAN_REQUIRED');
    if (refusal) throw new AxalError(refusal, 'lifting the stop needs a decision of a person about this stop');
    this.#o.db.run('UPDATE cf_stop SET stopped = 0');
  }
  /** What a decision to lift the stop must name. Null when nothing is stopped. */
  stopped(project: string): { id: string; digest: string; project: string } | null {
    const row = this.#o.db.get('SELECT * FROM cf_stop WHERE stopped = 1');
    if (!row) return null;
    const digest = digestOf({ project, at: row['at'], reason: row['reason'] });
    return { id: deriveId('art', 'cloudflare-stop', digest), digest, project };
  }

  /**
   * Ends one operation. Anyone may do it, at any time, and it cannot be taken back: the change needs a new plan.
   * Nothing more is sent, except the way back from steps that were already made. A finished operation stays as it is.
   */
  cancel(id: string, reason: string): OperationResult {
    if (!FINAL.has(this.#load(id).state)) this.#o.db.run('INSERT INTO cf_cancelled VALUES (?, ?, ?) ON CONFLICT (operation) DO NOTHING', [id, nowUtc(this.#o.clock), reason]);
    return this.result(id);
  }
  /**
   * Takes in the "no" of a person about one plan, before or after somebody approved it. It beats every approval of this
   * plan and cannot be taken back. Before the end of a run it works like a cancellation. After it, no verification passes.
   */
  object(plan: Plan, decision: Decision): void {
    assertPlan(plan);
    if (decision.outcome !== 'denied') throw new AxalError('NOT_AN_OBJECTION', 'only a denial can be recorded here');
    let real = false; try { real = decision.actor.type === 'human' && decision.subject.digest === plan.digest && this.#o.rules.deciders.isAuthentic(decision) === true; } catch { /* stays false */ }
    if (!real) throw new AxalError('NOT_AUTHENTIC', 'this is no answer of a person about this plan');
    this.#o.db.run('INSERT INTO cf_objections VALUES (?, ?, ?) ON CONFLICT (plan) DO NOTHING', [plan.digest, decision.digest, nowUtc(this.#o.clock)]);
  }
  /** Whether somebody took back the approval of an operation, whatever its age. */
  withdrawn(id: string): string | null { const { plan, decision } = this.#load(id); return this.#cancelled(id) ?? this.#takenBack(plan, decision); }
  /** Reads the target once more, for a verification. A success and a recovery each have a state that has to be there. */
  async recheck(id: string): Promise<Recheck> {
    const { plan, state } = this.#load(id);
    const seen = this.#scope(id) === null ? await this.#read(plan.target) : null;
    const now = this.#scope(id) === null ? seen : null;
    const want = state === 'succeeded' ? plan.desired.digest : state === 'recovered' ? plan.previous.digest : null;
    return { operation: id, decision: this.withdrawn(id), state: want === null ? 'not_finished' : now === null ? 'unreadable' : now === want ? 'as_planned' : 'changed', readAt: nowUtc(this.#o.clock) };
  }
  /** What the session may do now, or null when the host does not say or nothing is allowed. */
  scopeNow(): string | null { if (!this.#o.scopeRef || !this.#live()) return null; try { const ref = this.#o.scopeRef(); return typeof ref === 'string' && ref.trim() !== '' ? ref : null; } catch { return null; } }

  /** Takes in a plan with its approval. The same plan twice is one operation. */
  submit(plan: Plan, decision: Decision): OperationResult {
    assertPlan(plan);
    const { db, clock } = this.#o;
    if (plan.execution.mode !== 'mock') throw new AxalError('EXECUTION_DISABLED', plan.execution.reasons.join(', '));
    const never = dispatchBlockers(plan); if (never.length > 0) throw new AxalError('EXECUTION_DISABLED', never.join(', '));
    const gate = this.#gate(plan, decision) ?? this.#aged(plan);
    if (gate) throw new AxalError(gate, 'the plan is not approved');
    const scope = this.scopeNow();
    db.transaction(() => {
      const added = db.run('INSERT INTO cf_operations VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL) ON CONFLICT (id) DO NOTHING', [plan.id, key(plan.target), plan.digest, JSON.stringify(plan), 'approved', JSON.stringify(decision), nowUtc(clock)]).changes;
      if (added === 1 && scope !== null) db.run('INSERT INTO cf_operation_scope VALUES (?, ?)', [plan.id, scope]);
    });
    return this.result(plan.id);
  }

  /** Runs or continues an operation. A finished one is only reported. */
  async run(id: string): Promise<OperationResult> {
    const { plan, state: before } = this.#load(id);
    if (FINAL.has(before)) return this.result(id);
    if (this.#active.has(id)) throw new AxalError('TARGET_BUSY', 'this operation is already running', { retryable: true });
    const fence = this.#lock(plan);
    this.#active.set(id, fence);
    try {
      const { decision, state } = this.#load(id);
      if (FINAL.has(state)) return this.result(id);
      if (state === 'approved') {
        // First look, before anything is sent. Whatever is wrong here costs nothing.
        const gate = this.#gate(plan, decision) ?? this.#aged(plan);
        if (gate) return this.#finish(plan, 'refused', gate);
        let state; try { state = (await this.#o.port.read(plan.target)).state; } catch { return this.#finish(plan, 'refused', 'STATE_UNREADABLE'); }
        if (stateDigest(state) !== plan.previous.digest) return this.#finish(plan, 'refused', 'STALE_STATE');
        // The live state can be the same while the version to go back to is gone. And no step counts that the change does not ask for.
        try { if (digestOf(deriveSteps(plan.change, state)) !== digestOf(plan.steps)) return this.#finish(plan, 'refused', 'STEPS_NOT_FROM_CHANGE'); } catch (error) { return this.#finish(plan, 'refused', error instanceof AxalError ? error.code : 'STATE_UNREADABLE'); }
        this.#write(plan, "UPDATE cf_operations SET state = 'running' WHERE id = ?", [id]);
      }
      return await this.#continue(plan, decision, fence);
    } finally {
      this.#active.delete(id);
      // The row stays, so that the fence only grows. A process that slept through a release cannot match a new one.
      this.#o.db.run('UPDATE cf_locks SET until = ? WHERE target = ? AND fence = ?', [toUtc(0), key(plan.target), fence]);
    }
  }

  result(id: string): OperationResult {
    const { plan, state, reason, finishedAt } = this.#load(id);
    const steps = this.#steps(id).map((s) => ({ seq: s.seq, direction: s.direction, action: this.#stepOf(plan, s.seq, s.direction).action, state: s.state, code: s.code }));
    return { id, state, reason, steps, applied: steps.filter((s) => s.state === 'done').length, finishedAt };
  }

  /** Works from the journal only, so it does not matter whether this process or an earlier one began. */
  async #continue(plan: Plan, decision: Decision, fence: number): Promise<OperationResult> {
    const open = this.#steps(plan.id).find((s) => s.state === 'sent' || s.state === 'unknown');
    if (open) {
      const settled = await this.#settle(plan, open.seq, open.direction, open.sentAt);
      if (settled !== null) return settled;
    }
    const steps = this.#steps(plan.id);
    const failed = steps.some((s) => s.direction === 'undo' || s.state === 'refused' || s.state === 'not_applied');
    if (failed) return this.#undo(plan, fence, this.#reason(plan.id) ?? 'STEP_FAILED');

    for (let seq = steps.filter((s) => s.direction === 'do').length; seq < plan.steps.length; seq += 1) {
      const gate = this.#gate(plan, decision);
      if (gate) return this.#undo(plan, fence, gate);
      const outcome = await this.#send(plan, seq, 'do', seq === 0 ? plan.previous.digest : plan.steps[seq - 1]?.after ?? '', fence);
      if (outcome.end) return outcome.end;
      if (!outcome.done) return this.#undo(plan, fence, outcome.code);
    }
    // The last step and the look at it take time as well, so somebody can have said no meanwhile. A stop and a cancellation
    // only ask that nothing more is sent, and nothing more is.
    const problem = await this.#verify(plan, plan.desired.digest, plan.artifact?.digest ?? null) ?? this.#takenBack(plan, decision);
    return problem ? this.#undo(plan, fence, problem) : this.#finish(plan, 'succeeded', null);
  }

  /**
   * Undoes finished steps, last one first. The approval of a plan covers its recovery, and a stop does
   * not block it: leaving a half-made change in place is worse than finishing the way back.
   */
  async #undo(plan: Plan, fence: number, reason: string): Promise<OperationResult> {
    this.#write(plan, 'UPDATE cf_operations SET reason = COALESCE(reason, ?) WHERE id = ?', [reason, plan.id]);
    const why = this.#reason(plan.id) ?? reason;
    const done = this.#steps(plan.id);
    const finished = done.filter((s) => s.direction === 'do' && s.state === 'done').map((s) => s.seq).sort((a, b) => b - a);
    if (finished.length === 0) return this.#finish(plan, 'refused', why);
    let expected = plan.steps[finished[0] ?? 0]?.after ?? '';
    let leftover = false;
    for (const seq of finished) {
      const before = seq === 0 ? plan.previous.digest : plan.steps[seq - 1]?.after ?? '';
      const undo = plan.steps[seq]?.undo ?? null;
      if (undo === null) { if (before !== expected) leftover = true; expected = leftover ? expected : before; continue; }
      const before_ = done.find((s) => s.direction === 'undo' && s.seq === seq);
      if (before_?.state === 'done') { expected = before; continue; }
      if (before_) return this.#finish(plan, 'needs_person', 'RECOVERY_STEP_FAILED');
      // A stop lets the way back finish. The end of the session does not: then nothing here may be sent.
      const ended = this.#scope(plan.id); if (ended) return this.#finish(plan, 'needs_person', ended);
      const outcome = await this.#send(plan, seq, 'undo', expected, fence, before);
      if (outcome.end) return outcome.end;
      if (!outcome.done) return this.#finish(plan, 'needs_person', 'RECOVERY_STEP_FAILED');
      expected = before;
    }
    if (leftover) return this.#finish(plan, 'needs_person', 'LEFTOVER_RESOURCE');
    const undo = plan.steps.find((s) => s.undo?.action === 'deploy_version')?.undo;
    const problem = await this.#verify(plan, plan.previous.digest, undo?.action === 'deploy_version' ? undo.artifactDigest : null);
    return problem ? this.#finish(plan, 'needs_person', `RECOVERY_NOT_VERIFIED:${problem}`) : this.#finish(plan, 'recovered', why);
  }

  /** One change: look, write it down, send it once, look again. */
  async #send(plan: Plan, seq: number, direction: 'do' | 'undo', expected: string, fence: number, after = plan.steps[seq]?.after ?? ''): Promise<{ done: boolean; code: string; end?: OperationResult }> {
    const { db, port, clock } = this.#o;
    const now = await this.#read(plan.target);
    if (now === null) return direction === 'do' ? { done: false, code: 'STATE_UNREADABLE' } : { done: false, code: '', end: this.#finish(plan, 'needs_person', 'STATE_UNREADABLE') };
    // Someone else changed the target. Undoing now could destroy their work.
    if (now !== expected) return { done: false, code: '', end: this.#finish(plan, 'needs_person', 'CONCURRENT_CHANGE') };
    // Reading takes time, so permission is asked once more. Nothing may come between this and the request.
    const gate = direction === 'do' ? this.#gate(plan, this.#load(plan.id).decision) : this.#scope(plan.id);
    if (gate) return direction === 'do' ? { done: false, code: gate } : { done: false, code: '', end: this.#finish(plan, 'needs_person', gate) };
    const step = this.#stepOf(plan, seq, direction);
    db.transaction(() => {
      this.#renew(plan, fence);
      db.run('INSERT INTO cf_steps VALUES (?, ?, ?, ?, ?, NULL)', [plan.id, seq, direction, 'sent', nowUtc(clock)]);
    });
    let outcome;
    try { outcome = await port.apply(plan.target, step, `${plan.id}:${seq}:${direction}`); } catch { outcome = null; }
    if (outcome?.outcome === 'refused') { this.#mark(plan, seq, direction, 'refused', outcome.code); return { done: false, code: outcome.code }; }
    if (outcome === null) {
      this.#mark(plan, seq, direction, 'unknown', 'NO_ANSWER');
      const settled = await this.#settle(plan, seq, direction, nowUtc(clock));
      if (settled) return { done: false, code: '', end: settled };
      const state = this.#steps(plan.id).find((s) => s.seq === seq && s.direction === direction)?.state;
      return { done: state === 'done', code: 'NOT_APPLIED' };
    }
    // An answer is not enough. The state has to show it.
    const seen = await this.#read(plan.target);
    if (seen !== after) { this.#mark(plan, seq, direction, 'unknown', 'NOT_VISIBLE'); return { done: false, code: '', end: seen === null || seen === expected ? this.#pause(plan, 'NOT_VISIBLE') : this.#finish(plan, 'needs_person', 'CONCURRENT_CHANGE') }; }
    if (direction === 'do' && step.action === 'upload_version' && !await this.#uploaded(plan, seq)) { this.#mark(plan, seq, direction, 'unknown', 'NOT_VISIBLE'); return { done: false, code: '', end: this.#pause(plan, 'NOT_VISIBLE') }; }
    this.#mark(plan, seq, direction, 'done', null);
    return { done: true, code: '' };
  }

  /**
   * Finds out by reading what happened to a change without an answer. It is never sent again. The old
   * state proves nothing until the settle time is over, because the change can still arrive.
   */
  async #settle(plan: Plan, seq: number, direction: 'do' | 'undo', sentAt: string): Promise<OperationResult | null> {
    const before = seq === 0 ? plan.previous.digest : plan.steps[seq - 1]?.after ?? '';
    const after = plan.steps[seq]?.after ?? '';
    const [from, to] = direction === 'do' ? [before, after] : [after, before];
    const now = await this.#read(plan.target);
    if (now === to && to !== from) { this.#mark(plan, seq, direction, 'done', null); return null; }
    if (now !== null && now !== from) return this.#finish(plan, 'needs_person', 'CONCURRENT_CHANGE');
    // Uploading a version does not change the live state, so ask the service for the version itself.
    if (now !== null && to === from && await this.#uploaded(plan, seq)) { this.#mark(plan, seq, direction, 'done', null); return null; }
    if (now === null || this.#o.clock.nowMs() < parseUtc(sentAt) + this.#o.settleMs) return this.#pause(plan, 'AMBIGUOUS_COMPLETION');
    this.#mark(plan, seq, direction, 'not_applied', 'NOT_APPLIED');
    this.#write(plan, 'UPDATE cf_operations SET reason = COALESCE(reason, ?) WHERE id = ?', ['NOT_APPLIED', plan.id]);
    return null;
  }
  async #uploaded(plan: Plan, seq: number): Promise<boolean> {
    const step = plan.steps[seq]?.do;
    if (step?.action !== 'upload_version') return false;
    try { return (await this.#o.port.read(plan.target)).state.versions.some((v) => v.artifact.digest === step.artifact.digest); } catch { return false; }
  }

  async #verify(plan: Plan, digest: string, artifact: string | null): Promise<string | null> {
    if (await this.#read(plan.target) !== digest) return 'STATE_NOT_AS_PLANNED';
    let probe;
    try { probe = await this.#o.port.probe(plan.target); } catch { return 'PROBE_FAILED'; }
    if (artifact !== null && probe.artifactDigest !== artifact) return 'WRONG_ARTIFACT_SERVES';
    return probe.healthy === true ? null : probe.healthy === null ? 'HEALTH_UNKNOWN' : 'UNHEALTHY';
  }

  /** Null while the session may still do what it could do when the plan was submitted. */
  #scope(id: string): 'SCOPE_REVOKED' | 'SCOPE_CHANGED' | null {
    if (!this.#live()) return 'SCOPE_REVOKED'; if (!this.#o.scopeRef) return null;
    const now = this.scopeNow(); if (now === null) return 'SCOPE_REVOKED';
    const known = this.#o.db.get('SELECT 1 FROM cf_operations WHERE id = ?', [id]); const then = this.#o.db.get('SELECT scope FROM cf_operation_scope WHERE operation = ?', [id])?.['scope'];
    return !known || then === now ? null : 'SCOPE_CHANGED';
  }
  #aged(plan: Plan): Gate { const age = this.#o.clock.nowMs() - parseUtc(plan.previous.observedAt); return age >= 0 && age <= PLAN_MAX_AGE_MS ? null : 'PLAN_STALE'; }
  #live(): boolean { try { return this.#o.scopeIsCurrent() === true; } catch { return false; } }
  #cancelled(id: string): Gate { return this.#o.db.get('SELECT 1 FROM cf_cancelled WHERE operation = ?', [id]) ? 'CANCELLED' : null; }
  #disputed(plan: Plan): Gate { return this.#o.db.get('SELECT 1 FROM cf_objections WHERE plan = ?', [plan.digest]) ? 'APPROVAL_DISPUTED' : null; }
  /** Asks about the approval as of its own moment. An old one would only say `EXPIRED`, and hide that it was revoked. */
  #takenBack(plan: Plan, decision: Decision): Gate { const then = parseUtc(decision.createdAt); return this.#disputed(plan) ?? refusalOf({ ...this.#o.rules, clock: { nowMs: () => then } }, decision, plan, plan.approval.action); }
  /** Why this plan may not run now. Null means that it may. */
  #gate(plan: Plan, decision: Decision): Gate {
    const { rules, clock } = this.#o;
    const scope = this.#scope(plan.id); if (scope) return scope;
    const stop = this.#stop();
    if (stop?.stopped) return 'STOPPED';
    if (stop && decision.createdAt <= stop.at) return 'APPROVAL_BEFORE_STOP';
    const refusal = this.#cancelled(plan.id) ?? this.#disputed(plan) ?? refusalOf(rules, decision, plan, plan.approval.action);
    if (refusal) return refusal;
    if (decision.actor.type !== 'human') return 'HUMAN_REQUIRED';
    if (decision.actor.id === plan.requestedBy) return 'OWN_REQUEST';
    return clock.nowMs() > parseUtc(decision.createdAt) + plan.approval.maxAgeMs ? 'APPROVAL_STALE' : null;
  }

  #lock(plan: Plan): number {
    const { db, clock, holder, leaseMs } = this.#o;
    return db.transaction(() => {
      const row = db.get('SELECT * FROM cf_locks WHERE target = ?', [key(plan.target)]);
      const now = nowUtc(clock);
      if (row && String(row['until']) > now && (row['holder'] !== holder || row['operation'] !== plan.id)) throw new AxalError('TARGET_BUSY', 'another operation holds this target', { retryable: true });
      const waiting = db.get(`SELECT id FROM cf_operations AS op WHERE id <> ? AND target = ? AND (
        state IN ('running', 'unknown') OR (state = 'needs_person' AND EXISTS (
          SELECT 1 FROM cf_steps WHERE operation = op.id AND state IN ('sent', 'unknown')
        ))
      )`, [plan.id, key(plan.target)]);
      if (waiting) throw new AxalError('TARGET_UNSETTLED', 'an earlier operation on this target is not finished', { retryable: true });
      const fence = Number(row?.['fence'] ?? 0) + 1;
      db.run('INSERT OR REPLACE INTO cf_locks VALUES (?, ?, ?, ?, ?)', [key(plan.target), plan.id, holder, fence, toUtc(clock.nowMs() + leaseMs)]);
      return fence;
    });
  }
  /** A process that lost its lease must not send anything more. */
  #renew(plan: Plan, fence: number): void {
    const { db, clock, leaseMs } = this.#o;
    const row = db.get('SELECT fence FROM cf_locks WHERE target = ?', [key(plan.target)]);
    if (row?.['fence'] !== fence) throw new AxalError('LEASE_LOST', 'another process took over this target');
    db.run('UPDATE cf_locks SET until = ? WHERE target = ?', [toUtc(clock.nowMs() + leaseMs), key(plan.target)]);
  }

  /**
   * Every note of a run goes through here. A process that slept through its lease must not write either: another one can have
   * finished or undone the change meanwhile, and a late `succeeded` would hide that.
   */
  #write(plan: Plan, sql: string, values: (string | number | null)[]): void {
    const { db } = this.#o;
    db.transaction(() => {
      const row = db.get('SELECT fence FROM cf_locks WHERE target = ?', [key(plan.target)]);
      if (row?.['fence'] !== this.#active.get(plan.id)) throw new AxalError('LEASE_LOST', 'another process took over this target');
      db.run(sql, values);
    });
  }

  async #read(target: Target): Promise<string | null> { try { return stateDigest((await this.#o.port.read(target)).state); } catch { return null; } }
  #stop(): { stopped: boolean; at: string } | null { const row = this.#o.db.get('SELECT stopped, at FROM cf_stop'); return row ? { stopped: row['stopped'] === 1, at: String(row['at']) } : null; }
  #stepOf(plan: Plan, seq: number, direction: 'do' | 'undo'): Step { const s = plan.steps[seq]; const step = direction === 'do' ? s?.do : s?.undo; if (!step) throw new AxalError('STORAGE_CORRUPT', 'the journal names a step that the plan does not have'); return step; }
  #steps(id: string): { seq: number; direction: 'do' | 'undo'; state: string; sentAt: string; code: string | null }[] {
    return this.#o.db.all("SELECT * FROM cf_steps WHERE operation = ? ORDER BY direction, CASE direction WHEN 'do' THEN seq ELSE -seq END", [id]).map((r) => ({ seq: Number(r['seq']), direction: r['direction'] as 'do' | 'undo', state: String(r['state']), sentAt: String(r['sent_at']), code: r['code'] === null ? null : String(r['code']) }));
  }
  #mark(plan: Plan, seq: number, direction: string, state: string, code: string | null): void { this.#write(plan, 'UPDATE cf_steps SET state = ?, code = ? WHERE operation = ? AND seq = ? AND direction = ?', [state, code, plan.id, seq, direction]); }
  #reason(id: string): string | null { const r = this.#o.db.get('SELECT reason FROM cf_operations WHERE id = ?', [id])?.['reason']; return typeof r === 'string' ? r : null; }
  #pause(plan: Plan, reason: string): OperationResult { this.#write(plan, "UPDATE cf_operations SET state = 'unknown' WHERE id = ?", [plan.id]); return { ...this.result(plan.id), reason }; }
  #finish(plan: Plan, state: OperationState, reason: string | null): OperationResult {
    this.#write(plan, 'UPDATE cf_operations SET state = ?, reason = ?, finished_at = ? WHERE id = ?', [state, reason, nowUtc(this.#o.clock), plan.id]);
    return this.result(plan.id);
  }
  #load(id: string): { plan: Plan; decision: Decision; state: OperationState; reason: string | null; finishedAt: string | null } {
    const row = this.#o.db.get('SELECT * FROM cf_operations WHERE id = ?', [id]);
    if (!row) throw new AxalError('NOT_FOUND', 'there is no such operation');
    const plan = assertPlan(JSON.parse(String(row['plan'])) as Plan);
    if (plan.id !== id) throw new AxalError('STORAGE_CORRUPT', 'the row holds another plan');
    return { plan, decision: JSON.parse(String(row['decision'])) as Decision, state: row['state'] as OperationState, reason: row['reason'] === null ? null : String(row['reason']), finishedAt: row['finished_at'] === null ? null : String(row['finished_at']) };
  }
}
const key = (t: Target): string => `${t.account}/${t.environment}/${t.resource}`;

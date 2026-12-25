import { AxalError, canonicalize, nowUtc, type Clock, type Database, type Decision, type Migration } from '#shared';
import { claimNamespace, type ApprovalView } from './authority.ts';
import { assertMessage, envelopeId, refusalOf, type Envelope, type Rules } from './contracts.ts';

/** `ack` ends delivery. `retry` asks the queue to deliver again later, and then to the dead letters. */
export type Received = { action: 'ack' | 'retry'; code: 'APPLIED' | 'DUPLICATE' | 'OUT_OF_ORDER' | 'UNAVAILABLE' | (string & {}) };
export type Head = { taskId: string; revision: number; digest: string; state: string; stopped: string | null };

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'inbox', sql: `
  CREATE TABLE coordination_streams (task_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, stopped TEXT) STRICT;
  CREATE TABLE coordination_seen (id TEXT PRIMARY KEY, digest TEXT NOT NULL, body TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT;
  CREATE TABLE coordination_refusals (seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, digest TEXT, code TEXT NOT NULL, at TEXT NOT NULL) STRICT;
` }];

/**
 * The receiving side, on the evidence plane. It can be given the same message many times and in any
 * order. What it holds is a copy for display: nothing reads it back as permission.
 *
 * A message that cannot be trusted stops its task's stream instead of being skipped, because the
 * messages after it would then describe a history nobody checked. A decision resumes it.
 */
export class Inbox {
  readonly #db: Database;
  readonly #o: { clock: Clock; project: string; approvals: ApprovalView };
  constructor(db: Database, options: { clock: Clock; project: string; approvals: ApprovalView }) {
    claimNamespace(db, options.project, 'evidence');
    db.migrate('coordination_inbox', MIGRATIONS);
    this.#db = db;
    this.#o = options;
  }

  receive(body: string): Received {
    let e: Envelope;
    try { e = assertMessage('CoordinationEnvelope', JSON.parse(body), this.#o.project); } catch (error) {
      // Nothing in it can be believed, including the task it names. No stream is touched.
      return this.#refuse(null, error instanceof AxalError ? error.code : 'INVALID_JSON');
    }
    if (e.id !== envelopeId(e.project, e.taskId, e.revision)) return this.#refuse(e, 'ID_MISMATCH');
    return this.#db.transaction(() => {
      const seen = this.#db.get('SELECT digest FROM coordination_seen WHERE id = ?', [e.id]);
      if (seen) return seen['digest'] === e.digest ? { action: 'ack', code: 'DUPLICATE' } : this.#stop(e, 'DIGEST_CONFLICT');
      const head = this.head(e.taskId);
      if (head?.stopped) return this.#refuse(e, 'STREAM_STOPPED');
      const next = (head?.revision ?? 0) + 1;
      if (e.revision > next) return { action: 'retry', code: 'OUT_OF_ORDER' };
      if (e.revision < next) return this.#refuse(e, 'STALE_REVISION');
      if (nowUtc(this.#o.clock) >= e.expiresAt) return this.#stop(e, 'EXPIRED');
      if (e.approvalDigest !== null) {
        let current: boolean;
        try { current = this.#o.approvals.isCurrent(e.approvalDigest) === true; } catch { return { action: 'retry', code: 'UNAVAILABLE' }; }
        if (!current) return this.#stop(e, 'STALE_AUTHORITY');
      }
      this.#apply(e);
      return { action: 'ack', code: 'APPLIED' };
    });
  }

  /**
   * Continues a stopped stream at the envelope the local side vouches for, which may be past the one
   * that failed. The decision names that exact envelope.
   */
  resume(envelope: Envelope, decision: Decision, rules: Rules): void {
    const e = assertMessage('CoordinationEnvelope', envelope, this.#o.project);
    const refusal = refusalOf(rules, decision, e, 'coordination.resume');
    if (refusal) throw new AxalError(refusal, 'the decision does not cover this resume');
    if (e.id !== envelopeId(e.project, e.taskId, e.revision)) throw new AxalError('ID_MISMATCH', 'the id does not belong to this task and revision');
    if (e.revision < (this.head(e.taskId)?.revision ?? 0)) throw new AxalError('STALE_REVISION', 'a stream never goes back');
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM coordination_seen WHERE id = ?', [e.id]);
      this.#apply(e);
      this.#db.run('UPDATE coordination_streams SET stopped = NULL WHERE task_id = ?', [e.taskId]);
    });
  }

  head(taskId: string): Head | null {
    return this.heads().find((h) => h.taskId === taskId) ?? null;
  }
  heads(): Head[] {
    return this.#db.all('SELECT * FROM coordination_streams ORDER BY task_id').map((r) => ({ taskId: String(r['task_id']), revision: Number(r['revision']), digest: String(r['digest']), state: String(r['state']), stopped: r['stopped'] === null ? null : String(r['stopped']) }));
  }
  refusals(): { messageId: string | null; code: string }[] {
    return this.#db.all('SELECT message_id, code FROM coordination_refusals ORDER BY seq').map((r) => ({ messageId: r['message_id'] === null ? null : String(r['message_id']), code: String(r['code']) }));
  }
  /** Retention. Heads stay, so a message older than the head is still recognised as stale. */
  prune(before: string): number { return this.#db.run('DELETE FROM coordination_seen WHERE applied_at < ?', [before]).changes; }

  #apply(e: Envelope): void {
    this.#db.run('INSERT INTO coordination_seen VALUES (?, ?, ?, ?)', [e.id, e.digest, canonicalize(e), nowUtc(this.#o.clock)]);
    this.#db.run('INSERT INTO coordination_streams VALUES (?, ?, ?, ?, NULL) ON CONFLICT (task_id) DO UPDATE SET revision = excluded.revision, digest = excluded.digest, state = excluded.state', [e.taskId, e.revision, e.digest, e.state]);
  }
  #stop(e: Envelope, code: string): Received {
    this.#db.run("INSERT INTO coordination_streams VALUES (?, 0, '', 'unknown', ?) ON CONFLICT (task_id) DO UPDATE SET stopped = coalesce(stopped, excluded.stopped)", [e.taskId, code]);
    return this.#refuse(e, code);
  }
  #refuse(e: Envelope | null, code: string): Received {
    this.#db.run('INSERT INTO coordination_refusals (message_id, digest, code, at) VALUES (?, ?, ?, ?)', [e?.id ?? null, e?.digest ?? null, code, nowUtc(this.#o.clock)]);
    return { action: 'ack', code };
  }
}

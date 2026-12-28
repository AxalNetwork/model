import { AxalError, canonicalize, parseUtc, toUtc, type Clock, type Database, type Migration, type Row } from '#shared';
import type { ApprovalView } from './authority.ts';
import { assertMessage, envelopeId, sealMessage, type Envelope, type OutboxEvent, type RemoteConfig } from './contracts.ts';

/** Resolves once the queue has durably accepted the message. That is not proof that anyone read it. */
export interface QueuePort { send(id: string, body: string): Promise<void> }

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'outbox', sql: `
  CREATE TABLE coordination_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'blocked', 'withdrawn')), attempts INTEGER NOT NULL DEFAULT 0, next_ms INTEGER NOT NULL DEFAULT 0, last_code TEXT,
    UNIQUE (task_id, revision)
  ) STRICT;
  CREATE TRIGGER coordination_outbox_body BEFORE UPDATE OF id, task_id, revision, digest, body ON coordination_outbox BEGIN SELECT RAISE(ABORT, 'a queued message never changes'); END;
` }];
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 300_000;

export type DispatchResult = { sent: number; stopped: 'REMOTE_DISABLED' | 'UNAVAILABLE' | null };

/**
 * Transactional outbox. A message is stored in the same transaction as the change it reports, then sent
 * later, so a crash loses neither. A crash between sending and marking sends the same message twice,
 * which the receiver recognises. If a message of a task cannot go, later ones of that task wait.
 */
export class Outbox {
  readonly #db: Database;
  readonly #o: { clock: Clock; project: string; approvals: ApprovalView; remote: () => RemoteConfig | null; maxAttempts?: number };
  constructor(db: Database, options: { clock: Clock; project: string; approvals: ApprovalView; remote: () => RemoteConfig | null; maxAttempts?: number }) {
    db.migrate('coordination_outbox', MIGRATIONS);
    this.#db = db;
    this.#o = options;
  }

  /** Call inside the transaction that makes the change. It joins that transaction. */
  enqueue(input: Omit<Envelope, 'schemaVersion' | 'kind' | 'digest' | 'project' | 'id'>): 'queued' | 'duplicate' {
    const envelope = sealMessage('CoordinationEnvelope', { project: this.#o.project, id: envelopeId(this.#o.project, input.taskId, input.revision), ...input });
    return this.#db.transaction(() => {
      const existing = this.#db.get('SELECT digest FROM coordination_outbox WHERE id = ?', [envelope.id]);
      if (existing) {
        if (existing['digest'] === envelope.digest) return 'duplicate';
        throw new AxalError('DIGEST_CONFLICT', 'this revision was already reported with other content');
      }
      if (envelope.revision !== this.lastRevision(envelope.taskId) + 1) throw new AxalError('REVISION_GAP', 'revisions of a task must follow each other');
      this.#db.run("INSERT INTO coordination_outbox (id, task_id, revision, digest, body, state) VALUES (?, ?, ?, ?, ?, 'pending')", [envelope.id, envelope.taskId, envelope.revision, envelope.digest, canonicalize(envelope)]);
      return 'queued';
    });
  }
  lastRevision(taskId: string): number { return Number(this.#db.get('SELECT max(revision) AS n FROM coordination_outbox WHERE task_id = ?', [taskId])?.['n'] ?? 0); }

  /** Sends due messages in order. Reads the kill switch and the message itself again before each one. */
  async dispatch(queue: QueuePort): Promise<DispatchResult> {
    let sent = 0;
    const held = this.blocked();
    for (const { seq } of this.#db.all("SELECT seq FROM coordination_outbox WHERE state = 'pending' ORDER BY seq") as { seq: number }[]) {
      const config = this.#o.remote();
      if (!config?.services.includes('queue')) return { sent, stopped: 'REMOTE_DISABLED' };
      if (sent >= config.maxMessagesPerRun) break;
      const row = this.#db.get("SELECT * FROM coordination_outbox WHERE seq = ? AND state = 'pending'", [seq]);
      if (!row) continue; // withdrawn or sent while an earlier message was on its way
      const task = String(row['task_id']);
      if (held.has(task)) continue;
      if (Number(row['next_ms']) > this.#o.clock.nowMs()) { held.add(task); continue; }
      const refusal = this.#refusal(row);
      if (refusal) { this.#mark(row, 'blocked', refusal); held.add(task); continue; }
      try { await queue.send(String(row['id']), String(row['body'])); } catch {
        const attempts = Number(row['attempts']) + 1;
        const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempts - 1));
        this.#db.run('UPDATE coordination_outbox SET attempts = ?, next_ms = ?, last_code = ?, state = ? WHERE id = ? AND state = ?',
          [attempts, this.#o.clock.nowMs() + delay, 'UNAVAILABLE', attempts >= (this.#o.maxAttempts ?? 10) ? 'blocked' : 'pending', String(row['id']), 'pending']);
        return { sent, stopped: 'UNAVAILABLE' };
      }
      // It left, even if it was withdrawn on its way. The reason stays, so `resend` leaves it alone.
      this.#db.run("UPDATE coordination_outbox SET last_code = CASE state WHEN 'withdrawn' THEN last_code END, state = 'sent' WHERE id = ? AND state IN ('pending', 'withdrawn')", [String(row['id'])]);
      sent += 1;
    }
    return { sent, stopped: this.#o.remote() ? null : 'REMOTE_DISABLED' };
  }

  /** Marks accepted messages for sending again, because the receiver never applied them. */
  resend(taskId: string, afterRevision: number): number {
    return this.#db.run("UPDATE coordination_outbox SET state = 'pending', attempts = 0, next_ms = 0 WHERE task_id = ? AND revision > ? AND state = 'sent' AND last_code IS NULL", [taskId, afterRevision]).changes;
  }
  /** Rollback, or giving up on blocked messages. Local work is untouched, and the rows stay as a record. */
  withdraw(reasonCode: string, taskId?: string): number {
    const [where, params] = taskId === undefined ? ['', []] : [' AND task_id = ?', [taskId]];
    return this.#db.run(`UPDATE coordination_outbox SET state = 'withdrawn', last_code = ? WHERE state IN ('pending', 'blocked')${where}`, [reasonCode, ...params]).changes;
  }

  /** Tasks with a message that is not sent again until somebody withdraws it. */
  blocked(): Set<string> { return new Set(this.#db.all("SELECT DISTINCT task_id FROM coordination_outbox WHERE state = 'blocked'").map((r) => String(r['task_id']))); }

  /** The latest envelope of each task: what a receiver should end up with. */
  heads(): Envelope[] {
    return this.#db.all('SELECT body FROM coordination_outbox AS o WHERE revision = (SELECT max(revision) FROM coordination_outbox WHERE task_id = o.task_id) ORDER BY seq').map((r) => this.#read(r));
  }
  find(taskId: string, revision: number): Envelope | null {
    const row = this.#db.get('SELECT body FROM coordination_outbox WHERE task_id = ? AND revision = ?', [taskId, revision]);
    return row ? this.#read(row) : null;
  }
  events(): OutboxEvent[] {
    return this.#db.all('SELECT * FROM coordination_outbox ORDER BY seq').map((r) => sealMessage('OutboxEvent', {
      project: this.#o.project, messageId: String(r['id']), envelopeDigest: String(r['digest']), state: String(r['state']) as OutboxEvent['state'],
      attempts: Number(r['attempts']), nextAttemptAt: toUtc(Number(r['next_ms'])), lastCode: r['last_code'] === null ? null : String(r['last_code']),
    }));
  }

  #refusal(row: Row): string | null {
    const envelope = this.#read(row);
    if (this.#o.clock.nowMs() >= parseUtc(envelope.expiresAt)) return 'EXPIRED';
    if (envelope.approvalDigest === null) return null;
    try { return this.#o.approvals.isCurrent(envelope.approvalDigest) === true ? null : 'STALE_AUTHORITY'; } catch { return 'AUTHORITY_UNAVAILABLE'; }
  }
  #read(row: Row): Envelope { return assertMessage('CoordinationEnvelope', JSON.parse(String(row['body'])), this.#o.project); }
  #mark(row: Row, state: OutboxEvent['state'], code: string): void { this.#db.run('UPDATE coordination_outbox SET state = ?, last_code = ? WHERE id = ? AND state = ?', [state, code, String(row['id']), 'pending']); }
}

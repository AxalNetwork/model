import { AxalError, nowUtc, sha256, type Database, type Decision } from '#shared';
import { assertMessage, refusalOf, type ReplayRequest, type Rules } from './contracts.ts';
import type { EvidenceStore, ObjectPort } from './evidence.ts';
import type { Inbox } from './inbox.ts';
import type { Outbox, QueuePort } from './outbox.ts';

export type Finding = { code: 'REMOTE_BEHIND' | 'REMOTE_AHEAD' | 'HEAD_CONFLICT' | 'STREAM_STOPPED' | 'UNKNOWN_TASK' | 'OBJECT_MISSING' | 'OBJECT_ORPHAN' | 'OBJECT_CORRUPT' | 'DELETE_PENDING' | 'WRITE_UNFINISHED'; subject: string };

/** Compares both sides and changes nothing. The local side is always right; the report says what differs. */
export async function compare(parts: { outbox: Outbox; inbox: Inbox; evidence: EvidenceStore; objects: ObjectPort }): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (code: Finding['code'], subject: string): void => { findings.push({ code, subject }); };
  const local = new Map(parts.outbox.heads().map((e) => [e.taskId, e]));
  const remote = new Map(parts.inbox.heads().map((h) => [h.taskId, h]));
  for (const [taskId, e] of local) {
    const head = remote.get(taskId);
    if (head?.stopped) add('STREAM_STOPPED', taskId);
    else if (head && head.revision > e.revision) add('REMOTE_AHEAD', taskId);
    else if (head && parts.outbox.find(taskId, head.revision)?.digest !== head.digest) add('HEAD_CONFLICT', taskId);
    else if ((head?.revision ?? 0) < e.revision) add('REMOTE_BEHIND', taskId);
  }
  for (const taskId of remote.keys()) if (!local.has(taskId)) add('UNKNOWN_TASK', taskId);

  const keys = new Set(await parts.objects.list(parts.evidence.prefix));
  for (const m of parts.evidence.metadata()) {
    const present = keys.delete(m.objectKey);
    if (m.state === 'writing') add('WRITE_UNFINISHED', m.objectKey);
    else if (m.state === 'delete_pending') add('DELETE_PENDING', m.objectKey);
    else if (m.state === 'deleted') { if (present) add('OBJECT_ORPHAN', m.objectKey); }
    else if (!present) add('OBJECT_MISSING', m.objectKey);
    else { const bytes = await parts.objects.get(m.objectKey); if (!bytes || sha256(bytes) !== m.contentDigest) add('OBJECT_CORRUPT', m.objectKey); }
  }
  for (const key of keys) add('OBJECT_ORPHAN', key);
  return findings;
}

/** Repairs only what cannot lose or invent anything. Every other finding needs a person. */
export async function repair(findings: readonly Finding[], parts: { outbox: Outbox; inbox: Inbox; evidence: EvidenceStore }): Promise<Finding[]> {
  for (const f of findings) if (f.code === 'REMOTE_BEHIND') parts.outbox.resend(f.subject, parts.inbox.head(f.subject)?.revision ?? 0);
  if (findings.some((f) => f.code === 'WRITE_UNFINISHED')) await parts.evidence.finishWrites();
  if (findings.some((f) => f.code === 'DELETE_PENDING')) await parts.evidence.sweep();
  // A blocked message is not sent again by itself, so its task stays behind until a person looks.
  const blocked = parts.outbox.blocked();
  return findings.filter((f) => (f.code === 'REMOTE_BEHIND' ? blocked.has(f.subject) : !['WRITE_UNFINISHED', 'DELETE_PENDING'].includes(f.code)));
}

/**
 * Sends the named dead letters again, unchanged. A decision covers the exact list, and it works once.
 * The receiver checks each message as if it were new, so replay cannot revive expired authority.
 */
export async function replay(request: ReplayRequest, decision: Decision, on: { db: Database; rules: Rules; dead: { id: string; body: string }[]; queue: QueuePort; allowed: () => boolean }): Promise<number> {
  assertMessage('ReplayRequest', request, request.project);
  const refusal = refusalOf(on.rules, decision, request, 'coordination.replay');
  if (refusal) throw new AxalError(refusal, 'the decision does not cover this replay');
  if (nowUtc(on.rules.clock) >= request.expiresAt) throw new AxalError('EXPIRED', 'the replay request expired');
  on.db.migrate('coordination_replay', [{ id: 1, name: 'replay', sql: 'CREATE TABLE coordination_replays (request_id TEXT NOT NULL, message_id TEXT NOT NULL, sent INTEGER NOT NULL, PRIMARY KEY (request_id, message_id)) STRICT' }]);
  const missing = request.messageIds.filter((id) => !on.dead.some((m) => m.id === id));
  if (missing.length) throw new AxalError('NOT_FOUND', `${missing.length} messages are not in the dead letters`);
  let sent = 0;
  for (const id of request.messageIds) {
    if (!on.allowed()) throw new AxalError('REMOTE_DISABLED', 'remote work is off');
    // Claimed before it is sent. If the answer is lost, the message is not sent twice under one approval.
    if (on.db.run('INSERT OR IGNORE INTO coordination_replays VALUES (?, ?, 0)', [request.id, id]).changes === 0) continue;
    const message = on.dead.find((m) => m.id === id) as { id: string; body: string };
    await on.queue.send(id, message.body);
    on.db.run('UPDATE coordination_replays SET sent = 1 WHERE request_id = ? AND message_id = ?', [request.id, id]);
    sent += 1;
  }
  return sent;
}

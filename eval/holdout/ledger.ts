/**
 * What the evaluation oracle remembers, on the private side. One bit about sealed cases leaves with every answer, so every
 * question needs a permission for exactly that question, and the number of different questions is fixed when the ledger is made.
 */
import { closeSync, constants, existsSync, openSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AxalError, canonicalize, compileSchema, digestOf, isUtc, nowUtc, openDatabase, parseUtc, type Clock, type Database, type Sha256Digest } from '#shared';
import type { Attestation, Directory, PolicyEngine } from '../../security/index.ts';
import type { HoldoutAnswer, HoldoutQuery, HoldoutScope } from '../../src/memory/index.ts';

export const ORACLE_REFUSALS = [
  'TICKET_INVALID', 'TICKET_OTHER_SCOPE', 'TICKET_NOT_SIGNED', 'TICKET_REPEATED', 'TICKET_EXPIRED', 'TICKET_USED', 'NOT_INDEPENDENT', 'LESSON_CHANGED',
  'QUESTION_INVALID', 'QUESTION_TOO_LARGE', 'NOT_AUTHORIZED', 'PROBING', 'CANDIDATE_BUDGET_SPENT', 'PACK_BUDGET_SPENT', 'REQUESTER_LOCKED', 'LIMITS_CHANGED', 'LEDGER_DAMAGED',
] as const;
export type OracleRefusal = (typeof ORACLE_REFUSALS)[number];
const refuse = (code: OracleRefusal, message: string): never => { throw new AxalError(code, message); };

/** Permission to ask one exact question once. An approver signs its digest with the purpose `decision`. */
export interface HoldoutTicket {
  format: 'axal.holdout-ticket/1'; id: string; project: string;
  /** Pack, split, revision, gates and candidate. */
  scope: HoldoutScope;
  /** Digest of the staged lesson, and of exactly the texts and names that its check asks about. */
  lesson: Sha256Digest; subject: Sha256Digest;
  /** Who wrote the lesson, and who permits the question. */
  requesterId: string; authorizerId: string; issuedAt: string; expiresAt: string;
}
export interface HoldoutLimits {
  /** Different questions, not answers: the same question again tells nothing new. */
  perCandidate: number; perPack: number;
  /** After this many overlaps in one pack, a requester's controller gets no more answers. */
  overlapsPerController: number;
  maxTicketMs: number;
}
export const HOLDOUT_LIMITS: Readonly<HoldoutLimits> = Object.freeze({ perCandidate: 200, perPack: 1000, overlapsPerController: 5, maxTicketMs: 3_600_000 });
const MAX_TEXTS = 2000, MAX_CHARS = 200_000;

const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, text = { type: 'string', minLength: 1, maxLength: 200 };
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const SCOPE = closed({ pack: digest, split: { const: 'qualification' }, version: text, policy: digest, candidate: digest });
const ticketIssues = compileSchema(closed({ format: { const: 'axal.holdout-ticket/1' }, id: { type: 'string', pattern: '^tkt_[A-Za-z0-9_-]{8,80}$' }, project: text, scope: SCOPE, lesson: digest, subject: digest, requesterId: text, authorizerId: text, issuedAt: text, expiresAt: text }));
const list = { type: 'array', maxItems: MAX_TEXTS, items: { type: 'string', maxLength: MAX_CHARS } };
const questionIssues = compileSchema(closed({ scope: SCOPE, subject: digest, texts: list, names: list }));

const MIGRATION = `
CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE tickets (id TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, lesson TEXT NOT NULL, body TEXT NOT NULL, proof TEXT NOT NULL, used_at TEXT) STRICT;
CREATE TABLE questions (scope TEXT NOT NULL, pack TEXT NOT NULL, subject TEXT NOT NULL, controller TEXT NOT NULL, verdict TEXT NOT NULL, runs TEXT NOT NULL, asked_at TEXT NOT NULL, PRIMARY KEY (scope, subject)) STRICT;
CREATE TABLE audit (seq INTEGER PRIMARY KEY, previous TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL) STRICT;
CREATE TRIGGER audit_kept BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER audit_whole BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER questions_kept BEFORE UPDATE ON questions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER questions_whole BEFORE DELETE ON questions BEGIN SELECT RAISE(ABORT, 'append only'); END;
CREATE TRIGGER settings_kept BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'fixed'); END;
CREATE TRIGGER settings_whole BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT, 'fixed'); END;
CREATE TRIGGER tickets_kept BEFORE UPDATE ON tickets WHEN old.used_at IS NOT NULL OR new.id <> old.id OR new.body <> old.body OR new.proof <> old.proof OR new.scope <> old.scope OR new.subject <> old.subject OR new.lesson <> old.lesson BEGIN SELECT RAISE(ABORT, 'used once'); END;
CREATE TRIGGER tickets_whole BEFORE DELETE ON tickets BEGIN SELECT RAISE(ABORT, 'append only'); END;`;

const START = digestOf('axal.holdout-ledger/1');
export interface AuditHead { entries: number; digest: string }
/** One line of the record. It names digests and principals, and never a text. The verdict makes it private. */
export interface AuditEntry { at: string; event: 'authorized' | 'answered' | 'refused'; code: string | null; ticket: string | null; lesson: string | null; subject: string | null; requester: string | null; verdict: 'clear' | 'overlap' | null; charged: boolean }

export interface Authority { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock }
export interface LedgerOptions extends Authority { limits?: HoldoutLimits }

/** Refuses a folder inside a Git worktree and gives its real path. */
export function privatePlace(path: string): string {
  let dir: string;
  try { dir = realpathSync(dirname(path)); } catch { throw new AxalError('PLACE_NOT_PRIVATE', 'the folder does not exist'); }
  for (let d = dir; ; d = dirname(d)) { if (existsSync(join(d, '.git'))) throw new AxalError('PLACE_NOT_PRIVATE', 'the folder is inside a Git worktree'); if (dirname(d) === d) break; }
  return join(dir, basename(path));
}

/** Groups of four words. Two questions that share half of them are variants of one text. */
function runsOf(texts: readonly string[], key: string): string[] {
  const out = new Set<string>();
  for (const t of texts) { const w = t.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []; for (let i = 0; i + 4 <= w.length; i++) out.add(digestOf([key, ...w.slice(i, i + 4)]).slice(7, 23)); }
  return [...out].sort().slice(0, 4000);
}
const variant = (a: readonly string[], b: readonly string[]): boolean => { const known = new Set(b), least = Math.min(a.length, b.length); return least >= 3 && a.filter((x) => known.has(x)).length * 2 >= least; };

export class HoldoutLedger {
  readonly limits: HoldoutLimits;
  readonly #db: Database; readonly #o: LedgerOptions;
  constructor(path: string, o: LedgerOptions) {
    this.#o = o; this.limits = { ...(o.limits ?? HOLDOUT_LIMITS) };
    if (Object.values(this.limits).some((n) => !Number.isInteger(n) || n < 1) || Object.keys(this.limits).length !== 4) refuse('LIMITS_CHANGED', 'every limit has to be a positive number');
    if (path !== ':memory:') {
      const place = privatePlace(path);
      // Made for its owner only before SQLite writes to it.
      if (!existsSync(place)) closeSync(openSync(place, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    }
    this.#db = openDatabase(path, { clock: o.clock });
    try {
      this.#db.migrate('holdout_ledger', [{ id: 1, name: 'ledger', sql: MIGRATION }]);
      this.#db.transaction(() => {
        const settings = canonicalize({ limits: this.limits, project: o.engine.project }), before = this.#db.get('SELECT value FROM settings WHERE name = ?', ['settings']);
        if (!before) this.#db.run('INSERT INTO settings VALUES (?, ?)', ['settings', settings]);
        else if (before['value'] !== settings) refuse('LIMITS_CHANGED', 'the ledger was made with other limits or for another project');
      });
      if (!this.auditHolds()) refuse('LEDGER_DAMAGED', 'the record of the questions was changed');
    } catch (e) { this.#db.close(); throw e; }
  }

  /** Both controllers must differ from that of the requester. Asked again when the ticket is used. */
  #parties(t: HoldoutTicket, proof: unknown, reviewerId: string): string {
    const [requester, authorizer, reviewer] = [t.requesterId, t.authorizerId, reviewerId].map((id) => this.#o.engine.directory.get(id));
    if (!requester?.active || !authorizer?.active || !authorizer.roles.includes('approve') || !reviewer?.active || !reviewer.roles.includes('review')) return refuse('NOT_INDEPENDENT', 'a party is unknown, inactive or lacks its role');
    if (requester.controller === authorizer.controller || requester.controller === reviewer.controller) return refuse('NOT_INDEPENDENT', 'whoever controls the requester can neither permit nor answer the question');
    if (this.#o.engine.signatureRefusal(proof, { purpose: 'decision', digest: digestOf(t), principalId: t.authorizerId })) return refuse('TICKET_NOT_SIGNED', 'the ticket is not signed by the approver it names');
    return requester.controller;
  }

  /** Puts a signed permission into the ledger. It has no answer in it. */
  authorize(ticket: HoldoutTicket, proof: Attestation, scope: HoldoutScope, reviewerId: string): void {
    let t: HoldoutTicket | null = null;
    this.#recorded(() => {
      if (ticketIssues(ticket).length || !isUtc(ticket.issuedAt) || !isUtc(ticket.expiresAt) || ticket.project !== this.#o.engine.project) refuse('TICKET_INVALID', 'the ticket does not have the known form');
      t = structuredClone(ticket);
      const [now, from, until] = [this.#o.clock.nowMs(), parseUtc(t.issuedAt), parseUtc(t.expiresAt)];
      if (digestOf(t.scope) !== digestOf(scope)) refuse('TICKET_OTHER_SCOPE', 'the ticket is for another pack, revision, policy or candidate');
      if (from > now + 5000 || now >= until || until - from > this.limits.maxTicketMs) refuse('TICKET_EXPIRED', 'the ticket is not valid now, or for too long');
      this.#parties(t, proof, reviewerId);
      if (this.#db.get('SELECT id FROM tickets WHERE id = ?', [t.id])) refuse('TICKET_REPEATED', 'the ticket is already in the ledger');
      // Else one lesson could carry many different questions.
      if (this.#db.get('SELECT id FROM tickets WHERE scope = ? AND lesson = ? AND subject <> ?', [digestOf(t.scope), t.lesson, t.subject])) refuse('LESSON_CHANGED', 'the same lesson had another question before');
      this.#db.run('INSERT INTO tickets VALUES (?, ?, ?, ?, ?, ?, NULL)', [t.id, digestOf(t.scope), t.subject, t.lesson, canonicalize(t), canonicalize(proof)]);
      this.#audit({ event: 'authorized', ticket: t, verdict: null, charged: false });
    }, () => ({ ticket: t, subject: null }));
  }

  /** Uses up one ticket and keeps the question before its answer leaves. `ask` is the guard. */
  answer(q: HoldoutQuery, scope: HoldoutScope, reviewerId: string, ask: () => HoldoutAnswer): HoldoutAnswer {
    let t: HoldoutTicket | null = null, subject: string | null = null;
    return this.#recorded(() => {
      if (questionIssues(q).length) refuse('QUESTION_INVALID', 'the question does not have the known form or is too long');
      if ([...q.texts, ...q.names].reduce((n, x) => n + x.length, 0) > MAX_CHARS || q.texts.length + q.names.length > MAX_TEXTS) refuse('QUESTION_TOO_LARGE', 'the question is longer than a lesson can be');
      if (digestOf(q.scope) !== digestOf(scope) || digestOf({ texts: q.texts, names: q.names }) !== q.subject) refuse('QUESTION_INVALID', 'the question is about another set or does not match its digest');
      subject = q.subject;
      const key = digestOf(scope), now = this.#o.clock.nowMs();
      const rows = this.#db.all('SELECT body, proof, used_at FROM tickets WHERE scope = ? AND subject = ? ORDER BY rowid', [key, q.subject]).map((r) => ({ ticket: JSON.parse(String(r['body'])) as HoldoutTicket, proof: JSON.parse(String(r['proof'])) as unknown, used: r['used_at'] !== null }));
      const open = rows.filter((r) => !r.used), live = open.find((r) => now < parseUtc(r.ticket.expiresAt));
      if (!live) { t = rows.at(-1)?.ticket ?? null; return refuse(!rows.length ? 'NOT_AUTHORIZED' : open.length ? 'TICKET_EXPIRED' : 'TICKET_USED', 'there is no open permission for exactly this question'); }
      t = live.ticket;
      const controller = this.#parties(t, live.proof, reviewerId);
      const count = (sql: string, ...p: string[]): number => Number(this.#db.get(sql, p)!['n']);
      if (count("SELECT count(*) AS n FROM (SELECT DISTINCT subject FROM questions WHERE pack = ? AND controller = ? AND verdict = 'overlap')", String(scope.pack), controller) >= this.limits.overlapsPerController) refuse('REQUESTER_LOCKED', 'too many texts of this controller came from sealed cases');
      const before = this.#db.get('SELECT verdict FROM questions WHERE scope = ? AND subject = ?', [key, q.subject]), runs = runsOf(q.texts, String(scope.pack));
      if (!before) {
        if (count('SELECT count(*) AS n FROM questions WHERE scope = ?', key) >= this.limits.perCandidate) refuse('CANDIDATE_BUDGET_SPENT', 'this candidate has no question left');
        const known = this.#db.get('SELECT subject FROM questions WHERE pack = ? AND subject = ?', [String(scope.pack), q.subject]);
        if (!known && count('SELECT count(DISTINCT subject) AS n FROM questions WHERE pack = ?', String(scope.pack)) >= this.limits.perPack) refuse('PACK_BUDGET_SPENT', 'this pack has no question left');
        // Someone who edits a refused text until it passes learns which words were sealed.
        if (this.#db.all("SELECT runs FROM questions WHERE pack = ? AND subject <> ? AND verdict = 'overlap'", [String(scope.pack), q.subject]).some((r) => variant(runs, JSON.parse(String(r['runs'])) as string[]))) refuse('PROBING', 'this is a variant of a text that was refused');
      }
      const got = ask(), verdict = got.receipt.verdict;
      if (before && before['verdict'] !== verdict) refuse('LEDGER_DAMAGED', 'the same question has another answer than before');
      this.#db.run('UPDATE tickets SET used_at = ? WHERE id = ?', [nowUtc(this.#o.clock), t.id]);
      if (!before) this.#db.run('INSERT INTO questions VALUES (?, ?, ?, ?, ?, ?, ?)', [key, String(scope.pack), q.subject, controller, verdict, JSON.stringify(runs), nowUtc(this.#o.clock)]);
      this.#audit({ event: 'answered', ticket: t, verdict, charged: !before });
      return got;
    }, () => ({ ticket: t, subject }));
  }

  /** The work and its record are one step. A refusal undoes the work and is then recorded alone. */
  #recorded<T>(work: () => T, about: () => { ticket: HoldoutTicket | null; subject: string | null }): T {
    try { return this.#db.transaction(work); } catch (e) {
      const { ticket, subject } = about();
      this.#db.transaction(() => { this.#audit({ event: 'refused', ticket, subject, verdict: null, charged: false, code: e instanceof AxalError ? e.code : 'FAILED' }); });
      throw e;
    }
  }
  #audit(x: { event: AuditEntry['event']; ticket: HoldoutTicket | null; subject?: string | null; verdict: AuditEntry['verdict']; charged: boolean; code?: string }): void {
    const last = this.#db.get('SELECT seq, digest FROM audit ORDER BY seq DESC LIMIT 1'), seq = Number(last?.['seq'] ?? 0) + 1, previous = String(last?.['digest'] ?? START);
    const body = canonicalize({ at: nowUtc(this.#o.clock), event: x.event, code: x.code ?? null, ticket: x.ticket?.id ?? null, lesson: x.ticket?.lesson ?? null, subject: x.ticket?.subject ?? x.subject ?? null, requester: x.ticket?.requesterId ?? null, verdict: x.verdict, charged: x.charged } satisfies AuditEntry);
    this.#db.run('INSERT INTO audit VALUES (?, ?, ?, ?)', [seq, previous, digestOf([seq, previous, body]), body]);
  }

  audit(): AuditEntry[] { return this.#db.all('SELECT body FROM audit ORDER BY seq').map((r) => JSON.parse(String(r['body'])) as AuditEntry); }
  /** Keep it outside. The ledger cannot show by itself that its last lines are gone. */
  head(): AuditHead { const r = this.#db.get('SELECT seq, digest FROM audit ORDER BY seq DESC LIMIT 1'); return { entries: Number(r?.['seq'] ?? 0), digest: String(r?.['digest'] ?? START) }; }
  /** Whether every line follows from the one before, and the line that a kept head names is still there. */
  auditHolds(kept: AuditHead = { entries: 0, digest: START }): boolean {
    let previous: string = START, n = 0, found = kept.entries === 0 && kept.digest === START;
    for (const r of this.#db.all('SELECT seq, previous, digest, body FROM audit ORDER BY seq')) {
      n += 1;
      if (Number(r['seq']) !== n || r['previous'] !== previous || r['digest'] !== digestOf([n, previous, String(r['body'])])) return false;
      previous = String(r['digest']);
      if (n === kept.entries && previous === kept.digest) found = true;
    }
    return found;
  }
  /** For the operator on the private side. */
  left(scope: HoldoutScope): { candidate: number; pack: number } {
    const n = (sql: string, p: string): number => Number(this.#db.get(sql, [p])!['n']);
    return { candidate: Math.max(0, this.limits.perCandidate - n('SELECT count(*) AS n FROM questions WHERE scope = ?', digestOf(scope))), pack: Math.max(0, this.limits.perPack - n('SELECT count(DISTINCT subject) AS n FROM questions WHERE pack = ?', String(scope.pack))) };
  }
  close(): void { this.#db.close(); }
}

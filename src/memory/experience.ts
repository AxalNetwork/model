import { assertRecord, AxalError, canonicalize, decisionRefusal, digestOf, nowUtc, type Clock, type ContractRecord, type Database, type Decision, type Migration, type OperationReceipt, type Review } from '#shared';
import type { LedgerEntry } from '../intake/index.ts';
import { apart, authentic, checkAdmission, checkEvidence, checkHoldout, checkRights, isWithdrawn, RESOLVE, writersOf, type Bundle, type Trust } from './admission.ts';
import { refuse } from './error.ts';
import type { HoldoutCheck } from './holdout-port.ts';
import { isNegative, type Lesson } from './lesson.ts';
import { assertLedger, markOf, overlaps, selectLessons, staleReason, type CodeState, type Found, type Mark, type Query } from './lookup.ts';

/** Only `verified` is ever served. Nothing returns to `verified` without a new decision. */
export type LessonState = 'staged' | 'verified' | 'declined' | 'stale' | 'conflicting' | 'superseded' | 'withdrawn';
export type Tombstone = { id: string; digest: string; code: string; at: string };
export type Staged = { id: string; state: LessonState; /** Current lessons on the same symbols, for the reviewer to compare. */ related: string[] };
export type ForgetReceipt = { lessons: string[]; records: number; remaining: number; ledger: Mark; /** False while another connection keeps removed text in the log. Run it again later. */ cleared: boolean };

const MIGRATIONS: readonly Migration[] = [{
  id: 1, name: 'verified experience',
  sql: `CREATE TABLE lessons (id TEXT PRIMARY KEY, topic TEXT NOT NULL, state TEXT NOT NULL, since TEXT NOT NULL, body TEXT NOT NULL, review TEXT, decision TEXT) STRICT;
  CREATE INDEX lessons_by_state ON lessons (state, topic);
  CREATE TABLE lesson_records (lesson TEXT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (lesson, id)) STRICT;
  CREATE TABLE tombstones (id TEXT PRIMARY KEY, digest TEXT NOT NULL, code TEXT NOT NULL, at TEXT NOT NULL) STRICT;
  CREATE TABLE lesson_events (seq INTEGER PRIMARY KEY, lesson TEXT NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL UNIQUE) STRICT;
  CREATE TRIGGER lesson_events_no_update BEFORE UPDATE ON lesson_events BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;
  CREATE TRIGGER lesson_events_no_delete BEFORE DELETE ON lesson_events BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;
  CREATE TABLE marks (name TEXT PRIMARY KEY, seq INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;`,
}];
const GENESIS: string = digestOf('axal memory');

export type ExperienceOptions = { clock: Clock; trust: Trust; guard: HoldoutCheck | null; /** The file must exist already. */ readOnly?: boolean };

/** The verified-experience store. A lesson enters as `staged`, which no reader can see. */
export class ExperienceStore {
  readonly #db: Database; readonly #o: ExperienceOptions;
  constructor(db: Database, options: ExperienceOptions) { this.#db = db; this.#o = options; if (!options.readOnly) db.migrate('memory_experience', MIGRATIONS); }

  stage(value: Lesson, records: readonly ContractRecord[], ledger: LedgerEntry[]): Staged {
    this.#see(ledger);
    const l = checkEvidence(value, records, this.#o.trust.project);
    if (isWithdrawn(l, records, ledger)) refuse('SOURCE_WITHDRAWN', 'a source behind the lesson was withdrawn');
    checkRights(l, records, this.#o.trust, this.#now());
    checkHoldout(l, records, this.#o.guard);
    return this.#db.transaction(() => {
      if (this.#db.get('SELECT 1 FROM tombstones WHERE id=?', [l.id])) refuse('TOMBSTONED', 'this lesson was forgotten and cannot return');
      const known = this.#db.get('SELECT state FROM lessons WHERE id=?', [l.id]);
      if (!known) {
        this.#db.run('INSERT INTO lessons VALUES (?,?,?,?,?,NULL,NULL)', [l.id, l.topic, 'staged', this.#now(), canonicalize(l)]);
        for (const r of records) this.#db.run('INSERT INTO lesson_records VALUES (?,?,?)', [l.id, r.id, canonicalize(r)]);
        this.#log(l.id, 'staged', 'STAGED', l.author);
      }
      const sym = new Set(l.scope.symbols.map((s) => `${s.path}\n${s.name}`));
      const related = this.#load(['verified', 'conflicting']).filter((b) => b.lesson.id !== l.id && b.lesson.scope.symbols.some((s) => sym.has(`${s.path}\n${s.name}`))).map((b) => b.lesson.id);
      return { id: l.id, state: (known?.['state'] ?? 'staged') as LessonState, related };
    });
  }

  /**
   * Admits a staged lesson. A lesson on the same topic that says otherwise, and is not named in `supersedes`,
   * is not overruled: both stop being served until `resolve`.
   */
  admit(id: string, review: Review, decision: Decision, ledger: LedgerEntry[]): { state: LessonState; conflicts: string[]; superseded: string[] } {
    this.#see(ledger);
    return this.#db.transaction(() => {
      const { lesson: l, records } = this.#one(id, ['staged']), b: Bundle = { lesson: l, records, review, decision };
      checkEvidence(l, records, this.#o.trust.project);
      checkAdmission(b, this.#o.trust, this.#now(), this.#o.trust.policyVersion);
      if (isWithdrawn(l, records, ledger)) refuse('SOURCE_WITHDRAWN', 'a source behind the lesson was withdrawn');
      checkHoldout(l, records, this.#o.guard);
      const old = l.supersedes.map((s) => { const row = this.#db.get('SELECT state, body FROM lessons WHERE id=?', [s]); return row && row['state'] !== 'staged' && (JSON.parse(String(row['body'])) as Lesson).topic === l.topic ? s : refuse('SUPERSEDES_UNKNOWN', 'the lesson replaces one that is unknown, not reviewed or about another topic'); });
      this.#db.run('UPDATE lessons SET review=?, decision=? WHERE id=?', [canonicalize(review), canonicalize(decision), id]);
      // A lesson past its date is out of service, so it cannot stop a new one.
      for (const x of this.#load(['verified', 'conflicting'])) if (this.#expired(x)) this.#set(x.lesson.id, 'stale', 'EXPIRED', 'system:memory');
      const conflicts = this.#load(['verified', 'conflicting']).filter((x) => !old.includes(x.lesson.id) && disagree(l, x.lesson)).map((x) => x.lesson.id);
      for (const s of old) this.#set(s, 'superseded', 'SUPERSEDED', decision.actor.id);
      const state: LessonState = conflicts.length ? 'conflicting' : 'verified';
      this.#set(id, state, conflicts.length ? 'CONFLICT' : 'ADMITTED', decision.actor.id);
      for (const c of conflicts) this.#set(c, 'conflicting', 'CONFLICT', decision.actor.id);
      return { state, conflicts, superseded: old };
    });
  }

  decline(id: string, review: Review): void {
    const r = assertRecord(review, { project: this.#o.trust.project, kind: 'Review' });
    this.#db.transaction(() => {
      const { lesson: l, records } = this.#one(id, ['staged']), writers = writersOf(l, records);
      if (r.verdict !== 'rejected' || r.subject.id !== id || r.subject.digest !== l.digest || r.authorId !== l.author
        || writers.has(r.actor.id) || !apart(this.#o.trust, r.actor.id, writers) || !authentic(this.#o.trust, r)) refuse('REVIEW_NOT_ACCEPTED', 'no independent rejection covers exactly this lesson');
      this.#set(id, 'declined', 'DECLINED', r.actor.id);
    });
  }

  /**
   * A person picks one side of a conflict. The decision is about the winner and links every lesson that loses,
   * with `supersedes`. So it cannot be used again on a rival that nobody had seen.
   */
  resolve(winner: string, decision: Decision): string[] {
    return this.#db.transaction(() => {
      const w = this.#one(winner, ['conflicting']), d = this.#person(decision, w, RESOLVE);
      const rivals = this.#load(['conflicting']).filter((x) => disagree(w.lesson, x.lesson)), losers = rivals.map((x) => x.lesson.id);
      const named = d.links.filter((x) => x.rel === 'supersedes').map((x) => `${x.id} ${x.digest}`).sort();
      if (named.join() !== rivals.map((x) => `${x.lesson.id} ${x.lesson.digest}`).sort().join()) refuse('ADMISSION_REFUSED', 'the decision does not name exactly the lessons that lose');
      if (rivals.some((x) => writersOf(x.lesson, x.records).has(d.actor.id) || !apart(this.#o.trust, d.actor.id, writersOf(x.lesson, x.records)))) refuse('SELF_PROMOTION', 'an author of either side cannot settle the conflict');
      for (const x of losers) this.#set(x, 'superseded', 'CONFLICT_LOST', d.actor.id);
      this.#set(winner, 'verified', 'CONFLICT_WON', d.actor.id);
      return losers;
    });
  }

  /** Records what changed code already hides from readers, so that a later revert does not bring a lesson back unseen. */
  refresh(code: CodeState): { id: string; code: string }[] {
    return this.#db.transaction(() => this.#load(['verified', 'conflicting']).flatMap((b) => {
      const l = b.lesson;
      if (l.scope.repository !== code.repository) return [];
      const why = this.#expired(b) ? 'EXPIRED' : staleReason(l, code, b.records);
      // A gap in the facts hides a lesson from readers. It is no reason to retire it for good.
      if (!why || (why === 'CHANGE_NOT_IN_CODE' || why === 'PATCH_NOW_IN_CODE') && code.change!(l.change!) === null) return [];
      this.#set(l.id, 'stale', why, 'system:memory');
      return [{ id: l.id, code: why }];
    }));
  }

  /**
   * Asks the guard about every lesson in service again. Do this when a new set is sealed: a lesson that was clear of the
   * old one may give away a case of the new one. If the guard cannot answer, nothing changes and the call fails.
   */
  recheckHoldout(): string[] {
    const hit = this.#load(['verified', 'conflicting']).filter((b) => { try { checkHoldout(b.lesson, b.records, this.#o.guard); return false; } catch (e) { if (e instanceof AxalError && e.code === 'HOLDOUT_OVERLAP') return true; throw e; } }).map((b) => b.lesson.id);
    this.#db.transaction(() => { for (const id of hit) this.#set(id, 'stale', 'HOLDOUT_OVERLAP', 'system:memory'); });
    return hit;
  }

  /** The same test on the same input now ends differently, so the lesson no longer describes what happens. */
  contradict(id: string, replay: OperationReceipt): void {
    const r = assertRecord(replay, { project: this.#o.trust.project, kind: 'OperationReceipt' });
    this.#db.transaction(() => {
      const { lesson: l, records } = this.#one(id, ['verified', 'conflicting']);
      const was = records.filter((x): x is OperationReceipt => x.kind === 'OperationReceipt' && (l.tests.some((t) => t.receipt === x.id) || l.failedAttempts.some((a) => a.receipt === x.id)))
        .find((x) => x.operation === r.operation && x.inputDigest === r.inputDigest);
      const ended = (s: string) => s === 'succeeded' || s === 'failed';
      if (!was || !ended(r.status) || was.status === r.status) refuse('NOT_A_REPLAY', 'the receipt does not repeat a run behind this lesson, or it ended the same way');
      this.#set(id, 'stale', 'CONTRADICTED_BY_REPLAY', r.actor.id);
    });
  }

  lookup(q: Omit<Query, 'now'>): Found[] {
    return selectLessons(this.#load(['verified']), q, this.#o.trust, this.seen(), this.#o.clock);
  }
  /** Verified lessons with their evidence, for a generation. Withdrawn, expired or revoked ones are left out. */
  verified(ledger: LedgerEntry[]): Bundle[] {
    assertLedger(ledger, this.seen());
    return this.#load(['verified']).filter((b) => {
      if (isWithdrawn(b.lesson, b.records, ledger)) return false;
      try { checkAdmission(b, this.#o.trust, this.#now(), b.decision.policyVersion); return true; } catch { return false; }
    });
  }

  /**
   * Removes every lesson that rests on a withdrawn source, whatever its state. Reads were blocked before this
   * ran. With `idleSince`, lessons out of service for that long go too. The tombstone keeps an id, a digest, a code and a time, and none of the text.
   */
  purge(ledger: LedgerEntry[], idleSince?: string): ForgetReceipt {
    const receipt = this.#db.transaction(() => {
      this.#see(ledger);
      const hit = () => this.#load(null).filter((b) => isWithdrawn(b.lesson, b.records, ledger));
      const out = this.#forget(hit().map((b) => b.lesson.id), 'SOURCE_WITHDRAWN', 'system:memory');
      if (idleSince) { const old = this.#forget(this.#idle(idleSince), 'RETENTION', 'system:memory'); out.lessons.push(...old.lessons); out.records += old.records; }
      return { ...out, remaining: hit().length, ledger: markOf(ledger) };
    });
    return { ...receipt, cleared: scrub(this.#db) };
  }
  /** Removes named lessons, or those that left service or never entered it before `cutoff`. */
  forget(what: { ids: string[] } | { idleSince: string }, by: string): Omit<ForgetReceipt, 'remaining' | 'ledger'> {
    const out = this.#db.transaction(() => {
      const ids = 'ids' in what ? what.ids : this.#idle(what.idleSince);
      return this.#forget(ids, 'ids' in what ? 'FORGOTTEN' : 'RETENTION', by);
    });
    return { ...out, cleared: scrub(this.#db) };
  }

  state(id: string): LessonState | 'forgotten' | null {
    const r = this.#db.get('SELECT state FROM lessons WHERE id=?', [id]);
    return r ? (r['state'] as LessonState) : this.tombstones().some((t) => t.id === id) ? 'forgotten' : null;
  }
  tombstones(): Tombstone[] { return this.#db.all('SELECT id, digest, code, at FROM tombstones ORDER BY id') as unknown as Tombstone[]; }
  history(id: string): { state: string; code: string; by: string; at: string }[] { return this.#db.all('SELECT state, code, by, at FROM lesson_events WHERE lesson=? ORDER BY seq', [id]) as never; }
  /** The newest withdrawal this store has seen. */
  seen(): Mark { return seenBy(this.#db); }

  /** Finds an edited log, a state that the log does not explain, and damaged storage. */
  problems(): string[] {
    const out = this.#db.integrityProblems(), last = new Map<string, string>();
    let previous: string = GENESIS;
    for (const e of this.#db.all('SELECT * FROM lesson_events ORDER BY seq')) {
      const { digest, ...body } = { ...e };
      if (body['previous'] !== previous || digestOf(body) !== digest) out.push(`event ${String(e['seq'])} was changed`);
      previous = String(digest); last.set(String(e['lesson']), String(e['state']));
    }
    for (const r of this.#db.all('SELECT id, state FROM lessons')) if (last.get(String(r['id'])) !== r['state']) out.push(`${String(r['id'])} has a state that the log does not explain`);
    return out;
  }

  #now() { return nowUtc(this.#o.clock); }
  #expired(b: Bundle) { const now = this.#now(); return now >= b.lesson.expiresAt || now >= b.decision.expiresAt!; }
  #person(decision: Decision, { lesson: l, records }: Bundle, action: string): Decision {
    const d = assertRecord(decision, { project: this.#o.trust.project, kind: 'Decision' });
    const no = decisionRefusal(d, { subject: l, action, policyVersion: this.#o.trust.policyVersion, now: this.#now() });
    if (no || d.decisionType !== 'memory_admission' || d.actor.type !== 'human') refuse('ADMISSION_REFUSED', 'no person has decided this');
    if (writersOf(l, records).has(d.actor.id)) refuse('SELF_PROMOTION', 'the author of a lesson or of its change cannot decide on it');
    if (!authentic(this.#o.trust, d)) refuse('NOT_AUTHENTIC', 'the decision is not authentic or was withdrawn');
    if (!apart(this.#o.trust, d.actor.id, writersOf(l, records))) refuse('SELF_PROMOTION', 'whoever decides is not independent of everyone who wrote the lesson or its change');
    return d;
  }
  #see(ledger: LedgerEntry[]) { this.#db.transaction(() => remember(this.#db, ledger)); }
  #set(id: string, state: LessonState, code: string, by: string) { this.#db.run('UPDATE lessons SET state=?, since=? WHERE id=?', [state, this.#now(), id]); this.#log(id, state, code, by); }
  #log(lesson: string, state: string, code: string, by: string) {
    const prev = this.#db.get('SELECT seq, digest FROM lesson_events ORDER BY seq DESC LIMIT 1');
    const body = { seq: Number(prev?.['seq'] ?? 0) + 1, lesson, state, code, by, at: this.#now(), previous: String(prev?.['digest'] ?? GENESIS) };
    this.#db.run('INSERT INTO lesson_events VALUES (?,?,?,?,?,?,?,?)', [body.seq, lesson, state, code, by, body.at, body.previous, digestOf(body)]);
  }
  /** A lesson past its date left service, even if nothing has noticed yet. Its idle time begins now. */
  #idle(cutoff: string): string[] {
    for (const b of this.#load(['verified', 'conflicting'])) if (this.#expired(b)) this.#set(b.lesson.id, 'stale', 'EXPIRED', 'system:memory');
    return this.#db.all("SELECT id FROM lessons WHERE state NOT IN ('verified','conflicting') AND since < ? ORDER BY id", [cutoff]).map((r) => String(r['id']));
  }
  #forget(ids: string[], code: string, by: string) {
    let records = 0;
    const gone: string[] = [];
    for (const id of ids) {
      const row = this.#db.get('SELECT body FROM lessons WHERE id=?', [id]);
      if (!row) continue;
      records += Number(this.#db.get('SELECT count(*) n FROM lesson_records WHERE lesson=?', [id])!['n']);
      this.#db.run('DELETE FROM lessons WHERE id=?', [id]);
      this.#db.run('INSERT INTO tombstones VALUES (?,?,?,?)', [id, (JSON.parse(String(row['body'])) as Lesson).digest, code, this.#now()]);
      this.#log(id, 'forgotten', code, by);
      gone.push(id);
    }
    return { lessons: gone, records };
  }
  #one(id: string, states: LessonState[]) {
    const r = this.#db.get('SELECT state FROM lessons WHERE id=?', [id]);
    if (!r) refuse('LESSON_MISSING', 'no such lesson');
    if (!states.includes(r!['state'] as LessonState)) refuse('LESSON_STATE', `the lesson is ${String(r!['state'])}`);
    return this.#read(this.#db.get('SELECT * FROM lessons WHERE id=?', [id])!);
  }
  #load(states: LessonState[] | null): Bundle[] {
    const rows = states ? this.#db.all(`SELECT * FROM lessons WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY id`, states) : this.#db.all('SELECT * FROM lessons ORDER BY id');
    return rows.map((r) => this.#read(r));
  }
  #read(r: Record<string, unknown>): Bundle {
    const parse = (v: unknown) => (v === null ? null : JSON.parse(String(v)));
    try {
      return { lesson: parse(r['body']), review: parse(r['review']), decision: parse(r['decision']), records: this.#db.all('SELECT body FROM lesson_records WHERE lesson=? ORDER BY id', [String(r['id'])]).map((x) => parse(x['body'])) };
    } catch (cause) { throw new AxalError('MEMORY_TAMPERED', 'a stored lesson cannot be read', { cause }); }
  }
}

export const seenBy = (db: Database): Mark => { const r = db.get("SELECT seq, digest FROM marks WHERE name='ledger'"); return r ? { seq: Number(r['seq']), digest: String(r['digest']) } : { seq: 0, digest: 'genesis' }; };
/** Checks the ledger and keeps its position, so that an older one is refused from now on. It never moves back. */
export function remember(db: Database, ledger: LedgerEntry[]): void {
  const seen = seenBy(db), m = markOf(ledger);
  assertLedger(ledger, seen);
  if (m.seq > seen.seq) db.run("INSERT INTO marks VALUES ('ledger',?,?) ON CONFLICT(name) DO UPDATE SET seq=excluded.seq, digest=excluded.digest", [m.seq, m.digest]);
}
/** Removed text must leave the free pages and the write-ahead log too. Another open reader can prevent the second. */
export function scrub(db: Database): boolean { db.run('VACUUM'); return Number(db.all('PRAGMA wal_checkpoint(TRUNCATE)')[0]?.['busy'] ?? 1) === 0; }

/** One topic, overlapping files, and answers that cannot both be followed. */
export function disagree(a: Lesson, b: Lesson): boolean {
  if (a.id === b.id || a.scope.repository !== b.scope.repository) return false;
  // The same commit cannot be both the fix and the mistake, whatever the topics are called.
  if (a.change && a.change === b.change && isNegative(a.kind) !== isNegative(b.kind)) return true;
  if (a.topic !== b.topic || !overlaps(a.scope.paths, b.scope.paths)) return false;
  return !isNegative(a.kind) && !isNegative(b.kind) && (a.change !== b.change || a.guidance !== b.guidance);
}

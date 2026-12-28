import { AxalError, canonicalize, digestOf, nowUtc, openDatabase, parseUtc, toUtc, type Clock, type Database, type Migration } from '#shared';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isRevoked, type LedgerEntry } from '../intake/index.ts';
import { EvidenceStore } from '../retrieval/index.ts';
import type { Trust } from './admission.ts';
import { refuse } from './error.ts';
import { ExperienceStore, remember, scrub } from './experience.ts';
import { holdoutFile, type HoldoutFile, type SealedCase } from './holdout.ts';
import type { HoldoutCheck } from './holdout-port.ts';
import { markOf, readLedger, type Mark } from './lookup.ts';

export type StoreName = 'research' | 'commit_graph' | 'task_cache' | 'experience' | 'evaluation';
export type Role = 'reader' | 'curator' | 'reviewer' | 'operator' | 'scorer';
type Access = 'read' | 'write' | null;
const DAY = 86_400_000;

/**
 * Five files, one rule set. A store that a role cannot open has no handle in that process. This table is the
 * second fence. The first is that each role runs as its own user and can only reach its own files.
 */
export const STORES: Record<StoreName, { access: Record<Role, Access>; retentionMs: number | null; retention: string; revocation: string }> = {
  research: { access: { reader: 'read', curator: 'read', reviewer: 'read', operator: 'write', scorer: null }, retentionMs: null, retention: 'While its rights last.', revocation: 'Blocked at read. The purge removes text, index, vectors and answers.' },
  commit_graph: { access: { reader: 'read', curator: 'read', reviewer: 'read', operator: 'write', scorer: null }, retentionMs: null, retention: 'While its commit is pinned.', revocation: 'As for research, by repository key.' },
  task_cache: { access: { reader: 'write', curator: null, reviewer: null, operator: 'write', scorer: null }, retentionMs: DAY, retention: 'At most one day.', revocation: 'Blocked at read by source or bytes, then deleted.' },
  experience: { access: { reader: 'read', curator: 'write', reviewer: 'write', operator: 'write', scorer: null }, retentionMs: 180 * DAY, retention: 'Lessons out of service go after 180 days.', revocation: 'Blocked at read. The purge leaves a tombstone without text.' },
  evaluation: { access: { reader: null, curator: null, reviewer: null, operator: null, scorer: 'write' }, retentionMs: null, retention: 'Until the set is retired.', revocation: 'The scorer retires the case.' },
};

export type MemoryOptions = { root: string; role: Role; clock: Clock; trust: Trust; guard?: HoldoutCheck | null };

/** What one role may touch. Asking for anything else is refused before a file is opened. */
export class Memory {
  readonly #o: MemoryOptions; readonly #open: { close(): void }[] = [];
  constructor(options: MemoryOptions) { this.#o = options; mkdirSync(options.root, { recursive: true, mode: 0o700 }); }
  #path(store: StoreName, need: 'read' | 'write'): string {
    const have = STORES[store].access[this.#o.role];
    if (have !== 'write' && have !== need) refuse('STORE_FORBIDDEN', `${this.#o.role} may not ${need} ${store}`);
    return join(this.#o.root, `${store.replace('_', '-')}.sqlite`);
  }
  #db(store: StoreName, need: 'read' | 'write'): Database { const db = openDatabase(this.#path(store, need), { clock: this.#o.clock, readOnly: need === 'read' }); this.#open.push(db); return db; }
  #evidence(store: StoreName, lane: 'research' | 'code', need: 'read' | 'write'): EvidenceStore { const s = new EvidenceStore(this.#path(store, need), { lanes: [lane], readOnly: need === 'read' }); this.#open.push(s); return s; }

  research(need: 'read' | 'write' = 'read') { return this.#evidence('research', 'research', need); }
  commitGraph(need: 'read' | 'write' = 'read') { return this.#evidence('commit_graph', 'code', need); }
  taskCache(taskId: string) { return new TaskCache(this.#db('task_cache', 'write'), this.#o.clock, taskId); }
  /** Read only: `lookup` and nothing that changes a lesson. */
  lessons(): Pick<ExperienceStore, 'lookup' | 'state' | 'history' | 'tombstones' | 'seen'> {
    const s = new ExperienceStore(this.#db('experience', 'read'), { clock: this.#o.clock, trust: this.#o.trust, guard: null, readOnly: true });
    return { lookup: (q) => s.lookup(q), state: (id) => s.state(id), history: (id) => s.history(id), tombstones: () => s.tombstones(), seen: () => s.seen() };
  }
  experience() { return new ExperienceStore(this.#db('experience', 'write'), { clock: this.#o.clock, trust: this.#o.trust, guard: this.#o.guard ?? null }); }
  evaluation() { return new SealedStore(this.#db('evaluation', 'write')); }
  close() { for (const s of this.#open.splice(0)) s.close(); }

  /** Removes withdrawn material, and what is past its rights or its lifetime, from every store this role can write. One failure does not hide the others. */
  purge(read: () => LedgerEntry[]): { complete: boolean; stores: Record<string, { ok: boolean; removed: number; remaining: number; code?: string }>; ledger: Mark } {
    const ledger = readLedger(read), stores: Record<string, { ok: boolean; removed: number; remaining: number; code?: string }> = {}, now = nowUtc(this.#o.clock);
    const run = (name: StoreName, f: () => { removed: number; remaining: number; cleared?: boolean }) => {
      try { const { cleared = true, ...r } = f(); stores[name] = { ok: r.remaining === 0 && cleared, ...r, ...(cleared ? {} : { code: 'TEXT_STILL_IN_LOG' }) }; } catch (e) { stores[name] = { ok: false, removed: 0, remaining: -1, code: e instanceof AxalError ? e.code : 'STORAGE_FAILED' }; }
    };
    run('research', () => { const r = this.research('write').purge(ledger, now); return { removed: r.chunks, remaining: r.remaining }; });
    run('commit_graph', () => { const r = this.commitGraph('write').purge(ledger, now); return { removed: r.chunks, remaining: r.remaining }; });
    let forgotten: string[] = [];
    run('experience', () => { const e = this.experience(), r = e.purge(ledger, toUtc(this.#o.clock.nowMs() - STORES.experience.retentionMs!)); forgotten = e.tombstones().map((t) => t.id); return { removed: r.lessons.length, remaining: r.remaining, cleared: r.cleared }; });
    run('task_cache', () => TaskCache.purge(this.#db('task_cache', 'write'), ledger, forgotten, now));
    return { complete: Object.values(stores).every((s) => s.ok), stores, ledger: markOf(ledger) };
  }
}

const CACHE: readonly Migration[] = [{
  id: 1, name: 'task cache',
  sql: `CREATE TABLE cache (task TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL, sources TEXT NOT NULL, lessons TEXT NOT NULL, expires_at TEXT NOT NULL, PRIMARY KEY (task, key)) STRICT;
  CREATE TABLE marks (name TEXT PRIMARY KEY, seq INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;`,
}];
/** What a cached value came from. Without it, a withdrawal could not find the copy. */
export type CacheOrigin = {
  /** With the digest of the whole file, as `toRecords` returns it. A bare key counts as unknown bytes, so any withdrawal that names bytes hides the value. */
  sources: (string | { key: string; file: string | null; /** The place in a document, as in `page 3`. Without it, a file with a held page hides the value. */ at?: string })[];
  lessons: string[];
};
const gone = (s: CacheOrigin['sources'][number], ledger: LedgerEntry[]): boolean => {
  const { key: sourceKey, file } = typeof s === 'string' ? { key: s, file: null } : s;
  return file ? isRevoked(ledger, { sourceKey, contentDigest: file, use: 'retrieval' }) : ledger.some((r) => isRevoked([r], { sourceKey, use: 'retrieval', ...(r.contentDigest ? { contentDigest: r.contentDigest } : {}) }));
};

/** Working notes of one task. They expire, no other task sees them, and nothing here can become a lesson. */
export class TaskCache {
  readonly #db: Database; readonly #clock: Clock; readonly #task: string;
  constructor(db: Database, clock: Clock, taskId: string) { this.#db = db; this.#clock = clock; this.#task = taskId; db.migrate('memory_cache', CACHE); }
  put(key: string, value: unknown, origin: CacheOrigin, ttlMs: number): void {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > STORES.task_cache.retentionMs!) refuse('CACHE_LIFETIME', 'a cached value lives for at most one day');
    const body = canonicalize(value);
    this.#db.run('INSERT OR REPLACE INTO cache VALUES (?,?,?,?,?,?,?)', [this.#task, key, body, digestOf({ body, origin }), canonicalize(origin.sources), canonicalize(origin.lessons), toUtc(this.#clock.nowMs() + ttlMs)]);
  }
  /**
   * `standing` says whether a lesson is still served. A value built on one that is not counts as absent. `serves` says the same of a source, and the index
   * answers it: a page can be held back later although nobody withdrew the file.
   */
  get(key: string, read: () => LedgerEntry[], standing: (lesson: string) => boolean, serves?: (source: { key: string; file: string | null; at?: string }) => boolean): { value: unknown; trust: 'unreviewed' } | null {
    const ledger = readLedger(read);
    this.#db.transaction(() => remember(this.#db, ledger));
    const r = this.#db.get('SELECT * FROM cache WHERE task=? AND key=?', [this.#task, key]);
    if (!r || this.#clock.nowMs() >= parseUtc(String(r['expires_at']))) return null;
    const sources = JSON.parse(String(r['sources'])) as CacheOrigin['sources'], lessons = JSON.parse(String(r['lessons'])) as string[];
    if (digestOf({ body: String(r['body']), origin: { sources, lessons } }) !== r['digest']) return null;
    if (sources.some((s) => gone(s, ledger)) || !lessons.every(standing)) return null;
    if (serves && !sources.every((s) => serves(typeof s === 'string' ? { key: s, file: null } : s))) return null;
    return { value: JSON.parse(String(r['body'])), trust: 'unreviewed' };
  }
  sweep(): number { return this.#db.run('DELETE FROM cache WHERE expires_at <= ?', [nowUtc(this.#clock)]).changes; }
  static purge(db: Database, ledger: LedgerEntry[], lessons: readonly string[], now: string): { removed: number; remaining: number; cleared: boolean } {
    db.migrate('memory_cache', CACHE);
    const hit = () => db.all('SELECT task, key, sources, lessons, expires_at FROM cache').filter((r) => String(r['expires_at']) <= now || (JSON.parse(String(r['sources'])) as CacheOrigin['sources']).some((s) => gone(s, ledger)) || (JSON.parse(String(r['lessons'])) as string[]).some((l) => lessons.includes(l)));
    const removed = db.transaction(() => {
      remember(db, ledger);
      const rows = hit();
      for (const r of rows) db.run('DELETE FROM cache WHERE task=? AND key=?', [r['task']!, r['key']!]);
      return rows.length;
    });
    return { removed, remaining: hit().length, cleared: scrub(db) };
  }
}

const SEALED: readonly Migration[] = [{ id: 1, name: 'sealed cases', sql: 'CREATE TABLE sealed (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;' }];
/** Sealed evaluation cases. Only the scorer opens it. The one thing that leaves is a file of hashes. */
export class SealedStore {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; db.migrate('memory_evaluation', SEALED); }
  put(c: SealedCase): void { this.#db.run('INSERT OR REPLACE INTO sealed VALUES (?,?)', [c.id, canonicalize(c)]); }
  retire(id: string): boolean { return this.#db.run('DELETE FROM sealed WHERE id=?', [id]).changes === 1; }
  cases(): SealedCase[] { return this.#db.all('SELECT body FROM sealed ORDER BY id').map((r) => JSON.parse(String(r['body'])) as SealedCase); }
  holdout(salt: string): HoldoutFile { return holdoutFile(this.cases(), salt); }
}

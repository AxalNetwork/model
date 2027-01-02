import { systemClock, type Clock } from '#shared';
import { canonicalJson, digestOf, sha256, utcMs, type Chunk, type Locator, ledgerHead, verifyLedger, type LedgerEntry, evaluateRights, isRevoked, type RightsDecision, PDF_PARSER, type HeldPage } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { checkedEmbeddings, dot, unit, type Embedder } from './embed.ts';
import { QUOTES } from './quote.ts';
import { roleOf, type Role } from './rank.ts';
import { HEAD_CHARS, hasNotice, standingOf, type Standing } from './standing.ts';
import { terms, tokens } from './text.ts';
import { Top } from './top.ts';

/** Research documents, code at one commit, and dated observations of running systems. They answer different questions. */
export type Lane = 'research' | 'code' | 'live';
export type SourceInput = {
  /** What rights and revocations refer to. Every file of one repository shares its key. */
  rightsKey: string;
  /** What a citation names: a private source key, or a repository path. */
  sourceId: string;
  lane: Lane; scope: string; revision: string; contentDigest: string; title: string;
  reliability: number; observedAt: string; chunks: Chunk[];
  /** For a PDF: the reader that made the passages, and the pages it held back. */ parser?: string; held?: HeldPage[];
};
export type Reader = {
  principal: string; purpose: string; scopes: string[]; lanes: Lane[];
  /** Limits code to these files. A trailing slash is a whole subtree. Left out, every file in scope counts. */
  paths?: string[];
};
export type Filter = { reader: Reader; now: string; ledger: LedgerEntry[]; commit?: string; liveMaxAgeMs?: number; where?: Where };
/** Narrows a question to some sources. It can only take away: rights and scopes are checked as before. */
export type Where = { lanes?: readonly Lane[]; /** A path ends in a slash when it means everything below it. */ paths?: readonly string[]; /** What a repository file is for. Documents and observations have no role. */ roles?: readonly Role[]; /** File endings without the dot, such as `ts`. */ types?: readonly string[] };
export type Hit = {
  chunkId: string; sourceId: string; rightsKey: string; lane: Lane; revision: string; title: string; reliability: number; observedAt: string;
  text: string; digest: string; /** Of the whole file, which is what a withdrawal can name. */ fileDigest: string; heading: string[]; locator: Locator; score: number;
};
export type Applied = { asOf: string; digest: string; /** Length of its withdrawal list. */ seq: number };
/** With `manifest`, the write counts only while that manifest is the one in force. */
export type PutContext = { purpose: string; now: string; ledger: LedgerEntry[]; manifest?: string };
export type PurgeReceipt = { seq: number; head: string; sources: number; chunks: number; vectors: number; cachedAnswers: number; remaining: number };

type Row = Record<string, unknown>;
type Posting = { ids: Int32Array; tfs: Float64Array; length: number };
export type Found = { hits: (Hit & { passageScore: number; fileScore: number })[]; allowed: number; withheld: number; weights: Map<string, number>; unseen: Set<string>; /** The same two scores for a passage found another way. */ scoresOf: (h: Hit) => { passageScore: number; fileScore: number } };
const HIT = 'SELECT c.chunk_id, c.text, c.heading, c.locator, s.*, c.digest cd FROM chunk c JOIN source s ON s.id=c.source';
const toHit = (r: Row, score: number): Hit => ({ chunkId: r.chunk_id, sourceId: r.source_id, rightsKey: r.rights_key, lane: r.lane, revision: r.revision, title: r.title, reliability: r.reliability, observedAt: r.observed_at, text: r.text, digest: r.cd, fileDigest: r.digest, heading: JSON.parse(r.heading as string), locator: JSON.parse(r.locator as string), score }) as Hit;

const under = (paths: readonly string[], id: string) => paths.some((p) => id === p || (p.endsWith('/') && id.startsWith(p)));
const within = (w: Where, s: Row) => { const id = s.source_id as string; return (!w.lanes || w.lanes.includes(s.lane as Lane)) && (!w.paths || under(w.paths, id)) && (!w.roles || (s.lane === 'code' && w.roles.includes(roleOf(id)))) && (!w.types || w.types.some((t) => id.endsWith(`.${t}`))); };

/**
 * How much the answer cache may hold. `bytes` counts the kept answers as UTF-8, not the file. `largest` is the size above which one answer is never kept.
 * With `entries` or `bytes` at zero nothing is kept.
 */
export type AnswerBudget = { entries: number; bytes: number; largest: number; ttlMs: number };
export const ANSWER_BUDGET: Readonly<AnswerBudget> = { entries: 2_000, bytes: 16 * 1024 * 1024, largest: 256 * 1024, ttlMs: 86_400_000 };

/** SQLITE_BUSY. */
const BUSY = 5;
const SCHEMA = 'retrieval/1';
const TEMP = `CREATE VIRTUAL TABLE IF NOT EXISTS temp.lex_term USING fts5vocab(main, lex, instance);
      CREATE TEMP TABLE IF NOT EXISTS allowed(source INTEGER PRIMARY KEY);`;
const K1 = 1.2, B = 0.75, HEAD_WEIGHT = 2;
/** What a related word is worth beside the word itself. */
const RELATED = 0.4;

export class EvidenceStore {
  readonly #db: DatabaseSync;
  readonly #lanes: readonly Lane[] | null; readonly #readOnly: boolean; readonly #budget: AnswerBudget;
  readonly #clock: Clock;
  readonly #retentionTable: boolean;

  /** `lanes` keeps a file to its own kind of source. A read-only store must exist already, and caches no answers. */
  constructor(path: string, o: { lanes?: readonly Lane[]; readOnly?: boolean; answers?: Partial<AnswerBudget>; clock?: Clock } = {}) {
    this.#budget = { ...ANSWER_BUDGET, ...o.answers };
    if (Object.values(this.#budget).some((n) => !Number.isSafeInteger(n) || n < 0)) throw new RetrievalError('an answer budget is a whole number, zero or more');
    this.#clock = o.clock ?? systemClock;
    this.#lanes = o.lanes ?? null; this.#readOnly = o.readOnly ?? false;
    this.#db = new DatabaseSync(path, { readOnly: this.#readOnly });
    if (this.#readOnly) {
      this.#db.exec(TEMP);
      if (this.#meta('schema') !== SCHEMA) throw new RetrievalError('evidence index has another schema version');
      this.#retentionTable = !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name='answer_retention'").get();
      return;
    }
    this.#retentionTable = true;
    // secure_delete overwrites removed content, so a revoked passage does not linger in free pages.
    this.#db.exec(`PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS source(id INTEGER PRIMARY KEY, rights_key TEXT NOT NULL, source_id TEXT NOT NULL, lane TEXT NOT NULL, scope TEXT NOT NULL, revision TEXT NOT NULL,
        digest TEXT NOT NULL, title TEXT NOT NULL, reliability INTEGER NOT NULL, observed_at TEXT NOT NULL, UNIQUE(source_id, revision)) STRICT;
      CREATE TABLE IF NOT EXISTS decision(id TEXT NOT NULL, rights_key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(id, rights_key)) STRICT;
      CREATE INDEX IF NOT EXISTS decision_key ON decision(rights_key, id);
      CREATE TABLE IF NOT EXISTS chunk(id INTEGER PRIMARY KEY, source INTEGER NOT NULL REFERENCES source(id) ON DELETE CASCADE, chunk_id TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL, digest TEXT NOT NULL, heading TEXT NOT NULL, locator TEXT NOT NULL, length INTEGER NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS chunk_source ON chunk(source);
      CREATE TABLE IF NOT EXISTS vector(chunk INTEGER NOT NULL REFERENCES chunk(id) ON DELETE CASCADE, model TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(chunk, model)) STRICT;
      CREATE TABLE IF NOT EXISTS answer(key TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS answer_source(key TEXT NOT NULL REFERENCES answer(key) ON DELETE CASCADE, rights_key TEXT NOT NULL, PRIMARY KEY(key, rights_key)) STRICT;
      -- The order and size of the kept answers. The triggers keep the totals, also for rows that go with their answer, so no insert has to count.
      CREATE TABLE IF NOT EXISTS answer_order(seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE REFERENCES answer(key) ON DELETE CASCADE, bytes INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS answer_retention(key TEXT PRIMARY KEY REFERENCES answer(key) ON DELETE CASCADE,
        stored_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, CHECK (stored_at < expires_at)) STRICT;
      CREATE INDEX IF NOT EXISTS answer_expiry ON answer_retention(expires_at);
      CREATE INDEX IF NOT EXISTS answer_stored ON answer_retention(stored_at);
      CREATE TABLE IF NOT EXISTS answer_total(id INTEGER PRIMARY KEY CHECK(id=1), entries INTEGER NOT NULL, bytes INTEGER NOT NULL) STRICT;
      INSERT OR IGNORE INTO answer_total VALUES(1, 0, 0);
      CREATE TRIGGER IF NOT EXISTS answer_in AFTER INSERT ON answer_order BEGIN UPDATE answer_total SET entries=entries+1, bytes=bytes+new.bytes; END;
      CREATE TRIGGER IF NOT EXISTS answer_out AFTER DELETE ON answer_order BEGIN UPDATE answer_total SET entries=entries-1, bytes=bytes-old.bytes; END;
      CREATE TABLE IF NOT EXISTS tree(revision TEXT PRIMARY KEY, rights_key TEXT NOT NULL, scope TEXT NOT NULL, paths TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS parsed(source INTEGER PRIMARY KEY REFERENCES source(id) ON DELETE CASCADE, parser TEXT NOT NULL, held TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS suspended(source_id TEXT PRIMARY KEY) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS lex USING fts5(body, head, tokenize="unicode61 remove_diacritics 0");
      ${TEMP}
      INSERT INTO lex(lex, rank) VALUES('secure-delete', 1);`);
    const v = this.#meta('schema');
    if (v === undefined) this.#set('schema', SCHEMA);
    else if (v !== SCHEMA) throw new RetrievalError('evidence index has another schema version');
    // Answers kept by a version without a limit have no place in the order. They are only a cache, so all of it starts again.
    if (this.cachedAnswers !== this.#db.prepare('SELECT count(*) n FROM answer_order').get()!.n) this.#tx(() => this.#db.exec('DELETE FROM answer'));
    this.#tx(() => {
      // Older binaries may leave rows without retention metadata on an otherwise compatible index.
      this.#db.exec('DELETE FROM answer WHERE key NOT IN (SELECT key FROM answer_retention)');
      this.#expire(this.#clock.nowMs());
      if (this.#over(0, 0)) this.#trim(0, 0);
    });
  }
  close() { this.#db.close(); }
  /** These two are asked for every source of every search, so they are prepared once. They keep no result. */
  #metaOf: StatementSync | null = null; #decisionsOf: StatementSync | null = null;
  #meta(key: string) { return (this.#metaOf ??= this.#db.prepare('SELECT value FROM meta WHERE key=?')).get(key)?.value as string | undefined; }
  #set(key: string, value: string) { this.#db.prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value); }
  #tx<T>(f: () => T): T { this.#db.exec('BEGIN IMMEDIATE'); try { const r = f(); this.#db.exec('COMMIT'); return r; } catch (e) { this.#db.exec('ROLLBACK'); throw e; } }
  /** Size of the index on disk, or in memory for a store without a file. */
  get bytes(): number { const n = (p: string) => Number(Object.values(this.#db.prepare(`PRAGMA ${p}`).get()!)[0]); return n('page_count') * n('page_size'); }
  /** Changes whenever the index does, so an answer cached against older contents is not found again. */
  get generation(): number { return Number(this.#meta('generation') ?? 0); }
  /** Answers cached against older contents can never be found again, so their text goes at once. */
  #bump() { this.#db.exec('DELETE FROM answer'); this.#set('generation', String(this.generation + 1)); }

  /** The newest ledger position this index has seen. A caller holding an older ledger is refused. */
  assertCurrent(ledger: LedgerEntry[]): void {
    verifyLedger(ledger);
    const seq = Number(this.#meta('ledger_seq') ?? 0);
    if (ledger.length < seq || (seq > 0 && ledger[seq - 1]!.digest !== this.#meta('ledger_digest'))) throw new RetrievalError('revocation ledger is older than this index or belongs to another history');
  }

  /** Remembers the newest ledger, so that an older one is refused from now on. It never moves back. */
  #see(ledger: LedgerEntry[]): void {
    this.assertCurrent(ledger);
    if (ledger.length > Number(this.#meta('ledger_seq') ?? 0)) { this.#set('ledger_seq', String(ledger.length)); this.#set('ledger_digest', ledgerHead(ledger).digest); }
  }
  /** Installs the current withdrawal head before slow cleanup or a restore. Older readers fail immediately. */
  fenceWithdrawals(ledger: LedgerEntry[]): { head: ReturnType<typeof ledgerHead>; cachedAnswers: number } {
    return this.#tx(() => {
      const previous = Number(this.#meta('ledger_seq') ?? 0);
      this.#see(ledger);
      const cachedAnswers = ledger.length > previous ? this.cachedAnswers : 0;
      if (ledger.length > previous) this.#bump();
      return { head: ledgerHead(ledger), cachedAnswers };
    });
  }

  /** Keep index copies only while at least one approved purpose can retrieve them. Storage rights alone belong at the source. */
  #mayHold(s: { rights_key: string; revision: string; digest: string }, ledger: LedgerEntry[], now: string, memo: Map<string, boolean>): boolean {
    const source = { sourceKey: s.rights_key, revision: s.revision, contentDigest: s.digest, use: 'retrieval' as const };
    if (isRevoked(ledger, source)) return false;
    const k = `${s.rights_key}|${s.revision}`;
    if (!memo.has(k)) {
      const ds = this.#decisions(s.rights_key);
      memo.set(k, [...new Set(ds.map((d) => d.purpose))].some((purpose) => evaluateRights(ds, ledger, { ...source, purpose, now }).allowed));
    }
    return memo.get(k)!;
  }

  putDecisions(decisions: RightsDecision[]): void { this.#tx(() => this.#add(decisions)); }
  #add(decisions: RightsDecision[]): void {
    // A decision never changes. Otherwise an approval under an old id could replace a denial.
    for (const d of decisions) if ((this.#db.prepare('SELECT json FROM decision WHERE id=? AND rights_key=?').get(d.id, d.sourceKey)?.json as string ?? canonicalJson(d)) !== canonicalJson(d)) throw new RetrievalError('a decision with this id already says something else');
    for (const d of decisions) this.#db.prepare('INSERT INTO decision VALUES(?,?,?) ON CONFLICT(id, rights_key) DO NOTHING').run(d.id, d.sourceKey, canonicalJson(d));
    this.#bump();
  }
  #decisions(key: string): RightsDecision[] { return (this.#decisionsOf ??= this.#db.prepare('SELECT json FROM decision WHERE rights_key=? ORDER BY id')).all(key).map((r) => JSON.parse(r.json as string)); }

  /**
   * Keeps these sources and serves none of them, because nobody can tell at the moment whether they are still approved.
   * Only `setApplied` with a manifest that is not older than this halt brings them back, and only those that it confirms.
   */
  suspend(sourceIds: readonly string[], asOf: string): void {
    this.#tx(() => {
      for (const id of sourceIds) this.#db.prepare('INSERT INTO suspended VALUES(?) ON CONFLICT DO NOTHING').run(id);
      if (!this.halted || utcMs(asOf) > utcMs(this.halted)) this.#set('halted', asOf);
      this.#bump();
    });
  }
  /** The time of the newest manifest that was refused as incomplete, or null. */
  get halted(): string | null { return this.#meta('halted') ?? null; }
  #suspended(): Set<string> { return new Set(this.#db.prepare("SELECT name FROM sqlite_master WHERE name='suspended'").get() ? this.#db.prepare('SELECT source_id FROM suspended').all().map((r) => r.source_id as string) : []); }
  get suspended(): string[] { return [...this.#suspended()].sort(); }

  /** What this index holds in one lane, without any text. */
  holding(lane: Lane): { sourceId: string; rightsKey: string; revision: string; digest: string; title: string; scope: string; /** Read by an older reader. It is not served and has to be read again. */ outdated: boolean }[] {
    const older = this.#older();
    return this.#db.prepare('SELECT id, source_id, rights_key, revision, digest, title, scope FROM source WHERE lane=? ORDER BY source_id').all(lane).map((r) => ({ sourceId: r.source_id as string, rightsKey: r.rights_key as string, revision: r.revision as string, digest: r.digest as string, title: r.title as string, scope: r.scope as string, outdated: older.has(r.id as number) }));
  }
  /** Removes sources that are no longer part of the approved set, with their passages, vectors and cached answers. */
  remove(lane: Lane, sourceIds: readonly string[]): number {
    return this.#tx(() => {
      let n = 0;
      for (const id of sourceIds) for (const r of this.#db.prepare('SELECT id FROM source WHERE lane=? AND source_id=?').all(lane, id)) { this.#drop(r.id as number); n++; }
      if (n) this.#bump();
      return n;
    });
  }
  /** The newest register state applied here. An older one is refused, or it would bring back what a newer one removed. */
  get applied(): Applied | null { const x = this.#meta('manifest'); return x ? JSON.parse(x) : null; }
  /** At one point in time only a longer withdrawal list makes a manifest newer. */
  #newest(m: Applied): void {
    const a = this.applied;
    if (a && (utcMs(m.asOf) < utcMs(a.asOf) || (m.asOf === a.asOf && m.digest !== a.digest && m.seq <= a.seq))) throw new RetrievalError('a newer manifest was already applied');
    if (this.halted && utcMs(m.asOf) < utcMs(this.halted)) throw new RetrievalError('this manifest is older than the one that was refused as incomplete; check the register again');
  }
  /** Refuses a manifest that is older than one already seen here. */
  assertNewest(m: Applied): void { this.#newest(m); }
  /** `confirmed` are the sources that this manifest approves. They are served again, and the halt ends. */
  setApplied(m: Applied, confirmed: readonly string[] = []): void { this.#tx(() => { this.#newest(m); for (const id of confirmed) this.#db.prepare('DELETE FROM suspended WHERE source_id=?').run(id); this.#db.exec("DELETE FROM meta WHERE key='halted'"); this.#bump(); this.#set('manifest', JSON.stringify({ asOf: m.asOf, digest: m.digest, seq: m.seq })); }); }
  /** Makes the approvals for these sources exactly the given ones. A denial that was ever recorded stays: to undo one, build a new index. */
  setDecisions(decisions: RightsDecision[], keys: Iterable<string>, m: Applied): void {
    this.#tx(() => {
      this.#newest(m);
      const now = new Set(decisions.map((d) => `${d.sourceKey} ${d.id}`));
      for (const k of new Set([...keys, ...decisions.map((d) => d.sourceKey)])) for (const d of this.#decisions(k)) if (d.verdict === 'allow' && !now.has(`${k} ${d.id}`)) this.#db.prepare('DELETE FROM decision WHERE id=? AND rights_key=?').run(d.id, k);
      // In the same step: if one of them is refused, the old approvals are still there.
      this.#add(decisions);
    });
  }

  /** Replaces the source. Indexing is refused here too, so a caller that skipped the intake gate gains nothing. */
  putSource(s: SourceInput, ctx: PutContext): void { this.putSources([s], ctx); }
  /** All or nothing. */
  putSources(list: Iterable<SourceInput>, ctx: PutContext): void {
    // On its own, so that a refused source does not undo it.
    this.#tx(() => this.#see(ctx.ledger));
    this.#tx(() => {
      this.assertCurrent(ctx.ledger);
      if (ctx.manifest && this.applied?.digest !== ctx.manifest) throw new RetrievalError('a newer manifest was applied while this one was being read');
      for (const s of list) this.#put(s, ctx);
      this.#bump();
    });
  }
  #put(s: SourceInput, ctx: { purpose: string; now: string; ledger: LedgerEntry[] }): void {
    utcMs(s.observedAt);
    if (this.#lanes && !this.#lanes.includes(s.lane)) throw new RetrievalError('this store does not hold that kind of source');
    // Text that nobody may retrieve is not kept either.
    for (const use of ['indexing', 'retrieval'] as const) {
      const v = evaluateRights(this.#decisions(s.rightsKey), ctx.ledger, { sourceKey: s.rightsKey, revision: s.revision, contentDigest: s.contentDigest, use, purpose: ctx.purpose, now: ctx.now });
      if (!v.allowed) throw new RetrievalError(`indexing refused: ${v.reason}`);
    }
    // Code keeps several commits side by side. Research and observations keep the latest revision only.
    const old = this.#db.prepare(`SELECT id FROM source WHERE source_id=? ${s.lane === 'code' ? 'AND revision=?' : ''}`).all(...(s.lane === 'code' ? [s.sourceId, s.revision] : [s.sourceId]));
    for (const o of old) this.#drop(o.id as number);
    const id = this.#db.prepare('INSERT INTO source(rights_key,source_id,lane,scope,revision,digest,title,reliability,observed_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(s.rightsKey, s.sourceId, s.lane, s.scope, s.revision, s.contentDigest, s.title, s.reliability, s.observedAt).lastInsertRowid;
    // Never the text of a held page, which only a person at this machine may look at.
    if (s.parser) this.#db.prepare('INSERT INTO parsed VALUES(?,?,?)').run(id, s.parser, JSON.stringify((s.held ?? []).map(({ page, disposition, reasons }) => ({ page, disposition, reasons }))));
    for (const c of s.chunks) {
      if (sha256(c.text) !== c.digest) throw new RetrievalError('chunk digest mismatch');
      const body = tokens(c.text), head = tokens([s.title, ...c.heading].join(' '));
      const row = this.#db.prepare('INSERT INTO chunk(source,chunk_id,text,digest,heading,locator,length) VALUES(?,?,?,?,?,?,?)').run(id, c.id, c.text, c.digest, JSON.stringify(c.heading), JSON.stringify(c.locator), body.length).lastInsertRowid;
      this.#db.prepare('INSERT INTO lex(rowid,body,head) VALUES(?,?,?)').run(row, body.join(' '), head.join(' '));
    }
  }
  #drop(source: number) {
    this.#db.prepare('DELETE FROM lex WHERE rowid IN (SELECT id FROM chunk WHERE source=?)').run(source);
    this.#db.prepare('DELETE FROM suspended WHERE source_id=(SELECT source_id FROM source WHERE id=?)').run(source);
    // The list of files goes too, or it would show that a file was removed here.
    this.#db.prepare("DELETE FROM tree WHERE revision=(SELECT revision FROM source WHERE id=? AND lane='code')").run(source);
    this.#db.prepare('DELETE FROM source WHERE id=?').run(source);
  }

  /** Indexing callers can prepare the archive. A retrieval comparison supplies its current reader and source filters. */
  async embedAll(e: Embedder, read: () => { ledger: LedgerEntry[]; now: string } | Filter): Promise<number> {
    if (e.local !== true) throw new RetrievalError('only a local embedder may read the index');
    const select = 'SELECT s.*, c.id AS row_id, c.chunk_id, c.digest AS chunk_digest, c.text FROM chunk c JOIN source s ON s.id=c.source';
    const page = this.#db.prepare(`${select} WHERE c.id>? AND c.id<=? AND NOT EXISTS (SELECT 1 FROM vector v WHERE v.chunk=c.id AND v.model=?) ORDER BY c.id LIMIT 64`);
    const current = this.#db.prepare(`${select} WHERE c.id=?`);
    const put = this.#db.prepare('INSERT INTO vector VALUES(?,?,?) ON CONFLICT(chunk, model) DO NOTHING');
    const last = this.#db.prepare('SELECT coalesce(max(id),0) AS id FROM chunk').get()!.id as number;
    const mayUse = (f: ReturnType<typeof read>) => {
      this.assertCurrent(f.ledger);
      const indexing = new Map<string, boolean>(), retrieval = new Map<string, boolean>(), held = this.#suspended(), now = utcMs(f.now);
      return (r: Row) => {
        const source = { rights_key: r.rights_key as string, revision: r.revision as string, digest: r.digest as string };
        if (!('reader' in f)) return this.#mayHold(source, f.ledger, f.now, indexing);
        if (this.#gate(r, f, now, retrieval, held) !== 'allowed') return false;
        return this.#embeddingRight(r, f, indexing);
      };
    };
    let cursor = 0, done = 0;
    while (cursor < last) {
      const allowed = mayUse(read()), rows = page.all(cursor, last, e.model);
      if (!rows.length) break;
      cursor = rows.at(-1)!.row_id as number;
      const batch = rows.filter(allowed);
      if (!batch.length) continue;
      const vectors = checkedEmbeddings(await e.embed(batch.map((r) => r.text as string)), batch.length, e.dims).map(unit);
      const after = read();
      this.#tx(() => {
        const still = mayUse(after);
        for (const [k, before] of batch.entries()) {
          const row = current.get(before.row_id as number);
          if (!row || row.chunk_id !== before.chunk_id || row.chunk_digest !== before.chunk_digest || row.digest !== before.digest || !still(row)) continue;
          const v = vectors[k]!;
          done += Number(put.run(row.row_id as number, e.model, new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).changes);
        }
      });
    }
    return done;
  }

  #olderAt = -1; #olderIds = new Set<number>();
  /** PDFs whose passages come from another version of the reader. What was right to quote then may be held back now, so nobody gets it until it was read again. */
  #older(): Set<number> {
    if (this.#olderAt === this.generation) return this.#olderIds;
    const known = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name='parsed'").get() ? 'AND s.id NOT IN (SELECT source FROM parsed WHERE parser=?)' : "AND ?<>''";
    this.#olderIds = new Set(this.#db.prepare(`SELECT s.id FROM source s WHERE s.lane='research' AND EXISTS (SELECT 1 FROM chunk c WHERE c.source=s.id AND json_extract(c.locator,'$.kind')='page') ${known}`).all(PDF_PARSER).map((r) => r.id as number));
    this.#olderAt = this.generation;
    return this.#olderIds;
  }
  /** Pages that no answer may use, with the reason. For the reviewer, and private like the source keys in it. */
  heldPages(): { sourceId: string; revision: string; contentDigest: string; parser: string; pages: HeldPage[] }[] {
    return this.#db.prepare("SELECT s.source_id, s.revision, s.digest, p.parser, p.held FROM parsed p JOIN source s ON s.id=p.source WHERE p.held<>'[]' ORDER BY s.source_id").all().map((r) => ({ sourceId: r.source_id as string, revision: r.revision as string, contentDigest: r.digest as string, parser: r.parser as string, pages: JSON.parse(r.held as string) as HeldPage[] }));
  }
  /**
   * Whether text taken from this file earlier may still be used: the same bytes are here, this reader may see them, and the page is not held back. Memory asks
   * this for what it kept. `at` is the place, as in `page 3`. Without it, a file with a held page counts as not served.
   */
  serves(x: { key: string; file: string | null; at?: string }, f: Filter): boolean {
    this.assertCurrent(f.ledger);
    const memo = new Map<string, boolean>(), now = utcMs(f.now), page = /^page (\d+)$/.exec(x.at ?? '');
    return this.#db.prepare('SELECT * FROM source WHERE rights_key=? AND digest=?').all(x.key, x.file ?? '').some((s) => this.#gate(s, f, now, memo) === 'allowed'
      && (page ? !!this.#db.prepare("SELECT 1 FROM chunk WHERE source=? AND json_extract(locator,'$.kind')='page' AND json_extract(locator,'$.page')=?").get(s.id as number, Number(page[1])) : !this.heldPages().some((h) => h.sourceId === s.source_id && h.revision === s.revision)));
  }
  /** What `CodeState.document` in memory asks: the digest of the file that may be used now, if all the places are still served. */
  documentState(f: () => Filter): (key: string, at?: readonly string[]) => string | null {
    return (key, at = []) => {
      const now = f(), s = this.#db.prepare("SELECT digest FROM source WHERE rights_key=? AND lane='research' ORDER BY id DESC").get(key), file = s ? (s.digest as string) : null;
      return file && (at.length ? at.every((a) => this.serves({ key, file, at: a }, now)) : this.serves({ key, file }, now)) ? file : null;
    };
  }

  /** One source, one reader, this moment. `skip` means the question is not about this source at all. */
  #gate(s: Row, f: Filter, now: number, memo: Map<string, boolean>, held = this.#suspended()): 'allowed' | 'withheld' | 'skip' {
    if (s.lane === 'code' && s.revision !== f.commit) return 'skip';
    if (s.lane === 'live') { const age = now - utcMs(s.observed_at as string); if (age < 0 || age > (f.liveMaxAgeMs ?? 0)) return 'skip'; }
    if (f.where && !within(f.where, s)) return 'skip';
    if (!f.reader.lanes.includes(s.lane as Lane) || !f.reader.scopes.includes(s.scope as string)) return 'withheld';
    if (held.has(s.source_id as string)) return 'withheld';
    if (s.lane === 'research' && this.#older().has(s.id as number)) return 'withheld';
    if (s.lane === 'code' && f.reader.paths && !under(f.reader.paths, s.source_id as string)) return 'withheld';
    const k = `${s.rights_key}|${s.revision}`;
    if (!memo.has(k)) memo.set(k, evaluateRights(this.#decisions(s.rights_key as string), f.ledger, { sourceKey: s.rights_key as string, revision: s.revision as string, use: 'retrieval', purpose: f.reader.purpose, now: f.now }).allowed);
    // A withdrawal can also name bytes, which differ from file to file under one key.
    return memo.get(k) && !isRevoked(f.ledger, { sourceKey: s.rights_key as string, contentDigest: s.digest as string, use: 'retrieval' }) ? 'allowed' : 'withheld';
  }
  #embeddingRight(s: Row, f: Filter, memo: Map<string, boolean>): boolean {
    const sourceKey = s.rights_key as string, revision = s.revision as string, contentDigest = s.digest as string;
    const key = JSON.stringify([sourceKey, revision, contentDigest]);
    if (!memo.has(key)) memo.set(key, evaluateRights(this.#decisions(sourceKey), f.ledger, {
      sourceKey, revision, contentDigest, purpose: f.reader.purpose, use: 'indexing', now: f.now,
    }).allowed);
    return memo.get(key)!;
  }

  /**
   * What this reader may see at this moment, as one digest. A right can end by the clock alone, with no new entry in the ledger and no
   * change to the index, so two runs under one ledger can still have searched different sources.
   */
  view(f: Filter): string {
    this.assertCurrent(f.ledger);
    const now = utcMs(f.now), memo = new Map<string, boolean>(), held = this.#suspended();
    const rows = this.#db.prepare('SELECT id, source_id, rights_key, lane, scope, revision, digest, observed_at FROM source ORDER BY source_id, revision, lane').all();
    return digestOf(rows.filter((s) => this.#gate(s, f, now, memo, held) === 'allowed').map((s) => [s.source_id, s.lane, s.revision, s.digest]));
  }
  /** Decides which sources this reader may see now. Ranking never touches anything else. */
  #authorize(f: Filter): { allowed: number; withheld: number } {
    this.assertCurrent(f.ledger);
    this.#db.exec('DELETE FROM allowed');
    const now = utcMs(f.now), memo = new Map<string, boolean>(), out = { allowed: 0, withheld: 0 }, held = this.#suspended();
    const add = this.#db.prepare('INSERT INTO allowed VALUES(?)');
    for (const s of this.#db.prepare('SELECT id, source_id, rights_key, lane, scope, revision, digest, observed_at FROM source').all()) {
      const g = this.#gate(s, f, now, memo, held);
      if (g !== 'skip') out[g]++;
      if (g === 'allowed') add.run(s.id as number);
    }
    return out;
  }

  #numbers: { generation: number; source: Int32Array; length: Int32Array } | null = null;
  /** Which source each chunk belongs to and how long it is. Kept while the index is unchanged. It holds no text and no rights. */
  #layout() {
    const generation = this.generation;
    if (this.#numbers?.generation !== generation) {
      const size = 1 + (this.#db.prepare('SELECT coalesce(max(id),0) m FROM chunk').get()!.m as number), source = new Int32Array(size), length = new Int32Array(size);
      for (const r of this.#db.prepare('SELECT id, source, length FROM chunk').iterate()) { source[r.id as number] = r.source as number; length[r.id as number] = r.length as number; }
      this.#numbers = { generation, source, length };
    }
    return this.#numbers;
  }

  /**
   * BM25 whose corpus is the authorized set, so a hidden document cannot shift a score or a term's rarity.
   * With `related`, another word can stand for a question's word at a discount. With `file`, the whole file a passage
   * belongs to adds to its score, because a passage often leaves out what its file is about.
   */
  search(query: string, f: Filter, limit = 20, vector?: { model: string; query: Float32Array; mode?: 'dense' }, o: { related?: (term: string) => string[]; file?: number; /** Also every matching passage of this many leading files. */ deep?: number; /** Asked now and then. When it says yes, the search ends with an error. */ stop?: () => boolean } = {}): Found {
    if (o.stop?.()) throw new RetrievalError('search was stopped');
    const auth = this.#authorize(f);
    const { source: srcOf, length: lenOf } = this.#layout(), files = auth.allowed;
    const open = new Uint8Array(1 + (this.#db.prepare('SELECT coalesce(max(id),0) m FROM source').get()!.m as number)), lengths = new Float64Array(open.length);
    for (const r of this.#db.prepare('SELECT source FROM allowed').all()) open[r.source as number] = 1;
    let n = 0, all = 0;
    for (let id = 0; id < srcOf.length; id++) if (open[srcOf[id]!]) { n++; all += lenOf[id]!; lengths[srcOf[id]!]! += lenOf[id]!; }
    const avg = all / n || 1, avgFile = all / (files || 1) || 1;
    // One number for each chunk instead of a map entry: a common word touches most of the index.
    const size = srcOf.length, passage = new Float64Array(size), whole = new Float64Array(open.length), best = new Float64Array(size), bestFile = new Float64Array(open.length), weights = new Map<string, number>(), unseen = new Set<string>();
    let ticks = 0; const go = () => { if (o.stop && !(++ticks & 255) && o.stop()) throw new RetrievalError('search was stopped'); };
    const q = this.#db.prepare(`SELECT doc id, sum(CASE col WHEN 'head' THEN ${HEAD_WEIGHT} ELSE 1 END) tf FROM temp.lex_term WHERE term=? GROUP BY doc`);
    const seen = new Map<string, Posting>();
    // Rows of sources this reader may not see are dropped here, before anything is counted.
    const posting = (t: string): Posting => {
      let r = seen.get(t); if (r) return r;
      let ids = new Int32Array(64), tfs = new Float64Array(64), n = 0;
      for (const x of q.iterate(t)) {
        go(); const id = x.id as number; if (!open[srcOf[id]!]) continue;
        if (n === ids.length) { const a = new Int32Array(2 * n), b = new Float64Array(2 * n); a.set(ids); b.set(tfs); ids = a; tfs = b; }
        ids[n] = id; tfs[n++] = x.tf as number;
      }
      seen.set(t, r = { ids, tfs, length: n }); return r;
    };
    const rarity = (df: number, of: number) => Math.log(1 + (of - df + 0.5) / (df + 0.5));
    for (const t of new Set(terms(query))) {
      const rows = posting(t), idf = rarity(rows.length, n);
      weights.set(t, idf);
      if (!rows.length) unseen.add(t);
      const touched: Posting[] = [], hitFiles: number[] = [];
      for (const [word, share] of [[t, 1], ...(o.related?.(t) ?? []).map((w) => [w, RELATED] as const)] as const) {
        const list = word === t ? rows : posting(word), w = share * Math.min(idf, word === t ? idf : rarity(list.length, n)), perFile = new Map<number, number>();
        for (let k = 0; k < list.length; k++) {
          const tf = list.tfs[k]!, id = list.ids[k]!, src = srcOf[id]!, s = (w * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * lenOf[id]!) / avg));
          if (s > best[id]!) best[id] = s;
          if (o.file) perFile.set(src, (perFile.get(src) ?? 0) + tf);
        }
        touched.push(list);
        if (o.file) { const wf = share * rarity(perFile.size, files); for (const [src, tf] of perFile) { const s = (wf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * lengths[src]!) / avgFile)); if (s > bestFile[src]!) { bestFile[src] = s; hitFiles.push(src); } } }
      }
      // Adding clears the place, so a chunk that two words share is added once.
      for (const l of touched) for (let k = 0; k < l.length; k++) { const id = l.ids[k]!; passage[id]! += best[id]!; best[id] = 0; }
      for (const src of hitFiles) { whole[src]! += bestFile[src]!; bestFile[src] = 0; }
    }
    const depth = Math.max(limit * 5, 50), scoreOf = (id: number) => (o.file ? passage[id]! + o.file * whole[srcOf[id]!]! : passage[id]!);
    const lexical = new Top(depth);
    if (vector?.mode !== 'dense') for (let id = 0; id < size; id++) if (passage[id]! > 0) lexical.add(id, scoreOf(id));
    const ranked = lexical.sorted();
    let final = new Map(ranked);
    if (vector) {
      let dense: { position: Int32Array; id: Int32Array } | null = null;
      if (vector.mode === 'dense') {
        // Use stable chunk-ID positions as tie breakers for the experimental dense arm.
        dense = { position: new Int32Array(size), id: new Int32Array(size) };
        let i = 0;
        for (const r of this.#db.prepare('SELECT id FROM chunk ORDER BY chunk_id').iterate()) {
          go();
          const id = r.id as number;
          dense.position[id] = i;
          dense.id[i++] = id;
        }
      }
      const sim = new Top(depth), want = vector.query.length * 4;
      const row = new Float32Array(vector.query.length), raw = new Uint8Array(row.buffer);
      for (const r of this.#db.prepare('SELECT v.chunk id, v.data FROM vector v JOIN chunk c ON c.id=v.chunk WHERE v.model=? AND c.source IN (SELECT source FROM allowed)').iterate(vector.model)) {
        go(); const b = r.data as Uint8Array;
        if (b.byteLength !== want) throw new RetrievalError('stored vector has another size');
        // The bytes of a row need not start where a number may start, so they are copied, always into the same place.
        raw.set(b); const x = dot(vector.query, row);
        if (!Number.isFinite(x)) throw new RetrievalError('stored vector is not made of numbers');
        const id = r.id as number;
        sim.add(dense ? dense.position[id]! : id, x);
      }
      // Reciprocal rank fusion: the two scores are on different scales, their ranks are not.
      final = new Map();
      ranked.forEach(([id], i) => final.set(id, 1 / (60 + i)));
      sim.sorted().forEach(([position], i) => {
        const id = dense ? dense.id[position]! : position;
        final.set(id, (final.get(id) ?? 0) + 1 / (60 + i));
      });
    }
    const get = this.#db.prepare(`${HIT} WHERE c.id=?`), chosen = [...final].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, limit);
    if (o.deep && vector?.mode !== 'dense') {
      const lead = new Set<number>(), have = new Set(chosen.map(([id]) => id)), more = new Top(limit);
      for (const [id] of chosen) { if (lead.size >= o.deep) break; lead.add(srcOf[id]!); }
      for (let id = 0; id < size; id++) if (passage[id]! > 0 && lead.has(srcOf[id]!) && !have.has(id)) more.add(id, vector ? 0 : scoreOf(id));
      chosen.push(...more.sorted());
    }
    const hits = chosen.map(([id, score]) => ({ ...toHit(get.get(id)!, score), passageScore: passage[id]!, fileScore: whole[srcOf[id]!]! }));
    const rowOf = this.#db.prepare('SELECT id, source FROM chunk WHERE chunk_id=?');
    const scoresOf = (h: Hit) => { const r = rowOf.get(h.chunkId); return { passageScore: passage[r?.id as number] ?? 0, fileScore: whole[r?.source as number] ?? 0 }; };
    return { hits, ...auth, weights, unseen, scoresOf };
  }

  /** Chunks of a code file that overlap the given lines, under the same rules. */
  chunksAt(path: string, startLine: number, endLine: number, f: Filter): Hit[] {
    return this.#db.prepare("SELECT c.chunk_id id FROM chunk c JOIN source s ON s.id=c.source WHERE s.source_id=? AND s.lane='code' AND s.revision=? AND json_extract(c.locator,'$.start')<=? AND json_extract(c.locator,'$.end')>=? ORDER BY c.id")
      .all(path, f.commit ?? '', endLine, startLine).flatMap((r) => this.recheck(r.id as string, f) ?? []);
  }

  readonly #standing = new Map<string, Standing>(); #standingAt = -1;
  /** Whether the document of a passage calls itself outdated or a draft. Ask only about passages that this reader may see. */
  standing(h: Pick<Hit, 'chunkId' | 'sourceId' | 'lane' | 'revision'>): Standing {
    if (!hasNotice(h)) return 'current';
    if (this.#standingAt !== this.generation) { this.#standing.clear(); this.#standingAt = this.generation; }
    const known = this.#standing.get(h.chunkId);
    if (known) return known;
    let head = '';
    for (const r of this.#db.prepare('SELECT c.text, c.heading FROM chunk c WHERE c.source=(SELECT source FROM chunk WHERE chunk_id=?) ORDER BY c.id LIMIT 6').iterate(h.chunkId)) { head += `${(JSON.parse(r.heading as string) as string[]).join('\n')}\n${r.text as string}\n`; if (head.length > HEAD_CHARS) break; }
    // Many drafts say so in their title only.
    const title = h.lane === 'research' ? this.#db.prepare('SELECT s.title t FROM source s JOIN chunk c ON c.source=s.id WHERE c.chunk_id=?').get(h.chunkId)?.t : undefined;
    const s = standingOf(title ? `${title as string}\n${head}` : head), out = h.lane === 'code' && s === 'draft' ? 'current' : s;
    this.#standing.set(h.chunkId, out);
    return out;
  }

  /** Whether this reader can see code at this commit: any, or a file whose path ends in `path`. */
  hasCode(f: Filter, path?: string): boolean {
    // The reason why there is none stays here: a hidden file and a missing one look the same.
    this.assertCurrent(f.ledger);
    const memo = new Map<string, boolean>(), now = utcMs(f.now), held = this.#suspended();
    for (const s of this.#code(f.commit ?? '', path)) if (this.#gate(s, f, now, memo, held) === 'allowed') return true;
    return false;
  }
  /** The files of one commit, one row at a time and without their text, so that a caller can stop at the first that fits. */
  #code(commit: string, path?: string): Iterable<Row> {
    const q = "SELECT source_id, rights_key, lane, scope, revision, digest, observed_at FROM source WHERE lane='code' AND revision=?";
    return path === undefined ? this.#db.prepare(q).iterate(commit) : this.#db.prepare(`${q} AND (source_id=? OR substr(source_id, -length(?))=?)`).iterate(commit, path, `/${path}`, `/${path}`);
  }

  /** The names of all files of one commit, indexed or not. Without this list nobody can say that a file is missing. */
  putTree(t: { commit: string; paths: readonly string[]; rightsKey: string; scope: string }, ctx: { purpose: string; now: string; ledger: LedgerEntry[] }): void {
    this.#tx(() => {
      this.#see(ctx.ledger); this.assertCurrent(ctx.ledger);
      for (const use of ['indexing', 'retrieval'] as const) {
        const v = evaluateRights(this.#decisions(t.rightsKey), ctx.ledger, { sourceKey: t.rightsKey, revision: t.commit, use, purpose: ctx.purpose, now: ctx.now });
        if (!v.allowed) throw new RetrievalError(`indexing refused: ${v.reason}`);
      }
      this.#db.prepare('INSERT OR REPLACE INTO tree VALUES(?,?,?,?)').run(t.commit, t.rightsKey, t.scope, JSON.stringify(t.paths));
      this.#bump();
    });
  }
  /**
   * Whether the commit has a file with this path or ending. `missing` needs the full list of files and a reader who may see every file of the commit.
   * Everyone else gets `unknown`, for a hidden file just as for one that does not exist.
   */
  codePath(f: Filter, path: string): 'present' | 'missing' | 'unknown' {
    if (this.hasCode(f, path)) return 'present';
    if (!f.commit || f.where || f.reader.paths || !f.reader.lanes.includes('code')) return 'unknown';
    const t = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name='tree'").get() && this.#db.prepare('SELECT * FROM tree WHERE revision=?').get(f.commit);
    if (!t || !f.reader.scopes.includes(t.scope as string)) return 'unknown';
    const memo = new Map<string, boolean>(), now = utcMs(f.now), held = this.#suspended();
    if (!evaluateRights(this.#decisions(t.rights_key as string), f.ledger, { sourceKey: t.rights_key as string, revision: f.commit, use: 'retrieval', purpose: f.reader.purpose, now: f.now }).allowed) return 'unknown';
    const paths = JSON.parse(t.paths as string) as string[];
    if (paths.some((name) => held.has(name))) return 'unknown';
    // A name-only inventory cannot prove which unindexed file a byte withdrawal covers.
    const needsDigests = f.ledger.some((entry) => entry.contentDigest !== undefined &&
      isRevoked([entry], { sourceKey: entry.sourceKey, contentDigest: entry.contentDigest, use: 'retrieval' }));
    const visible = needsDigests ? new Set<string>() : null;
    for (const s of this.#code(f.commit)) {
      if (this.#gate(s, f, now, memo, held) !== 'allowed') return 'unknown';
      visible?.add(s.source_id as string);
    }
    if (visible && paths.some((name) => !visible.has(name))) return 'unknown';
    return paths.some((p) => p === path || p.endsWith(`/${path}`)) ? 'present' : 'missing';
  }

  /** The revision of a source that this reader may use now, or null. It does not say why there is none. */
  usableRevision(sourceId: string, f: Filter): string | null {
    this.assertCurrent(f.ledger);
    const memo = new Map<string, boolean>(), now = utcMs(f.now);
    const s = this.#db.prepare('SELECT * FROM source WHERE source_id=? ORDER BY id DESC').all(sourceId).find((x) => this.#gate(x, f, now, memo) === 'allowed');
    return s ? (s.revision as string) : null;
  }

  /** Reads one chunk again under the same rules. Used right before an answer leaves, and to check a citation. */
  recheck(chunkId: string, f: Filter): Hit | null {
    this.assertCurrent(f.ledger);
    const r = this.#db.prepare(`${HIT} WHERE c.chunk_id=?`).get(chunkId);
    if (!r || this.#gate(r, f, utcMs(f.now), new Map()) !== 'allowed' || sha256(r.text as string) !== r.cd) return null;
    return toHit(r, 0);
  }

  cacheKey(question: string, f: Filter, extra: unknown): string {
    const { now, ledger, ...rest } = f, at = utcMs(now);
    this.assertCurrent(ledger);
    return digestOf({ question, ...rest, extra, quotes: QUOTES, head: ledgerHead(ledger), generation: this.generation, rights: this.#turns(at), live: this.#liveTurns(f, at) });
  }
  #turning: { generation: number; at: number[] } | null = null;
  /**
   * How many approvals had begun or ended by this moment. A right can begin by the clock alone, and an answer kept from before would then hide what the new
   * source says against it. The moments are read once for each state of the index.
   */
  #turns(now: number): number {
    const generation = this.generation;
    if (this.#turning?.generation !== generation) {
      const at = this.#db.prepare("SELECT json_extract(json,'$.decidedAt') a, json_extract(json,'$.expiresAt') b FROM decision").all().flatMap((r) => [r.a, r.b]).flatMap((t) => { try { return [utcMs(t as string)]; } catch { return []; } });
      this.#turning = { generation, at: at.sort((x, y) => x - y) };
    }
    return this.#passed(this.#turning.at, now);
  }
  #observations: { generation: number; at: number[] } | null = null;
  #liveTurns(f: Filter, now: number): readonly [number, number] | null {
    if (!f.reader.lanes.includes('live') || (f.where?.lanes && !f.where.lanes.includes('live'))) return null;
    const generation = this.generation;
    if (this.#observations?.generation !== generation) {
      const at = this.#db.prepare("SELECT observed_at FROM source WHERE lane='live'").all().map((r) => utcMs(r.observed_at as string)).sort((a, b) => a - b);
      this.#observations = { generation, at };
    }
    const { at } = this.#observations, age = f.liveMaxAgeMs ?? 0;
    return [this.#passed(at, now), this.#passed(at, now - age - 1)];
  }
  #passed(at: number[], now: number): number {
    let low = 0, high = at.length;
    while (low < high) { const mid = (low + high) >> 1; if (at[mid]! <= now) low = mid + 1; else high = mid; }
    return low;
  }
  get cachedAnswers(): number { return this.#db.prepare('SELECT count(*) n FROM answer').get()!.n as number; }
  /** Kept answers in UTF-8 bytes. The file is larger, and keeps its size after answers are removed until `purge`. */
  get cachedBytes(): number { return this.#readOnly ? this.#db.prepare('SELECT coalesce(sum(length(CAST(json AS BLOB))),0) n FROM answer').get()!.n as number : this.#db.prepare('SELECT bytes n FROM answer_total').get()!.n as number; }
  #over(entries: number, bytes: number): boolean { const t = this.#db.prepare('SELECT entries, bytes FROM answer_total').get() as { entries: number; bytes: number }; return t.entries + entries > this.#budget.entries || t.bytes + bytes > this.#budget.bytes; }
  /** Makes room for one more answer. The one written longest ago goes first, and no two have the same place. */
  #trim(entries: number, bytes: number): void { const oldest = this.#db.prepare('DELETE FROM answer WHERE key=(SELECT key FROM answer_order ORDER BY seq LIMIT 1)'); while (this.#over(entries, bytes) && oldest.run().changes); }
  #expire(now: number): number {
    return Number(this.#db.prepare('DELETE FROM answer WHERE key IN (SELECT key FROM answer_retention WHERE expires_at<=? OR stored_at<=?)').run(now, now - this.#budget.ttlMs).changes);
  }
  /** Evicts past-due rows in a quiet store even if no new questions are written. */
  sweepAnswers(): number { return this.#readOnly ? 0 : this.#tx(() => this.#expire(this.#clock.nowMs())); }
  #kept(key: string, value: boolean): Row | undefined {
    if (!this.#retentionTable || !this.#budget.entries || !this.#budget.bytes || !this.#budget.ttlMs) return undefined;
    const at = this.#clock.nowMs();
    return this.#db.prepare(`SELECT ${value ? 'json' : '1'} FROM answer JOIN answer_retention USING(key)
      WHERE key=? AND stored_at<=? AND expires_at>? AND stored_at>?`).get(key, at, at, at - this.#budget.ttlMs);
  }
  cacheFresh(key: string): boolean { return !!this.#kept(key, false); }
  cached(key: string): unknown {
    const r = this.#kept(key, true);
    if (!r) return undefined;
    try { return JSON.parse(r.json as string); } catch { return undefined; }
  }
  /** `generation` is the one the answer was made from. If a purge or a change came in between, nothing is kept. */
  cache(key: string, value: unknown, rightsKeys: string[], generation: number): void {
    if (this.#readOnly || !this.#budget.entries || !this.#budget.bytes || !this.#budget.ttlMs) return;
    const json = canonicalJson(value), size = Buffer.byteLength(json);
    const put = () => {
      if (this.generation !== generation) return;
      const at = this.#clock.nowMs();
      this.#expire(at);
      // What stood here did not pass its checks any more, or the question would not have been asked again.
      this.#db.prepare('DELETE FROM answer WHERE key=?').run(key);
      if (size > Math.min(this.#budget.largest, this.#budget.bytes)) return;
      this.#trim(1, size);
      this.#db.prepare('INSERT INTO answer VALUES(?,?)').run(key, json); this.#db.prepare('INSERT INTO answer_order(key, bytes) VALUES(?,?)').run(key, size);
      this.#db.prepare('INSERT INTO answer_retention VALUES(?,?,?)').run(key, at, at + this.#budget.ttlMs);
      for (const k of new Set(rightsKeys)) this.#db.prepare('INSERT INTO answer_source VALUES(?,?)').run(key, k);
    };
    // Another process may be writing. The answer is right without being kept, so nobody waits for that.
    try { this.#tx(put); } catch (e) { if ((e as { errcode?: number }).errcode !== BUSY) throw e; }
  }

  /**
   * Physically removes everything the ledger withdraws, and everything whose rights have ended at `now`. Reads are already blocked by the ledger itself, so this
   * may run later. The receipt counts what is left, and anything above zero is a failure.
   */
  purge(ledger: LedgerEntry[], now: string): PurgeReceipt {
    utcMs(now);
    const receipt = this.#tx(() => {
      this.#see(ledger);
      const memo = new Map<string, boolean>();
      const count = (sql: string, ...a: (string | number)[]) => this.#db.prepare(sql).get(...a)!.n as number;
      const gone = () => this.#db.prepare('SELECT id, rights_key, revision, digest FROM source').all().filter((s) => !this.#mayHold(s as never, ledger, now, memo));
      const r: PurgeReceipt = { seq: ledger.length, head: ledgerHead(ledger).digest, sources: 0, chunks: 0, vectors: 0, cachedAnswers: 0, remaining: 0 };
      r.cachedAnswers = Number(this.#db.prepare('DELETE FROM answer').run().changes);
      for (const s of gone()) {
        const id = s.id as number;
        r.sources++; r.chunks += count('SELECT count(*) n FROM chunk WHERE source=?', id); r.vectors += count('SELECT count(*) n FROM vector WHERE chunk IN (SELECT id FROM chunk WHERE source=?)', id);
        this.#drop(id);
      }
      for (const t of this.#db.prepare('SELECT revision, rights_key FROM tree').all()) if (!this.#mayHold({ ...t, digest: '' } as never, ledger, now, memo)) this.#db.prepare('DELETE FROM tree WHERE revision=?').run(t.revision as string);
      r.remaining = gone().length + count('SELECT count(*) n FROM lex WHERE rowid NOT IN (SELECT id FROM chunk)') + count('SELECT count(*) n FROM vector WHERE chunk NOT IN (SELECT id FROM chunk)');
      this.#bump();
      return r;
    });
    this.#db.exec("INSERT INTO lex(lex) VALUES('optimize'); VACUUM;");
    return receipt;
  }
}

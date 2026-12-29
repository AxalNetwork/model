import { nowUtc, type Clock, type Database } from '#shared';

export type RefusalKind = 'withdrawal' | 'rejection' | 'failure' | 'restore';
/** `source` names the statement, so that reading the same one twice adds nothing and changes no time. */
export type Refusal = { kind: RefusalKind; target: string; source: string; pack: string; at: string };

/**
 * Every "no" about a model that this host has seen: withdrawn, rejected, failed, or restored from a backup. It only grows, so an
 * older copy of the evidence, a restart or another process cannot make one of them disappear. It holds no permission.
 */
export class RefusalLedger {
  readonly #db: Database;
  constructor(db: Database) {
    db.migrate('operations_refusals', [{ id: 1, name: 'refusals', sql: `CREATE TABLE operations_refusals (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('withdrawal','rejection','failure','restore')), target TEXT NOT NULL, source TEXT NOT NULL, pack TEXT NOT NULL, at TEXT NOT NULL,
      UNIQUE (kind, target, source)) STRICT` }]);
    this.#db = db;
  }
  record(refusals: readonly Refusal[]): void {
    this.#db.transaction(() => { for (const r of refusals) this.#db.run('INSERT OR IGNORE INTO operations_refusals (kind, target, source, pack, at) VALUES (?, ?, ?, ?, ?)', [r.kind, r.target, r.source, r.pack, r.at]); });
  }
  all(): Refusal[] {
    return this.#db.all('SELECT kind, target, source, pack, at FROM operations_refusals ORDER BY seq').map((r) => ({ kind: String(r['kind']) as RefusalKind, target: String(r['target']), source: String(r['source']), pack: String(r['pack']), at: String(r['at']) }));
  }
}

/** A snapshot does not know what was refused after it. So after a restore every use of a model needs a new decision. */
export function markRestored(db: Database, clock: Clock): void {
  const at = nowUtc(clock);
  new RefusalLedger(db).record([{ kind: 'restore', target: '', source: at, pack: '', at }]);
}

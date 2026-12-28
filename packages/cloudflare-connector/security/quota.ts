import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AxalError, digestOf, type Clock } from '../contracts.ts';
import { claimVersion } from './rate.ts';
import type { Admission, Admitted, BudgetPort, Environment, RequestOutcome } from '../architecture/types.ts';

/** What one hard limit covers. A new grant has a new binding, so it needs a limit of its own. */
export type QuotaScope = { project: string; accountId: string; environment: Environment; /** `authorization.binding`, or `credentialBinding(ref)` for the checks of a credential. */ binding: string };
export type QuotaView = QuotaScope & {
  maxRequests: number; closed: boolean;
  /** `open` was admitted and has no result yet. `unknown` may have reached Cloudflare. Both stay counted. */
  answered: number; open: number; unknown: number; notSent: number; remaining: number;
};
/** The binding of the requests that check a credential. They belong to no grant. */
export const credentialBinding = (credentialRef: string): string => `credential:${credentialRef}`;

const scopeId = (s: QuotaScope): string => digestOf([s.project, s.accountId, s.environment, s.binding]);

/**
 * A hard limit on the requests of one grant in one project, account and environment, kept in a SQLite
 * file that all processes of a host open. Use `:memory:` where there is one process.
 *
 * A request takes its place in one immediate transaction before anything is sent. The place comes back
 * only when the request certainly was not sent. After a crash or a lost answer it stays taken: nobody
 * can tell whether Cloudflare counted that request. There is no price in here. A quota says nothing
 * about money, and its report calls the cost unknown.
 */
export class RequestQuota implements BudgetPort {
  readonly money = 'unknown';
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  constructor(path: string, clock: Clock) {
    this.#clock = clock;
    this.#db = new DatabaseSync(path, { allowExtension: false });
    try {
      this.#db.exec('PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;');
      claimVersion(this.#db);
      if (path !== ':memory:') { chmodSync(path, 0o600); this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;'); }
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS quota (scope TEXT PRIMARY KEY, project TEXT NOT NULL, account TEXT NOT NULL, environment TEXT NOT NULL, binding TEXT NOT NULL, max INTEGER NOT NULL CHECK (max > 0), closed INTEGER NOT NULL DEFAULT 0) STRICT;
        CREATE TABLE IF NOT EXISTS admission (
          scope TEXT NOT NULL REFERENCES quota (scope), n INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'not_sent', 'unknown')), at INTEGER NOT NULL, ended INTEGER,
          kind TEXT NOT NULL, target TEXT, operation TEXT NOT NULL, operation_digest TEXT NOT NULL, input_digest TEXT NOT NULL, receipt TEXT, page INTEGER NOT NULL, attempt INTEGER NOT NULL, PRIMARY KEY (scope, n)) STRICT;
        CREATE INDEX IF NOT EXISTS admission_open ON admission (at) WHERE state = 'open';`);
    } catch (cause) { this.#db.close(); throw new AxalError('STATE_UNAVAILABLE', 'the request quota cannot be opened', { cause }); }
  }
  #atomic<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.#db.exec('COMMIT'); return value; } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }

  /** Sets the limit for a scope once. The same limit again changes nothing, and another one is refused. */
  open(scope: QuotaScope, maxRequests: number): void {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new AxalError('QUOTA_INVALID', 'a quota needs a whole number above zero');
    const id = scopeId(scope);
    this.#atomic(() => {
      const known = this.#db.prepare('SELECT max, closed FROM quota WHERE scope = ?').get(id);
      if (known && (known['max'] !== maxRequests || known['closed'] !== 0)) throw new AxalError('QUOTA_CONFLICT', 'this scope already has another limit, or was closed');
      if (!known) this.#db.prepare('INSERT INTO quota (scope, project, account, environment, binding, max) VALUES (?, ?, ?, ?, ?, ?)').run(id, scope.project, scope.accountId, scope.environment, scope.binding, maxRequests);
    });
  }
  /** Final. Nothing more is admitted under this scope. */
  close(scope: QuotaScope): void { this.#db.prepare('UPDATE quota SET closed = 1 WHERE scope = ?').run(scopeId(scope)); }

  admit(a: Admission): Admitted {
    const scope = scopeId(a);
    return this.#atomic(() => {
      const quota = this.#db.prepare('SELECT max, closed FROM quota WHERE scope = ?').get(scope);
      if (!quota) return { ok: false, code: 'QUOTA_MISSING' };
      if (quota['closed'] !== 0) return { ok: false, code: 'QUOTA_CLOSED' };
      const taken = this.#db.prepare("SELECT count(*) FILTER (WHERE state <> 'not_sent') AS counted, count(*) AS n FROM admission WHERE scope = ?").get(scope);
      if (Number(taken?.['counted']) >= Number(quota['max'])) return { ok: false, code: 'QUOTA_EXHAUSTED' };
      const n = Number(taken?.['n']) + 1;
      this.#db.prepare("INSERT INTO admission (scope, n, state, at, kind, target, operation, operation_digest, input_digest, receipt, page, attempt) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(scope, n, this.#clock.nowMs(), a.kind, a.target, a.operationId, a.operationDigest, a.inputDigest, a.receipt, a.page, a.attempt);
      return { ok: true, id: `${scope}/${n}` };
    });
  }

  settle(id: string, outcome: RequestOutcome): void {
    const cut = id.lastIndexOf('/'), key = [id.slice(0, cut), Number(id.slice(cut + 1))] as const;
    this.#atomic(() => {
      const state = this.#db.prepare('SELECT state FROM admission WHERE scope = ? AND n = ?').get(...key)?.['state'];
      if (state === outcome) return;
      // An answer may come after `reconcile` gave up on it. A place that is unknown is never given back.
      if (state !== 'open' && !(state === 'unknown' && outcome === 'answered')) throw new AxalError('QUOTA_CONFLICT', 'this request has another result, or was never admitted');
      this.#db.prepare('UPDATE admission SET state = ?, ended = ? WHERE scope = ? AND n = ?').run(outcome, this.#clock.nowMs(), ...key);
    });
  }

  /**
   * After a crash: marks requests that have had no result for this long as unknown, and returns how
   * many. They stay counted. Choose a time above the timeout of a call.
   */
  reconcile(olderThanMs = 60_000): number {
    const now = this.#clock.nowMs();
    return Number(this.#db.prepare("UPDATE admission SET state = 'unknown', ended = ? WHERE state = 'open' AND at <= ?").run(now, now - olderThanMs).changes);
  }

  /** For an operator. It holds account ids and digests, and no credential, input or answer. */
  report(): QuotaView[] {
    const rows = this.#db.prepare(`SELECT project, account, environment, binding, max, closed, count(*) FILTER (WHERE state = 'answered') AS answered, count(*) FILTER (WHERE state = 'open') AS open,
      count(*) FILTER (WHERE state = 'unknown') AS unknown, count(*) FILTER (WHERE state = 'not_sent') AS not_sent FROM quota LEFT JOIN admission USING (scope) GROUP BY scope ORDER BY project, account, environment, binding`).all();
    return rows.map((r) => {
      const [answered, open, unknown, notSent, maxRequests] = [r['answered'], r['open'], r['unknown'], r['not_sent'], r['max']].map(Number) as [number, number, number, number, number];
      return { project: String(r['project']), accountId: String(r['account']), environment: String(r['environment']) as Environment, binding: String(r['binding']), maxRequests, closed: r['closed'] !== 0, answered, open, unknown, notSent, remaining: Math.max(0, maxRequests - answered - open - unknown) };
    });
  }
  dispose(): void { this.#db.close(); }
}

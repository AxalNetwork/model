import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AxalError, type Clock } from '../contracts.ts';
import type { RateKey, RatePort } from '../architecture/types.ts';

/** The window over which Cloudflare counts requests. It also blocks a client for this long. */
export const RATE_WINDOW_MS = 5 * 60_000;
const longest = (waits: number[]): number => Math.max(0, ...waits);

/** `Ratelimit: "default";r=0;t=30` says that nothing is left for 30 seconds. Otherwise 0. */
export function exhaustedMs(headers: Readonly<Record<string, string>>): number {
  const left = /;\s*r=(\d{1,9})\s*;\s*t=(\d{1,6})/.exec(headers['ratelimit'] ?? '');
  return left && Number(left[1]) === 0 ? Number(left[2]) * 1000 : 0;
}
/** After a refusal for the rate. Without advice, wait as long as Cloudflare blocks a client that went over the limit. */
export function refusedMs(headers: Readonly<Record<string, string>>): number {
  const text = headers['retry-after'];
  return Math.max(1000, text !== undefined && /^\d{1,6}$/.test(text.trim()) ? Number(text) * 1000 : RATE_WINDOW_MS);
}

/** The form of the files below. A file of a later version is not opened, because its rules are not known here. */
const STATE_VERSION = 1;
export function claimVersion(db: DatabaseSync): void {
  const found = Number(Object.values(db.prepare('PRAGMA user_version').get() ?? {})[0]);
  if (found > STATE_VERSION) throw new Error('written by a later version');
  if (found < STATE_VERSION) db.exec(`PRAGMA user_version = ${STATE_VERSION}`);
}

/** Counts in this process only. Enough for one host process with its own credential. */
export class MemoryRate implements RatePort {
  readonly #clock: Clock;
  readonly #blocked = new Map<string, number>();
  readonly #sent = new Map<string, number[]>();
  constructor(clock: Clock) { this.#clock = clock; }
  waitMs(keys: readonly RateKey[]): number {
    const now = this.#clock.nowMs();
    return longest(keys.map(({ key, max }) => {
      const recent = (this.#sent.get(key) ?? []).filter((t) => t > now - RATE_WINDOW_MS);
      this.#sent.set(key, recent);
      return Math.max((this.#blocked.get(key) ?? 0) - now, recent.length >= max ? Number(recent[recent.length - max] ?? now) + RATE_WINDOW_MS - now : 0);
    }));
  }
  reserve(keys: readonly RateKey[]): number {
    const wait = this.waitMs(keys);
    if (wait === 0) for (const { key } of keys) this.#sent.get(key)?.push(this.#clock.nowMs());
    return wait;
  }
  block(key: string, ms: number): void { this.#blocked.set(key, Math.max(this.#blocked.get(key) ?? 0, this.#clock.nowMs() + ms)); }
}

/** What all processes of one host must agree on, besides the rate. */
export interface CredentialState {
  /** Registers the revision in use. False when a newer one is known, so an old manifest cannot return. */
  advance(credentialRef: string, revision: number): boolean;
  /** The newest revision that any process has installed, or 0. */
  revision(credentialRef: string): number;
  /** Final for this token. */
  revoke(tokenId: string): void;
  isRevoked(tokenId: string): boolean;
}
export class MemoryCredentialState implements CredentialState {
  readonly #revisions = new Map<string, number>();
  readonly #revoked = new Set<string>();
  advance(ref: string, revision: number): boolean { if (revision < this.revision(ref)) return false; this.#revisions.set(ref, revision); return true; }
  revision(ref: string): number { return this.#revisions.get(ref) ?? 0; }
  revoke(tokenId: string): void { this.#revoked.add(tokenId); }
  isRevoked(tokenId: string): boolean { return this.#revoked.has(tokenId); }
}

/**
 * Rate and credential state in one SQLite file that all processes of a host open. Each change is one
 * immediate transaction, so two processes cannot both take the last request. The file holds references
 * and token ids, and no credential. If it cannot be read or written, the call throws and nothing is sent.
 */
export class SharedState implements RatePort, CredentialState {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  constructor(path: string, clock: Clock) {
    this.#clock = clock;
    this.#db = new DatabaseSync(path, { allowExtension: false });
    try {
      this.#db.exec('PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF;');
      claimVersion(this.#db);
      if (path !== ':memory:') { chmodSync(path, 0o600); this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;'); }
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS sent (key TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
        CREATE INDEX IF NOT EXISTS sent_by_key ON sent (key, at);
        CREATE TABLE IF NOT EXISTS blocked (key TEXT PRIMARY KEY, until INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS revision (ref TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS revoked (token TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;`);
    } catch (cause) { this.#db.close(); throw new AxalError('STATE_UNAVAILABLE', 'the shared state cannot be opened', { cause }); }
  }
  #atomic<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.#db.exec('COMMIT'); return value; } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #number(sql: string, ...values: (string | number)[]): number | null { const row = this.#db.prepare(sql).get(...values); return row ? Number(Object.values(row)[0]) : null; }
  waitMs(keys: readonly RateKey[]): number {
    const now = this.#clock.nowMs();
    return longest(keys.map(({ key, max }) => {
      // The request that has to leave the window before another one fits.
      const oldest = this.#number('SELECT at FROM sent WHERE key = ? AND at > ? ORDER BY at DESC LIMIT 1 OFFSET ?', key, now - RATE_WINDOW_MS, max - 1);
      return Math.max((this.#number('SELECT until FROM blocked WHERE key = ?', key) ?? 0) - now, oldest === null ? 0 : oldest + RATE_WINDOW_MS - now);
    }));
  }
  reserve(keys: readonly RateKey[]): number {
    return this.#atomic(() => {
      const now = this.#clock.nowMs();
      this.#db.prepare('DELETE FROM sent WHERE at <= ?').run(now - RATE_WINDOW_MS);
      const wait = this.waitMs(keys);
      if (wait === 0) for (const { key } of keys) this.#db.prepare('INSERT INTO sent (key, at) VALUES (?, ?)').run(key, now);
      return wait;
    });
  }
  block(key: string, ms: number): void { this.#db.prepare('INSERT INTO blocked (key, until) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET until = max(until, excluded.until)').run(key, this.#clock.nowMs() + ms); }
  advance(ref: string, revision: number): boolean {
    return this.#atomic(() => {
      if (revision < this.revision(ref)) return false;
      this.#db.prepare('INSERT INTO revision (ref, value) VALUES (?, ?) ON CONFLICT (ref) DO UPDATE SET value = excluded.value').run(ref, revision);
      return true;
    });
  }
  revision(ref: string): number { return this.#number('SELECT value FROM revision WHERE ref = ?', ref) ?? 0; }
  revoke(tokenId: string): void { this.#db.prepare('INSERT OR IGNORE INTO revoked (token, at) VALUES (?, ?)').run(tokenId, this.#clock.nowMs()); }
  isRevoked(tokenId: string): boolean { return this.#number('SELECT 1 FROM revoked WHERE token = ?', tokenId) !== null; }
  close(): void { this.#db.close(); }
}

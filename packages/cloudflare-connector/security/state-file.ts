import { chmodSync, statSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { AxalError } from '../contracts.ts';

/**
 * One SQLite file that all processes of a host share. Every change is one immediate transaction: it is there completely
 * or not at all, also when a process is killed in the middle. What is in the file is checked and not believed.
 * Whatever goes wrong here throws, and then nothing is sent.
 */
export class StateFile {
  readonly #db: DatabaseSync;
  readonly #path: string | null;
  /** Which file it is, whatever its path. Null in memory. */
  readonly name: string | null;
  readonly #statements = new Map<string, StatementSync>();
  /** `prepare` runs in one transaction. It gets the version of the file and brings it to `version`. */
  constructor(path: string, what: string, version: number, prepare: (db: DatabaseSync, found: number) => void) {
    this.#path = path === ':memory:' ? null : path;
    this.#db = new DatabaseSync(path, { allowExtension: false });
    try {
      this.#db.exec('PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;');
      const found = (): number => Number(this.#db.prepare('PRAGMA user_version').get()?.['user_version']);
      // Looked at before anything is written, so the file of a later version stays as it is.
      if (found() > version) throw new AxalError('STATE_UNAVAILABLE', `${what} was written by a later version`);
      if (this.#path !== null) { chmodSync(path, 0o600); this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;'); }
      if (this.#db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'] !== 'ok') throw new Error('damaged');
      this.name = this.#name();
      this.atomic(() => { prepare(this.#db, found()); this.#db.exec(`PRAGMA user_version = ${version}`); });
    } catch (cause) { this.#db.close(); throw cause instanceof AxalError ? cause : new AxalError('STATE_UNAVAILABLE', `${what} cannot be opened`, { cause }); }
  }
  #name(): string | null { if (this.#path === null) return null; const s = statSync(this.#path); return `${s.dev}/${s.ino}`; }
  /** A process that holds a file which was deleted or replaced would count where nobody else looks. */
  assertSame(): void {
    let now: string | null = null;
    try { now = this.#name(); } catch { /* gone */ }
    if (now !== this.name) throw new AxalError('STATE_REPLACED', 'the state file was replaced or deleted while it was in use');
  }
  atomic<T>(work: () => T): T {
    this.assertSame();
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.#db.exec('COMMIT'); return value; } catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
  }
  sql(text: string): StatementSync { let s = this.#statements.get(text); if (!s) this.#statements.set(text, s = this.#db.prepare(text)); return s; }
  close(): void { this.#db.close(); }
}

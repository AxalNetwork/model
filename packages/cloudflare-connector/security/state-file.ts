import { chmodSync, statSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { AxalError } from '../contracts.ts';

const WAL_RETRY_MS = 5_000;

/** SQLite may report a busy journal transition without honoring busy_timeout. */
function enableWal(db: DatabaseSync): void {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + WAL_RETRY_MS;
  for (;;) {
    try {
      if (db.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'] !== 'wal') throw new Error('WAL mode was refused');
      return;
    } catch (error) {
      const code = Number((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff;
      const remaining = deadline - performance.now();
      if ((code !== 5 && code !== 6) || remaining <= 0) throw error;
      Atomics.wait(wait, 0, 0, Math.min(10, remaining));
    }
  }
}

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
      this.name = this.#name();
      const supportedVersion = (): number => {
        const found = Number(this.#db.prepare('PRAGMA user_version').get()?.['user_version']);
        if (found > version) throw new AxalError('STATE_UNAVAILABLE', `${what} was written by a later version`);
        return found;
      };
      // Check before changing the journal and again under lock before updating the schema.
      supportedVersion();
      if (this.#path !== null) {
        chmodSync(path, 0o600);
        enableWal(this.#db);
        this.#db.exec('PRAGMA synchronous = FULL');
      }
      if (this.#db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'] !== 'ok') throw new Error('damaged');
      this.atomic(() => { prepare(this.#db, supportedVersion()); this.#db.exec(`PRAGMA user_version = ${version}`); });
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
    try {
      this.assertSame();
      const value = work();
      this.assertSame();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }
  sql(text: string): StatementSync { let s = this.#statements.get(text); if (!s) this.#statements.set(text, s = this.#db.prepare(text)); return s; }
  close(): void { this.#db.close(); }
}

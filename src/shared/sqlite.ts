import { backup, DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { chmodSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AxalError, nowUtc, sha256, type Clock } from '@axalnetwork/engineering-contracts';

export type Row = Record<string, SQLOutputValue>;
export type Params = readonly SQLInputValue[];

/** The storage surface modules code against. One process owns a file's writes; SQLite serialises the rest. */
export interface Database {
  readonly path: string;
  run(sql: string, params?: Params): { changes: number };
  get(sql: string, params?: Params): Row | undefined;
  all(sql: string, params?: Params): Row[];
  rows(sql: string, params?: Params): Iterable<Row>;
  /** BEGIN IMMEDIATE, so a read-then-write takes the write lock first. A nested call is a savepoint. */
  transaction<T>(work: () => T): T;
  /** Applies pending migrations for one module. Changing an applied migration is refused. */
  migrate(module: string, migrations: readonly Migration[]): void;
  /** Empty when the file passes SQLite's integrity and foreign key checks. */
  integrityProblems(): string[];
  /** Consistent online copy, written beside the target and then renamed into place. Refuses to overwrite. */
  backupTo(target: string): Promise<void>;
  close(): void;
}
export type Migration = { id: number; name: string; sql: string };
/** What a file holds of one module, compared with this code. `changed`: a migration differs from the one that was applied. */
export type SchemaState = 'missing' | 'pending' | 'newer' | 'changed' | 'current';

/** SQLite says why it failed. A file that is in use or may not be read is not a damaged file. */
function storageError(cause: unknown): AxalError {
  const code = Number((cause as { errcode?: unknown } | null)?.errcode ?? 0) & 0xff;
  if (code === 5 || code === 6) return new AxalError('STORAGE_BUSY', 'another process is using the database', { cause, retryable: true });
  if (code === 3 || code === 8 || code === 10 || code === 14) return new AxalError('STORAGE_UNREADABLE', 'the database cannot be opened. Check the path and the permissions', { cause });
  return new AxalError('STORAGE_CORRUPT', 'the file is not a readable SQLite database', { cause });
}

/** SQLite does not wait for `busy_timeout` when it changes to WAL, so of several programs that open a new file together some would fail. */
function useWal(db: DatabaseSync): void {
  for (let left = 500; ; left -= 1) {
    try { db.exec('PRAGMA journal_mode = WAL'); return; } catch (cause) { if (left === 0 || storageError(cause).code !== 'STORAGE_BUSY') throw cause; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

export function openDatabase(path: string, options: { clock: Clock; readOnly?: boolean }): Database {
  return open(path, path, options);
}

/** Opens existing writable state without creating it, changing permissions or selecting a journal mode. */
export function openExistingDatabase(path: string, options: { clock: Clock }): Database {
  const uri = pathToFileURL(resolve(path));
  uri.searchParams.set('mode', 'rw');
  return open(path, uri.href, { ...options, preserveFile: true });
}
function open(path: string, location: string, options: { clock: Clock; readOnly?: boolean; preserveFile?: boolean }): Database {
  let db: DatabaseSync;
  try { db = new DatabaseSync(location, { readOnly: options.readOnly ?? false, allowExtension: false, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false }); } catch (cause) { throw storageError(cause); }
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    if (!options.readOnly) {
      if (!options.preserveFile) {
        if (path !== ':memory:') chmodSync(path, 0o600);
        useWal(db);
      }
      db.exec('PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;');
    }
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
  } catch (cause) {
    db.close();
    throw storageError(cause);
  }

  let depth = 0;
  const api: Database = {
    path,
    run: (sql, params = []) => ({ changes: Number(db.prepare(sql).run(...params).changes) }),
    get: (sql, params = []) => db.prepare(sql).get(...params) as Row | undefined,
    all: (sql, params = []) => db.prepare(sql).all(...params) as Row[],
    rows: (sql, params = []) => db.prepare(sql).iterate(...params) as Iterable<Row>,
    transaction(work) {
      const savepoint = depth > 0 ? `nested_${depth}` : null;
      try { db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE'); } catch (error) { throw storageError(error); }
      depth += 1;
      try {
        const result = work();
        if (result instanceof Promise) throw new TypeError('a transaction must be synchronous');
        db.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
        throw error;
      } finally { depth -= 1; }
    },
    migrate(module, migrations) {
      if (!/^[a-z][a-z0-9_]{1,40}$/.test(module)) throw new AxalError('MIGRATION_DRIFT', 'invalid module name');
      api.transaction(() => {
        db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (module TEXT NOT NULL, id INTEGER NOT NULL, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (module, id)) STRICT');
        const applied = api.all('SELECT id, name, checksum FROM schema_migrations WHERE module = ? ORDER BY id', [module]);
        migrations.forEach((m, i) => { if (m.id !== i + 1) throw new AxalError('MIGRATION_DRIFT', `${module}: migration ids must be 1, 2, 3 and so on`); });
        if (applied.length > migrations.length) throw new AxalError('MIGRATION_DRIFT', `${module}: the database is newer than this code`);
        for (const m of migrations) {
          const checksum = sha256(m.sql);
          const before = applied[m.id - 1];
          if (before) {
            if (before['checksum'] !== checksum) throw new AxalError('MIGRATION_DRIFT', `${module}: migration ${m.id} changed after it was applied`);
            continue;
          }
          db.exec(m.sql);
          api.run('INSERT INTO schema_migrations VALUES (?, ?, ?, ?, ?)', [module, m.id, m.name, checksum, nowUtc(options.clock)]);
        }
      });
    },
    integrityProblems() {
      try {
        const integrity = api.all('PRAGMA integrity_check').map((r) => String(Object.values(r)[0])).filter((v) => v !== 'ok');
        const keys = api.all('PRAGMA foreign_key_check').map((r) => `foreign key violation in ${String(r['table'])}`);
        return [...integrity, ...keys];
      } catch (error) { return [error instanceof Error ? error.message : 'integrity check failed']; }
    },
    async backupTo(target) {
      if (existsSync(target)) throw new AxalError('DIGEST_CONFLICT', 'the backup target already exists');
      const partial = `${target}.partial`;
      rmSync(partial, { force: true });
      await backup(db, partial);
      chmodSync(partial, 0o600);
      renameSync(partial, target);
    },
    close: () => db.close(),
  };
  return api;
}

/** Reads which migrations of a module a database has. Never creates, applies or repairs one. */
export function schemaState(db: Database, module: string, migrations: readonly Migration[]): SchemaState {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'")) return 'missing';
  const applied = db.all('SELECT id, checksum FROM schema_migrations WHERE module = ? ORDER BY id', [module]);
  if (!applied.length) return 'missing';
  if (applied.slice(0, migrations.length).some((row, i) => row['id'] !== i + 1 || row['checksum'] !== sha256(migrations[i]!.sql))) return 'changed';
  return applied.length > migrations.length ? 'newer' : applied.length < migrations.length ? 'pending' : 'current';
}

/**
 * Reads an existing file at one moment and changes nothing in it. While nobody uses the file, no lock or log file appears
 * beside it, and a read-only folder is enough. While somebody writes, SQLite's own log keeps the reader consistent.
 * Waits at most five seconds for a lock.
 */
export function inspectDatabase<T>(path: string, options: { clock: Clock }, read: (db: Database) => T): T {
  const mark = (): string | null => {
    if (['-wal', '-journal'].some((suffix) => existsSync(path + suffix))) return null;
    const s = statSync(path, { bigint: true });
    return [s.ino, s.size, s.mtimeNs].join(' ');
  };
  const at = (location: string): T => {
    const db = open(path, location, { ...options, readOnly: true });
    try {
      db.run('BEGIN');
      db.get('SELECT count(*) FROM sqlite_schema'); // takes the lock now, so that a busy file is not mistaken for a damaged one
      return read(db);
    } catch (error) { throw (error as { code?: unknown }).code === 'ERR_SQLITE_ERROR' ? storageError(error) : error; } finally { db.close(); }
  };
  const before = mark();
  if (before === null) return at(path);
  // `immutable` skips every lock. That is right only if nobody wrote meanwhile, so an answer counts only for an unchanged file.
  const alone = new URL(pathToFileURL(resolve(path)));
  alone.searchParams.set('immutable', '1');
  let answer: () => T;
  try { const value = at(alone.href); answer = () => value; } catch (error) { answer = () => { throw error; }; }
  return mark() === before ? answer() : at(path);
}

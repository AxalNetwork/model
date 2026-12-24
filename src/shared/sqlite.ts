import { backup, DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs';
import { sha256 } from './canonical.ts';
import type { Clock } from './clock.ts';
import { nowUtc } from './clock.ts';
import { AxalError } from './errors.ts';

export type Row = Record<string, SQLOutputValue>;
export type Params = readonly SQLInputValue[];

/** The storage surface modules code against. One process owns a file's writes; SQLite serialises the rest. */
export interface Database {
  readonly path: string;
  run(sql: string, params?: Params): { changes: number };
  get(sql: string, params?: Params): Row | undefined;
  all(sql: string, params?: Params): Row[];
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

export function openDatabase(path: string, options: { clock: Clock; readOnly?: boolean }): Database {
  const db = new DatabaseSync(path, { readOnly: options.readOnly ?? false, allowExtension: false, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    if (!options.readOnly) {
      if (path !== ':memory:') chmodSync(path, 0o600);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;');
    }
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
  } catch (cause) {
    db.close();
    throw new AxalError('STORAGE_CORRUPT', 'the file is not a readable SQLite database', { cause });
  }

  let depth = 0;
  const api: Database = {
    path,
    run: (sql, params = []) => ({ changes: Number(db.prepare(sql).run(...params).changes) }),
    get: (sql, params = []) => db.prepare(sql).get(...params) as Row | undefined,
    all: (sql, params = []) => db.prepare(sql).all(...params) as Row[],
    transaction(work) {
      const savepoint = depth > 0 ? `nested_${depth}` : null;
      db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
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

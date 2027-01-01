import { createHash } from 'node:crypto';
import { AxalError, openDatabase, openExistingDatabase, type Database, type SchemaState } from '#shared';
import { operatorEngine, type Operator } from './engine.ts';
import { withVerifiedCopy } from './snapshot.ts';
import { readState, stateSchema } from './status.ts';

const identifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Includes schema, exact typed row values, row identities, and application metadata, regardless of SQLite page placement. */
function logicalState(db: Database): string {
  const hash = createHash('sha256');
  const add = (value: unknown) => hash.update(`${JSON.stringify(value)}\n`);
  add(['application', db.get('PRAGMA application_id'), db.get('PRAGMA user_version'), db.get('PRAGMA encoding')]);
  for (const row of db.rows('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name COLLATE BINARY')) add(['schema', row]);
  for (const row of db.rows("SELECT name, type, wr FROM pragma_table_list WHERE schema = 'main' AND type <> 'view' AND name <> 'sqlite_schema' ORDER BY name COLLATE BINARY")) {
    if (row.type !== 'table') throw new AxalError('BACKUP_STATE_UNKNOWN', 'this database contains a table whose contents cannot be safely compared');
    const table = String(row.name);
    const names = db.all('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid', [table]).map(column => String(column.name));
    const rowid = row.wr === 0 ? ['rowid', '_rowid_', 'oid'].find(id => !names.some(name => name.toLowerCase() === id)) : undefined;
    const fields = (rowid ? [rowid, ...names] : names).flatMap(name => {
      const column = identifier(name);
      return [`typeof(${column})`, `CASE typeof(${column}) WHEN 'text' THEN hex(${column}) WHEN 'blob' THEN hex(${column}) WHEN 'integer' THEN printf('%lld', ${column}) WHEN 'real' THEN printf('%!.26g', ${column}) ELSE NULL END`];
    });
    add(['table', table]);
    for (const values of db.rows(`SELECT ${fields.map((field, i) => `${field} AS v${i}`).join(', ')} FROM ${identifier(table)} ORDER BY ${fields.map((_, i) => `v${i} COLLATE BINARY`).join(', ')}`)) add(['row', Object.values(values)]);
  }
  return hash.digest('hex');
}

function usable(schema: SchemaState): void {
  if (schema === 'current' || schema === 'pending') return;
  if (schema === 'newer' || schema === 'changed') throw new AxalError('MIGRATION_DRIFT', 'the state was made by other code. Run `status`');
  throw new AxalError('MIGRATION_REQUIRED', 'the state has no supported schema. Run `status`');
}

export function upgradeState(path: string, backupPath: string, operator: Operator): { backup: string; before: SchemaState; after: SchemaState } {
  return withVerifiedCopy(backupPath, path, operator.project, (file, manifest) => {
    const saved = openDatabase(file, { clock: operator.clock, readOnly: true });
    let expected: string;
    try {
      if (saved.integrityProblems().length) throw new AxalError('BACKUP_CORRUPT', 'the backup failed SQLite integrity checks');
      expected = logicalState(saved);
    } finally { saved.close(); }
    const initial = readState(path, operator.clock, stateSchema);
    usable(initial);
    const db = openExistingDatabase(path, { clock: operator.clock });
    try {
      // Include committed WAL rows and hold the writer slot through the last migration and its verification.
      return db.transaction(() => {
        const before = stateSchema(db);
        usable(before);
        if (before === 'pending') {
          if (db.integrityProblems().length) throw new AxalError('STORAGE_CORRUPT', 'the live state failed SQLite integrity checks');
          if (logicalState(db) !== expected) throw new AxalError('BACKUP_STALE', 'the verified backup differs from live state. Take a new backup before upgrading');
          try { operatorEngine(db, operator); }
          catch (cause) { throw new AxalError('MIGRATION_FAILED', 'the upgrade transaction was rolled back', { cause }); }
        }
        const after = stateSchema(db);
        if (after !== 'current') throw new AxalError('MIGRATION_FAILED', 'the upgrade did not reach the current schema');
        return { backup: manifest.digest, before, after };
      });
    } finally { db.close(); }
  });
}

import { assertRecord, AxalError, canonicalize, describe, parseRecord, type ContractKind, type ContractRecord, type RecordByKind } from '@axalnetwork/engineering-contracts';
import { schemaState, type Database, type Migration, type Row, type SchemaState } from './sqlite.ts';

const MIGRATIONS: readonly Migration[] = [{
  id: 1,
  name: 'records',
  sql: `CREATE TABLE records (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT NOT NULL, digest TEXT NOT NULL,
    created_at TEXT NOT NULL, body TEXT NOT NULL
  ) STRICT;
  CREATE INDEX records_by_task ON records (project, task_id, kind, created_at, id);
  CREATE TRIGGER records_no_update BEFORE UPDATE ON records BEGIN SELECT RAISE(ABORT, 'records are append-only'); END;`,
}];

export const recordSchema = (db: Database): SchemaState => schemaState(db, 'records', MIGRATIONS);

/**
 * Append-only store for sealed records of one project. Records are validated on the way in and again
 * on the way out, so an edited database file reads as tampered. Deletion exists only for retention.
 */
export class RecordStore {
  readonly #db: Database;
  readonly project: string;
  constructor(db: Database, project: string, initialize = true) {
    this.#db = db;
    this.project = project;
    if (initialize) db.migrate('records', MIGRATIONS);
  }

  /** Same id and digest: no change. Same id, other digest: refused with DIGEST_CONFLICT. */
  put(record: ContractRecord): 'inserted' | 'duplicate' {
    const valid = assertRecord(record, { project: this.project });
    return this.#db.transaction(() => {
      const existing = this.#db.get('SELECT digest FROM records WHERE id = ?', [valid.id]);
      if (existing) {
        if (existing['digest'] === valid.digest) return 'duplicate';
        throw new AxalError('DIGEST_CONFLICT', `${valid.id} already exists with other content`);
      }
      this.#db.run('INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?)', [valid.id, valid.kind, valid.project, valid.taskId, valid.digest, valid.createdAt, canonicalize(valid)]);
      return 'inserted';
    });
  }

  get<K extends ContractKind>(kind: K, id: string): RecordByKind[K] | undefined {
    const row = this.#db.get('SELECT * FROM records WHERE id = ? AND kind = ? AND project = ?', [id, kind, this.project]);
    return row && this.#read(kind, row);
  }

  listByTask<K extends ContractKind>(kind: K, taskId: string): RecordByKind[K][] {
    return this.#db.all('SELECT * FROM records WHERE project = ? AND task_id = ? AND kind = ? ORDER BY created_at, id', [this.project, taskId, kind]).map((r) => this.#read(kind, r));
  }

  /** Retention only. Returns whether a record was removed. The caller records the deletion receipt. */
  purge(id: string): boolean {
    return this.#db.run('DELETE FROM records WHERE id = ? AND project = ?', [id, this.project]).changes === 1;
  }

  #read<K extends ContractKind>(kind: K, row: Row): RecordByKind[K] {
    const result = parseRecord(String(row['body']), { project: this.project, kind });
    if (!result.ok) throw new AxalError('STORAGE_CORRUPT', `stored record is invalid: ${describe(result.issues)}`, { issues: result.issues });
    const { record } = result;
    // The columns choose which body is read, so they must describe that body.
    if (row['id'] !== record.id || row['task_id'] !== record.taskId || row['digest'] !== record.digest || row['created_at'] !== record.createdAt) throw new AxalError('STORAGE_CORRUPT', `the row of ${String(row['id'])} holds another record`);
    return record;
  }
}

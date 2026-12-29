import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { canonicalize, deriveId, inspectDatabase, ManualClock, openDatabase, RecordStore, schemaState } from '#shared';
import { PROJECT, sourceRef, task, TASK_ID, T0 } from '#test-support/records';

const clock = new ManualClock(T0);
const temp = (t: TestContext): string => { const dir = mkdtempSync(join(tmpdir(), 'axal-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const memory = () => openDatabase(':memory:', { clock });

test('records round trip, and repeats are idempotent', () => {
  const store = new RecordStore(memory(), PROJECT);
  assert.equal(store.put(task()), 'inserted');
  assert.equal(store.put(task()), 'duplicate');
  assert.throws(() => store.put(task({ title: 'Changed' })), { code: 'DIGEST_CONFLICT' });
  store.put(sourceRef());
  assert.deepEqual(store.get('Task', TASK_ID), task());
  assert.equal(store.get('Review', TASK_ID), undefined);
  assert.equal(store.listByTask('SourceRef', TASK_ID).length, 1);
  assert.equal(store.purge(TASK_ID), true);
  assert.equal(store.purge(TASK_ID), false);
});

test('a store holds one project and refuses records of another', () => {
  const db = memory();
  assert.throws(() => new RecordStore(db, 'another-project').put(task()), { code: 'PROJECT_MISMATCH' });
  new RecordStore(db, PROJECT).put(task());
  assert.equal(new RecordStore(db, 'another-project').get('Task', TASK_ID), undefined);
});

test('a new file that another program is about to write is waited for, and not refused at once', async (t) => {
  const path = join(temp(t), 'new.sqlite');
  // SQLite itself does not wait here when the file changes to WAL.
  const other = spawn(process.execPath, ['--no-warnings', '-e', `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
    db.exec('CREATE TABLE theirs (a); BEGIN IMMEDIATE'); console.log('held'); setTimeout(() => { db.exec('INSERT INTO theirs VALUES (1); COMMIT'); db.close(); }, 300);`, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = once(other, 'close'); await once(other.stdout, 'data');
  const db = openDatabase(path, { clock });
  try {
    assert.equal(db.get('PRAGMA journal_mode')?.['journal_mode'], 'wal');
    assert.equal(db.get('SELECT count(*) AS n FROM theirs')?.['n'], 1);
  } finally { db.close(); }
  assert.equal((await ended)[0], 0);
});

test('stored records cannot be updated, and an edited file reads as corrupt', () => {
  const db = memory();
  const store = new RecordStore(db, PROJECT);
  store.put(task());
  assert.throws(() => db.run("UPDATE records SET kind = 'x'"), /append-only/);
  db.run('DROP TRIGGER records_no_update');
  db.run("UPDATE records SET body = replace(body, 'low', 'high')");
  assert.throws(() => store.get('Task', TASK_ID), { code: 'STORAGE_CORRUPT' });
});

test('migrations apply once and refuse drift', () => {
  const db = memory();
  const one = { id: 1, name: 'one', sql: 'CREATE TABLE t (a INTEGER) STRICT' };
  db.migrate('demo', [one]);
  db.migrate('demo', [one]);
  assert.throws(() => db.migrate('demo', [{ ...one, sql: `${one.sql} ` }]), { code: 'MIGRATION_DRIFT' });
  assert.throws(() => db.migrate('demo', []), { code: 'MIGRATION_DRIFT' });
  assert.throws(() => db.migrate('gap', [{ ...one, id: 2 }]), { code: 'MIGRATION_DRIFT' });
  assert.throws(() => db.migrate('demo', [one, { id: 2, name: 'two', sql: 'CREATE TABLE u (a INTEGER) STRICT; CREATE TABLE t (a INTEGER) STRICT' }]));
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name = 'u'"), undefined, 'a failed migration leaves nothing');
});

test('a failed transaction rolls back; a failed nested one rolls back alone', () => {
  const db = memory();
  db.migrate('demo', [{ id: 1, name: 'one', sql: 'CREATE TABLE t (a INTEGER) STRICT' }]);
  const insert = (n: number): void => { db.run('INSERT INTO t VALUES (?)', [n]); };
  assert.throws(() => db.transaction(() => { insert(1); throw new Error('stop'); }), /stop/);
  db.transaction(() => {
    insert(2);
    assert.throws(() => db.transaction(() => { insert(3); throw new Error('inner'); }), /inner/);
  });
  assert.throws(() => db.transaction(() => Promise.resolve()), /synchronous/);
  assert.deepEqual(db.all('SELECT a FROM t').map((r) => r['a']), [2]);
});

test('files are private, backups are complete and never overwrite', async (t) => {
  const dir = temp(t);
  const db = openDatabase(join(dir, 'a.sqlite'), { clock });
  t.after(() => db.close());
  new RecordStore(db, PROJECT).put(task());
  assert.equal(statSync(join(dir, 'a.sqlite')).mode & 0o777, 0o600);
  await db.backupTo(join(dir, 'b.sqlite'));
  await assert.rejects(db.backupTo(join(dir, 'b.sqlite')), { code: 'DIGEST_CONFLICT' });
  const copy = openDatabase(join(dir, 'b.sqlite'), { clock });
  assert.deepEqual(copy.integrityProblems(), []);
  assert.deepEqual(new RecordStore(copy, PROJECT).get('Task', TASK_ID), task());
  copy.close();
});

test('a file that is not a database is refused, and foreign key damage is found', (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'bad.sqlite'), 'not a database, only some text that is long enough'.repeat(100));
  assert.throws(() => openDatabase(join(dir, 'bad.sqlite'), { clock }), { code: 'STORAGE_CORRUPT' });
  const raw = new DatabaseSync(join(dir, 'fk.sqlite'), { enableForeignKeyConstraints: false });
  raw.exec('CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p (id)); INSERT INTO c VALUES (9)');
  raw.close();
  const db = openDatabase(join(dir, 'fk.sqlite'), { clock });
  assert.equal(db.integrityProblems().length, 1);
  db.close();
});

test('a valid record stored in the row of another one reads as corrupt', () => {
  const db = memory();
  const store = new RecordStore(db, PROJECT);
  const other = sourceRef({ id: deriveId('src', 'other') });
  store.put(sourceRef());
  store.put(other);
  db.run('DROP TRIGGER records_no_update');
  db.run('UPDATE records SET body = ? WHERE id = ?', [canonicalize(other), sourceRef().id]);
  assert.throws(() => store.get('SourceRef', sourceRef().id), { code: 'STORAGE_CORRUPT' });
  assert.throws(() => store.listByTask('SourceRef', TASK_ID), { code: 'STORAGE_CORRUPT' });
  assert.deepEqual(store.get('SourceRef', other.id), other);
});

test('an inspection leaves nothing behind, and reads again when somebody wrote meanwhile', (t) => {
  const dir = temp(t), path = join(dir, 'a.sqlite');
  const write = (n: number): void => { const db = openDatabase(path, { clock }); db.migrate('demo', [{ id: 1, name: 'one', sql: 'CREATE TABLE t (a INTEGER) STRICT' }]); db.run('INSERT INTO t VALUES (?)', [n]); db.close(); };
  write(1);
  const seen: number[] = [];
  const count = inspectDatabase(path, { clock }, (db) => {
    seen.push(Number(db.get('SELECT count(*) AS n FROM t')?.['n']));
    if (seen.length === 1) write(2);
    return seen.at(-1);
  });
  assert.deepEqual([count, seen], [2, [1, 2]]);
  rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
  assert.throws(() => inspectDatabase(path, { clock }, (db) => db.run('INSERT INTO t VALUES (3)')));
  assert.throws(() => inspectDatabase(path, { clock }, () => { throw new RangeError('mine'); }), RangeError);
  assert.deepEqual(readdirSync(dir), ['a.sqlite']);
});

test('the state of a schema is read and not repaired', () => {
  const db = memory(), one = { id: 1, name: 'one', sql: 'CREATE TABLE t (a INTEGER) STRICT' }, two = { id: 2, name: 'two', sql: 'CREATE TABLE u (a INTEGER) STRICT' };
  assert.equal(schemaState(db, 'demo', [one]), 'missing');
  db.migrate('demo', [one]);
  assert.deepEqual([schemaState(db, 'demo', [one]), schemaState(db, 'demo', [one, two]), schemaState(db, 'demo', []), schemaState(db, 'demo', [{ ...one, sql: two.sql }]), schemaState(db, 'other', [one])], ['current', 'pending', 'newer', 'changed', 'missing']);
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name = 'u'"), undefined);
});

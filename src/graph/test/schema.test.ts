import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { checkStatement, diffSchemas, orderMigrations, renderSchemaImpact, replaySchema, schemaImpact, type DatabaseRule, type SchemaImpact } from '../index.ts';
import type { Conventions } from '../conventions.ts';
import { gitBlobId } from '../../mirror/index.ts';
import { manifestOf, Workbench, type Tree } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());

const M = 'worker/sql/migrations';
const rule = (more: Partial<DatabaseRule> = {}): DatabaseRule => ({ database: 'main', bindings: [{ config: 'worker/wrangler.toml', name: 'DB', sources: 'worker/src/' }], migrations: M, baseline: null, statedIn: 'fixture', ...more });
const replay = (...files: string[]) => replaySchema(rule(), files.map((text, index) => ({ path: `${M}/${String(index + 1).padStart(3, '0')}_x.sql`, text })));
const shape = (sql: string) => { const { schema } = replay(sql); return Object.fromEntries([...schema.tables].map(([name, table]) => [name, [...table.columns.values()].map((column) => `${column.name} ${column.type} ${column.notNull ? 1 : 0}`)])); };

const DDL = [
  'CREATE TABLE a (id INTEGER PRIMARY KEY, x TEXT NOT NULL, y INTEGER DEFAULT 3, z TEXT, UNIQUE (x, y));',
  'CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id), x TEXT, w TEXT);',
  'CREATE UNIQUE INDEX b_w ON b (w);', 'CREATE VIEW v AS SELECT id, x AS name FROM a;', 'CREATE VIEW n (one) AS SELECT id FROM a;',
];

test('the replayed schema is the one SQLite has after the same statements', () => {
  const cases = [
    ['ALTER TABLE a RENAME COLUMN z TO zz;'], ['ALTER TABLE b DROP COLUMN x;'], ['ALTER TABLE b RENAME TO c;', 'ALTER TABLE c ADD COLUMN extra TEXT NOT NULL DEFAULT \'n\';'],
    ['CREATE TABLE b_new (id INTEGER PRIMARY KEY, w TEXT NOT NULL);', 'INSERT INTO b_new SELECT id, w FROM b;', 'DROP TABLE b;', 'ALTER TABLE b_new RENAME TO b;'], ['DROP VIEW v;', 'DROP VIEW n;', 'DROP TABLE a;'],
    ['-- a comment; with a semicolon\nCREATE TABLE "q t" ("a b" TEXT, [c] INT, `d` DECIMAL(10, 2) CHECK (d > 0), e);'],
  ];
  for (const extra of cases) {
    const db = new DatabaseSync(':memory:');
    const all = [...DDL, ...extra].join('\n');
    db.exec(all);
    const real = Object.fromEntries((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => [name, (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string; type: string; notnull: number }[]).map((column) => `${column.name.toLowerCase()} ${column.type} ${column.notnull}`)]));
    const norm = (value: Record<string, string[]>) => Object.fromEntries(Object.entries(value).sort().map(([name, columns]) => [name, columns.map((column) => column.toLowerCase().replace(/\s+/g, ''))]));
    assert.deepEqual(norm(shape(all)), norm(real), extra.join(' '));
    db.close();
  }
});

/** SQLite's own answer: whether it can prepare the statement. */
const refused = (db: DatabaseSync, sql: string): string | null => { try { db.prepare(sql); return null; } catch (error) { return (error as Error).message; } };

test('a definite problem is one SQLite has too, and what it refuses for a name is found: 4,000 made statements', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(DDL.join('\n'));
  const { schema } = replay(DDL.join('\n'));
  // A fixed sequence, so that a failure can be repeated.
  let state = 7;
  const pick = <T>(list: readonly T[]): T => { state = (state * 48271) % 2147483647; return list[state % list.length]!; };
  const TABLES = ['a', 'b', 'v', 'a', 'b', 'gone'] as const;
  const COLUMNS = ['id', 'x', 'y', 'z', 'w', 'a_id', 'name', 'lost'] as const;
  const make = (): string => {
    const [t, u] = [pick(TABLES), pick(TABLES)];
    const c = (): string => pick(COLUMNS);
    return pick([
      () => `SELECT ${c()}, ${c()} FROM ${t} WHERE ${c()} = ?`,
      () => `SELECT p.${c()}, q.${c()} AS k FROM ${t} p JOIN ${u} q ON q.${c()} = p.${c()} ORDER BY k`,
      () => `SELECT * FROM ${t} WHERE EXISTS (SELECT 1 FROM ${u} i WHERE i.${c()} = ${t}.${c()})`,
      () => `WITH s AS (SELECT ${c()} AS one FROM ${t}) SELECT one FROM s WHERE s.${pick(['one', 'two'])} > 1`,
      () => `UPDATE ${pick(['a', 'b', 'gone'])} SET ${c()} = ? WHERE ${c()} = ? AND ${c()} IS NOT NULL`,
      () => `DELETE FROM ${pick(['a', 'b', 'gone'])} WHERE ${c()} IN (SELECT ${c()} FROM ${u})`,
      () => `INSERT INTO ${pick(['a', 'b'])} (id, ${pick(['x', 'w', 'lost'])}) VALUES (?, ?)`,
      () => `INSERT INTO b (id, w) VALUES (?, ?) ON CONFLICT(${pick(['id', 'w', 'x'])}) DO UPDATE SET ${pick(['x', 'w', 'lost'])} = excluded.${pick(['x', 'w', 'lost'])}`,
      () => `INSERT INTO b VALUES (${pick(['?, ?, ?', '?, ?, ?, ?'])})`,
      () => `SELECT CASE WHEN ${c()} IS NULL THEN 'n' ELSE lower(${c()}) END AS m, count(*) FROM ${t} GROUP BY m HAVING count(*) > 1`,
      () => `SELECT ${c()} FROM ${t} UNION ALL SELECT ${c()} FROM ${u} LIMIT 3`,
      () => `SELECT k.${c()} FROM (SELECT id, x FROM ${t}) k`,
      () => `SELECT (SELECT max(k.${pick(['t', 'x'])}) FROM (SELECT trim(${c()}) AS t FROM ${t}) k) AS first FROM a`,
      () => `SELECT k.${c()} FROM (SELECT * FROM ${t}) k JOIN n ON n.${pick(['one', 'id'])} = k.id`,
    ])();
  };
  let [broken, fine] = [0, 0];
  for (let index = 0; index < 4000; index += 1) {
    const sql = make();
    const real = refused(db, sql);
    if (real && /ambiguous/.test(real)) continue;
    const found = checkStatement(sql, schema).problems.filter((problem) => problem.certainty === 'definite' && problem.kind !== 'insert-omits-required');
    assert.equal(found.length > 0, real !== null, `${sql}\n  SQLite: ${real}\n  here: ${JSON.stringify(found)}`);
    if (real) broken += 1; else fine += 1;
  }
  assert.ok(broken > 500 && fine > 300, `${broken} broken, ${fine} fine`);
  db.close();
});

test('a text that code completes is not judged on the part that is missing', () => {
  const { schema } = replay(DDL.join('\n'));
  const at = (text: string) => checkStatement(text, schema);
  assert.deepEqual(at('SELECT \u0001 FROM a WHERE id = ?').problems, []);
  assert.equal(at('SELECT \u0001 FROM a WHERE id = ?').partial, true);
  assert.equal(at('SELECT id FROM \u0001 WHERE id = ?').computed, true);
  assert.deepEqual([at('SELECT id FROM a \u0001').computed, at('SELECT id FROM a, \u0001').computed, at('SELECT id FROM a JOIN \u0001 ON 1').computed], [false, true, true]);
  assert.equal(at('SELECT lost FROM a \u0001').problems[0]!.certainty, 'probable', 'the clause could join a table that has it');
  assert.deepEqual(at('SELECT id FROM a WHERE {FILTER}').problems, []);
  assert.deepEqual(at("SELECT 'lost' FROM a -- lost\n").problems, []);
});

test('the order is that of the runner, and a duplicate number or a file it cannot order is said', () => {
  assert.deepEqual(orderMigrations([`${M}/202601010000_b.sql`, `${M}/010_a.sql`, `${M}/002_z.sql`]).map((path) => path.split('/').at(-1)), ['002_z.sql', '010_a.sql', '202601010000_b.sql']);
  const codes = (files: { path: string; text: string }[]) => replaySchema(rule(), files).schema.gaps.map((gap) => gap.code);
  assert.ok(codes([{ path: `${M}/001_a.sql`, text: 'CREATE TABLE p (id INTEGER);' }, { path: `${M}/001_b.sql`, text: 'CREATE TABLE q (id INTEGER);' }]).includes('duplicate-sequence'));
  assert.ok(codes([{ path: `${M}/001_a.sql`, text: 'ALTER TABLE nowhere ADD COLUMN x TEXT;' }]).includes('does-not-apply'));
  assert.ok(codes([{ path: `${M}/001_a.sql`, text: 'CREATE TABLE copy AS SELECT 1 AS one;' }]).includes('unsupported-sql'));
});

test('a rename, a rebuild and a changed type are told apart, each with its statement', () => {
  const from = replay(DDL.join('\n')).schema;
  const kinds = (sql: string) => diffSchemas(from, replay(DDL.join('\n'), sql).schema).map((change) => `${change.kind} ${change.table}.${change.name}${change.to ? ` ${change.to}` : ''}`);
  assert.deepEqual(kinds('ALTER TABLE b RENAME COLUMN x TO note;'), ['column-renamed b.x note']);
  assert.deepEqual(kinds('ALTER TABLE b RENAME TO c;'), ['table-renamed b.null c']);
  assert.deepEqual(kinds('ALTER TABLE b ADD COLUMN n TEXT;'), ['column-added b.n']);
  assert.deepEqual(kinds('CREATE TABLE b2 (id INTEGER PRIMARY KEY, a_id TEXT REFERENCES a(id), x TEXT NOT NULL, w TEXT); INSERT INTO b2 SELECT * FROM b; DROP TABLE b; ALTER TABLE b2 RENAME TO b;').sort(), ['not-null-added b.x', 'type-changed b.a_id', 'unique-dropped b.w']);
  assert.deepEqual(kinds('SELECT 1;'), []);
});

// Two Workers with a table of the same name, each in its own database.
const conventions: Conventions = { generated: [], registries: [], aliases: [], origins: [{ from: 'web/', app: 'worker/src/index.ts#app' }], migrations: [M, 'archive/migrations'] };
const other: DatabaseRule = { database: 'archive', bindings: [{ config: 'archive/wrangler.toml', name: 'DB', sources: 'archive/src/' }, { config: 'worker/wrangler.toml', name: 'ARCHIVE', sources: 'worker/src/' }], migrations: 'archive/migrations', baseline: null, statedIn: 'fixture' };
const APP: Tree = {
  [`${M}/001_base.sql`]: "CREATE TABLE notes (id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL, body TEXT, label TEXT);\nCREATE TABLE audit (id INTEGER PRIMARY KEY, note_id INTEGER);\nCREATE TABLE plain (id INTEGER PRIMARY KEY, n INTEGER);\nCREATE TRIGGER notes_audit AFTER UPDATE ON notes BEGIN INSERT INTO audit (note_id) VALUES (new.id); END;\nCREATE VIEW owned AS SELECT id, owner_id FROM notes;\n",
  'archive/migrations/001_base.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL, body TEXT);\n',
  'worker/src/index.ts': "import { Hono } from 'hono';\nimport { note, list, copy, any, sorted } from './notes';\nconst app = new Hono();\napp.get('/api/notes/:id', async (c) => { const row = await note(c.env, 1); if (row.owner_id !== 1) return c.json({}, 403); return c.json(row); });\napp.get('/api/notes', async (c) => c.json(await list(c.env, 1)));\napp.get('/api/old', async (c) => c.json(await copy(c.env)));\napp.get('/api/any', async (c) => c.json(await any(c.env, 'notes')));\napp.get('/api/sorted', async (c) => c.json(await sorted(c.env, 'id')));\nexport default app;\n",
  'worker/src/notes.ts': "export async function note(env: any, id: number) { return env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first(); }\nexport async function list(env: any, user: number) { return env.DB.prepare('SELECT id, body FROM notes WHERE owner_id = ?').bind(user).all(); }\nexport async function copy(env: any) { return env.ARCHIVE.prepare('SELECT owner_id FROM notes').all(); }\nexport async function any(env: any, table: string) { return env.DB.prepare(`SELECT id FROM ${table}`).all(); }\nexport async function sorted(env: any, by: string) { return env.DB.prepare(`SELECT id FROM notes ORDER BY ${by}`).all(); }\nexport async function loose(db: any) { return db.prepare('SELECT owner_id FROM notes').all(); }\nexport async function plain(env: any) { return env.DB.prepare('SELECT n FROM plain').all(); }\n",
  'archive/src/index.ts': "export async function keep(env: any) { return env.DB.prepare('SELECT owner_id FROM notes').all(); }\n",
  'web/api.js': "export const notes = () => fetch('/api/notes');\n",
  'worker/test/notes.test.ts': "import { list } from '../src/notes';\ntest('list', () => list({}, 1));\n",
  'worker/test/plain.test.ts': "import { plain } from '../src/notes';\ntest('plain', () => plain({}));\n",
};
for (let index = 0; index < 60; index += 1) APP[`worker/src/still/part${index}.ts`] = `export const part${index} = ${index};\n`;
const source = (tree: Tree) => { const blobs = new Map(Object.values(tree).map((text) => { const content = Buffer.from(text); return [gitBlobId(content), content]; })); return { readBlobs: async (ids: readonly string[], on: (id: string, content: Buffer) => void) => { for (const id of ids) on(id, blobs.get(id)!); } }; };
const base = await bench.build(APP, { cache: 'schema', conventions });
async function impact(change: Tree, options: { full?: boolean; everything?: boolean; rules?: DatabaseRule[] } = {}): Promise<SchemaImpact> {
  const tree = { ...APP, ...change };
  for (const path of Object.keys(tree)) if (tree[path] === '') delete tree[path];
  const { graph } = await bench.build(tree, options.full ? { conventions } : { cache: 'schema', previous: base.path, conventions });
  return schemaImpact({ graph: base.graph, manifest: manifestOf(APP), source: source(APP) }, { graph, manifest: manifestOf(tree), source: source(tree) }, { rules: options.rules ?? [rule(), other], everything: options.everything ?? false });
}
const lines = (report: SchemaImpact) => report.findings.map((item) => `${item.class} ${item.worker}/${item.schema} ${item.consumer.symbol.split('#')[1] ?? item.consumer.kind}`).sort();
const RENAME = { [`${M}/002_rename.sql`]: 'ALTER TABLE notes RENAME COLUMN owner_id TO holder_id;\n' };

test('a renamed column: the query that names it is definite, the read of a whole row is probable, and a computed table is unknown', async () => {
  const report = await impact(RENAME);
  assert.deepEqual(report.changes.map((change) => `${change.database} ${change.detail}`), ['main notes.owner_id is now holder_id']);
  assert.deepEqual(lines(report), ['definite both/candidate list', 'probable both/candidate route:GET /api/notes/:id', 'unknown both/candidate any', 'unknown both/candidate loose', 'unknown both/candidate sorted']);
  const list = report.findings[0]!;
  assert.equal(list.definition!.path, `${M}/002_rename.sql`);
  assert.equal(APP['worker/src/notes.ts']!.slice(list.consumer.ref.startByte, list.consumer.ref.endByte), 'owner_id');
  assert.deepEqual(list.routes.map((route) => [route.path, route.frontend.map((use) => use.symbol)]), [['/api/notes', ['web/api.js#notes']]]);
  assert.equal(report.tests.first[0]!.path, 'worker/test/notes.test.ts');
  assert.equal(report.tests.scope, 'full-suite');
  assert.ok(!report.tests.first.some((item) => item.path === 'worker/test/plain.test.ts' && item.evidence === 'uses-symbol'));
  assert.match(report.sequence[0]!, /Do not release this/);
  assert.match(renderSchemaImpact(report), /Probable: these run/);
});

test('the same table name in another database is another table, and a statement without a binding is not guessed', async () => {
  const archive = await impact({ 'archive/migrations/002_rename.sql': 'ALTER TABLE notes RENAME COLUMN owner_id TO holder_id;\n' });
  assert.deepEqual([...new Set(archive.findings.map((item) => item.database))], ['archive']);
  assert.deepEqual(archive.findings.filter((item) => item.class === 'definite').map((item) => item.consumer.symbol).sort(), ['archive/src/index.ts#keep', 'worker/src/notes.ts#copy']);
  const alone = await impact(RENAME, { rules: [rule()] });
  assert.ok(lines(alone).includes('definite both/candidate loose'), 'with one database the statement can only go there');
});

test('the order of release follows from the four combinations', async () => {
  const fixed = APP['worker/src/notes.ts']!.replace('WHERE owner_id', 'WHERE holder_id');
  const both = await impact({ ...RENAME, 'worker/src/notes.ts': fixed, 'worker/src/index.ts': APP['worker/src/index.ts']!.replace('row.owner_id', 'row.holder_id') }, { rules: [rule({ bindings: [{ config: 'x', name: 'DB', sources: 'worker/src/' }] })] });
  const verdicts = Object.fromEntries(both.combinations.map((item) => [`${item.worker}/${item.schema}`, item.verdict]));
  assert.equal(verdicts['base/candidate'], 'breaks');
  assert.equal(verdicts['candidate/base'], 'breaks');
  assert.equal(verdicts['base/base'], 'fits');
  // `copy` and `loose` still name the old column here, because this rule set has one database.
  assert.equal(verdicts['candidate/candidate'], 'breaks');
  const added = await impact({ [`${M}/002_add.sql`]: 'ALTER TABLE notes ADD COLUMN tag TEXT;\n', 'worker/src/notes.ts': `${APP['worker/src/notes.ts']}export async function tag(env: any) { return env.DB.prepare('SELECT tag FROM notes').all(); }\n` });
  assert.equal(added.combinations.find((item) => item.worker === 'candidate' && item.schema === 'base')!.verdict, 'breaks');
  assert.match(added.sequence[0]!, /Apply the migration first/);
  assert.equal(added.combinations.find((item) => item.worker === 'base' && item.schema === 'candidate')!.definite, 0);
  const removed = await impact({ [`${M}/002_drop.sql`]: 'ALTER TABLE plain DROP COLUMN n;\n', 'worker/src/notes.ts': APP['worker/src/notes.ts']!.replace('SELECT n FROM plain', 'SELECT id FROM plain') });
  assert.match(removed.sequence[0]!, /Deploy the new Worker first/);
});

test('a compatible change, an unrelated table and a changed comment give no definite or probable finding', async () => {
  for (const change of [{ [`${M}/002_add.sql`]: 'ALTER TABLE notes ADD COLUMN tag TEXT;\n' }, { [`${M}/002_new.sql`]: 'CREATE TABLE fresh (id INTEGER PRIMARY KEY);\n' }, { [`${M}/002_index.sql`]: 'CREATE INDEX notes_body ON notes (body);\n' }, { 'worker/src/still/part1.ts': '// a comment\n' }]) {
    const report = await impact(change);
    assert.equal(report.counts.definite + report.counts.probable, 0, JSON.stringify(lines(report)));
  }
});

test('views and triggers break with the schema, and SQLite rewrites them on a rename', async () => {
  const dropped = await impact({ [`${M}/002_drop.sql`]: 'DROP TABLE audit;\n' });
  assert.ok(dropped.findings.some((item) => item.class === 'definite' && item.consumer.kind === 'trigger' && /notes_audit/.test(item.what)));
  assert.ok(!(await impact(RENAME)).findings.some((item) => item.consumer.kind === 'view'), 'the view follows the rename');
});

test('an edited, removed or late migration is never read as a safe change', async () => {
  const edited = await impact({ [`${M}/001_base.sql`]: APP[`${M}/001_base.sql`]!.replace('owner_id INTEGER NOT NULL, body', 'holder_id INTEGER NOT NULL, body') });
  assert.ok(edited.gaps.some((gap) => gap.code === 'modified-migration'));
  assert.ok(edited.findings.length > 0);
  assert.equal(edited.findings.filter((item) => item.database === 'main' && item.consumer.kind === 'statement' && item.class === 'definite').length, 0, 'an existing database may still have the old shape');
  const late = await impact({ [`${M}/000_early.sql`]: 'CREATE TABLE early (id INTEGER);\n' });
  assert.ok(late.gaps.some((gap) => gap.code === 'unordered-migration'));
  const copy = await impact({ [`${M}/002_copy.sql`]: 'CREATE TABLE made AS SELECT * FROM notes;\n' });
  assert.equal(copy.counts.unsupported, 1);
});

test('the report is the same again, from an incremental or a full graph, and when every statement is read', async () => {
  const first = await impact(RENAME);
  assert.equal((await impact(RENAME)).digest, first.digest);
  assert.deepEqual((await impact(RENAME, { full: true })).findings, first.findings);
  assert.deepEqual((await impact(RENAME, { everything: true })).findings, first.findings);
});

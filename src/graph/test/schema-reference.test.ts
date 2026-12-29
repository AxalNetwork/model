import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkStatement, diffSchemas, replaySchema } from '../index.ts';
import { unescape } from '../schema/consumers.ts';
import { readCases, runCases, type ReferenceCase } from '../schema/reference-cases.ts';
import { compareSchema, compareStatement, countOutcomes, openReference, type Outcome } from '../schema/reference.ts';

const CASES = readCases(readFileSync(new URL('../../../fixtures/graph/schema-reference/cases.json', import.meta.url), 'utf8'));
const rule = { database: 'made', bindings: [], migrations: 'm', baseline: null, statedIn: 'fixture' };
const schemaOf = (...files: string[]) => replaySchema(rule, files.map((text, i) => ({ path: `m/${i + 1}_x.sql`, text }))).schema;
const not = (list: Outcome[], ...verdicts: string[]): string[] => list.filter((one) => !verdicts.includes(one.verdict)).map((one) => `${one.verdict} ${one.detail}`);

/** What this reader does not look for. Each one is in the document, and SQLite refuses it for its shape and not for a name. */
const KNOWN_MISSES = ['misuse of aggregate function', 'row value misused', 'RAISE() may only be used', 'sub-select returns'];

test('the made cases: nothing is wrongly definite, and what is missed is on the list', () => {
  const result = runCases(CASES);
  // A null that is written into a required column is a matter of the row.
  assert.deepEqual(not(result.files, 'agree', 'explicit').filter((line) => !/^missed reviewed-data-values-null: .*NOT NULL constraint failed/.test(line)), []);
  assert.deepEqual(not(result.facts, 'agree', 'explicit'), []);
  assert.deepEqual(not(result.statements, 'agree', 'explicit').filter((line) => !KNOWN_MISSES.some((known) => line.startsWith('missed') && line.includes(known))), []);
  const counts = countOutcomes(result.statements);
  assert.ok(counts.agree > 650 && counts.explicit < 90 && counts.missed <= KNOWN_MISSES.length, JSON.stringify({ ...counts, kinds: undefined }));
  // The cases reach every kind of refusal, so an agreement is not an empty one.
  for (const kind of ['table-missing', 'column-missing', 'column-ambiguous', 'column-count', 'conflict-target-missing', 'generated-write', 'index-missing', 'insert-count', 'insert-omits-required', 'view-write', 'fits']) assert.ok((counts.kinds[kind]?.agree ?? 0) > 0, kind);
  assert.deepEqual(countOutcomes(runCases(CASES).statements), counts, 'the same again');
});

test('old and new Workers on old and new schemas are four separate answers', () => {
  const verdicts = Object.fromEntries(CASES.filter((one) => one.area === 'compatibility').map((one) => {
    const result = runCases([one]);
    assert.deepEqual(not(result.statements, 'agree'), []);
    const schema = schemaOf(...Object.values(one.files));
    return [one.id, one.statements.filter((sql) => checkStatement(sql, schema).problems.some((problem) => problem.certainty === 'definite')).length];
  }));
  // The last old text is refused only because an added column has the name of another table's column.
  assert.deepEqual(verdicts, { 'old-worker-old-schema': 0, 'old-worker-new-schema': 4, 'new-worker-old-schema': 3, 'new-worker-new-schema': 0 });
});

test('made migrations and statements that no person chose: the same answer as SQLite, or an open one', () => {
  let state = 11;
  const pick = <T>(list: readonly T[]): T => { state = (state * 48271) % 2147483647; return list[state % list.length]!; };
  const T = ['item', 'team', 'tag', 'entry', 'v', 'w'] as const;
  const C = ['id', 'title', 'note', 'team_id', 'name', 'label', 'word'] as const;
  // Half of the statements use only names that are likely to be there, so that many of them fit.
  let likely = false;
  const c = (): string => (likely ? pick(['id', 'note', 'id', 'note', 'title']) : pick(C));
  const t = (): string => (likely ? pick(['item', 'team', 'tag', 'item', 'v']) : pick(T));
  const base = 'CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT UNIQUE);\nCREATE TABLE item (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES team(id), title TEXT NOT NULL, note TEXT, CHECK (note <> title));\nCREATE TABLE tag (item_id INTEGER, word TEXT, note TEXT, PRIMARY KEY (item_id, word));';
  const step = (): string => pick([
    () => `ALTER TABLE ${t()} RENAME COLUMN ${c()} TO ${c()};`, () => `ALTER TABLE ${t()} RENAME TO ${t()};`, () => `ALTER TABLE ${t()} ADD COLUMN ${c()} TEXT;`, () => `ALTER TABLE ${t()} DROP COLUMN ${c()};`,
    () => `DROP TABLE ${t()};`, () => `DROP VIEW IF EXISTS ${t()};`, () => `CREATE INDEX IF NOT EXISTS ${pick(['i1', 'i2'])} ON ${t()} (${c()}) WHERE ${c()} IS NOT NULL;`, () => `CREATE UNIQUE INDEX ${pick(['i1', 'i2', 'i3'])} ON ${t()} (${c()}, lower(${c()}));`,
    () => `CREATE VIEW ${pick(['v', 'w'])} AS SELECT x.${c()}, ${c()} AS label FROM ${t()} x;`, () => `CREATE VIEW ${pick(['v', 'w'])} AS SELECT * FROM ${t()} WHERE ${c()} IS NOT NULL;`,
    () => `CREATE VIEW w AS SELECT a.${c()}, b.${c()} AS other FROM ${t()} a JOIN ${t()} b ON a.${c()} = b.${c()} WHERE a.id IN (SELECT ${c()} FROM ${t()});`,
    () => `CREATE TRIGGER ${pick(['g1', 'g2'])} AFTER ${pick(['INSERT', 'DELETE', 'UPDATE', 'UPDATE OF title'])} ON ${t()} BEGIN UPDATE ${t()} SET ${c()} = 1 WHERE ${c()} = 2; END;`,
    () => `CREATE TRIGGER ${pick(['g1', 'g2'])} AFTER ${pick(['INSERT', 'UPDATE'])} ON ${t()} WHEN new.${c()} > 9 BEGIN INSERT INTO ${t()} (${c()}) VALUES (new.${c()}); END;`,
    () => `INSERT INTO ${t()} (id, ${c()}) SELECT id, ${c()} FROM ${t()} WHERE 0;`, () => `UPDATE ${t()} SET ${c()} = ${c()};`,
  ])();
  const query = (): string => { likely = pick([true, false]); const sql = made(); likely = false; return sql; };
  const made = (): string => pick([
    () => `SELECT ${c()}, ${c()} FROM ${t()} ORDER BY ${c()}`, () => `SELECT ${pick(['*', 'x.*', 'y.*', 'x.*, y.id AS k', 'x.id'])} FROM ${t()} x${pick([', ', ' JOIN ', ' NATURAL JOIN '])}${t()} y ORDER BY ${pick([c(), `(${c()})`, `lower(${c()})`, '2', `${c()} COLLATE NOCASE DESC`])}`,
    () => `SELECT x.${c()} FROM ${t()} x JOIN ${t()} y ON x.id = y.${c()} WHERE ${c()} = ?`, () => `SELECT ${c()} FROM ${t()} JOIN ${t()} USING (${c()})`,
    () => `SELECT ${c()} AS k FROM ${t()} UNION SELECT ${c()} FROM ${t()} ORDER BY ${pick(['k', ...C])}`, () => `WITH q AS (SELECT ${c()}, ${c()} AS b FROM ${t()}) SELECT ${pick(['b', ...C])} FROM q`,
    () => `UPDATE ${t()} SET ${c()} = ? WHERE ${c()} = ? RETURNING ${c()}`, () => `DELETE FROM ${t()} WHERE ${c()} IN (SELECT ${c()} FROM ${t()})`, () => `INSERT INTO ${t()} (id, ${c()}) VALUES (?, ?) ON CONFLICT (${c()}) DO UPDATE SET ${c()} = excluded.${c()}`,
    () => `SELECT z.${c()}, (SELECT ${c()} FROM ${t()} LIMIT 1) FROM (SELECT * FROM ${t()}) z`, () => `SELECT ${c()}, count(*) AS n FROM ${t()} GROUP BY ${c()} HAVING n > 1`,
  ])();
  const cases: ReferenceCase[] = [];
  for (let n = 0; n < 150; n += 1) {
    const files: Record<string, string> = { '00_base.sql': base };
    const db = openReference();
    db.exec(base);
    for (let k = 1; k <= 24; k += 1) {
      const [name, sql] = [`${String(k).padStart(2, '0')}_step.sql`, step()];
      // A step that SQLite refuses is the end of a case of its own, and the others go on without it.
      let runs = true;
      try { db.exec(`SAVEPOINT s; ${sql} RELEASE s;`); } catch { runs = false; db.exec('ROLLBACK TO s; RELEASE s;'); }
      if (runs) files[name] = sql; else cases.push({ id: `made-${n}-${k}`, area: 'made', files: { ...files, [name]: sql }, statements: [] });
    }
    db.close();
    cases.push({ id: `made-${n}`, area: 'made', files, statements: Array.from({ length: 40 }, query) });
  }
  const result = runCases(cases);
  assert.deepEqual(not(result.files, 'agree', 'explicit').slice(0, 5), []);
  assert.deepEqual(not(result.facts, 'agree', 'explicit').slice(0, 5), []);
  assert.deepEqual(not(result.statements, 'agree', 'explicit').slice(0, 5), []);
  const [files, statements] = [countOutcomes(result.files), countOutcomes(result.statements)];
  assert.ok(files.kinds['file applies']!.agree! > 800 && files.kinds['file refused']!.agree! > 800, JSON.stringify(files));
  assert.ok(statements.kinds.fits!.agree! > 500 && statements.explicit < 100 && statements.agree > 3000, JSON.stringify(statements));
});

test('a column that only an empty table takes: SQLite accepts it without a row and refuses it with one', () => {
  for (const column of ['x TEXT NOT NULL', 'x TEXT DEFAULT CURRENT_TIMESTAMP', "x TEXT DEFAULT (lower('A'))", 'x INTEGER AS (id * 2) STORED', 'x INTEGER DEFAULT 1 REFERENCES other(id)']) {
    const answers = [false, true].map((filled) => {
      const db = openReference();
      db.exec(`CREATE TABLE other (id INTEGER PRIMARY KEY); CREATE TABLE t (id INTEGER);${filled ? ' INSERT INTO t VALUES (1);' : ''}`);
      try { db.exec(`ALTER TABLE t ADD COLUMN ${column}`); return true; } catch { return false; } finally { db.close(); }
    });
    assert.deepEqual(answers, [true, false], column);
    const schema = schemaOf('CREATE TABLE other (id INTEGER PRIMARY KEY); CREATE TABLE t (id INTEGER);', `ALTER TABLE t ADD COLUMN ${column};`);
    assert.deepEqual([schema.gaps.map((gap) => gap.code), schema.tables.get('t')!.columns.has('x')], [['may-not-apply'], true], column);
  }
});

test('what is not read is said with a fixed reason, and is never a fit without a word', () => {
  const schema = schemaOf("CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT);\nCREATE VIRTUAL TABLE doc USING fts5(body);");
  const read = (sql: string) => { const { unread, problems } = checkStatement(sql, schema); return [unread, problems.map((one) => `${one.certainty} ${one.kind}`)]; };
  assert.deepEqual(read('SELECT id FROM item'), [[], []]);
  assert.deepEqual(read('FROM item i WHERE i.lost = 1'), [['it is not a whole statement'], []]);
  assert.deepEqual(read('SELECT i.id, i.title'), [['it is not a whole statement'], []]);
  assert.deepEqual(read('ALTER TABLE item ADD COLUMN x TEXT'), [['it changes the schema'], []]);
  assert.deepEqual(read('PRAGMA foreign_keys = ON'), [['it is PRAGMA'], []]);
  assert.deepEqual(read('SELECT lost FROM doc'), [['the columns of a table it reads are not known'], []]);
  assert.deepEqual(read('SELECT id FROM other.item'), [['it names another database', 'the columns of a table it reads are not known'], []]);
  assert.deepEqual(read('SELECT made_up(id) FROM item'), [['it calls made_up, which SQLite does not have by itself'], []]);
  // Text in double quotes is a value or a fault, by an option of the database.
  assert.deepEqual([read('SELECT "lost" FROM item'), read('SELECT [lost] FROM item')], [[[], ['probable column-missing']], [[], ['definite column-missing']]]);
});

test('a trigger that only a key fires is probable, because the key has to be enforced for it', () => {
  const schema = schemaOf('CREATE TABLE p (id INTEGER PRIMARY KEY);\nCREATE TABLE k (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p(id) ON DELETE CASCADE);\nCREATE TRIGGER t AFTER DELETE ON k BEGIN DELETE FROM gone; END;');
  const told = (sql: string): string[] => checkStatement(sql, schema).problems.map((one) => `${one.certainty} ${one.kind} ${one.table} ${one.via}`);
  assert.deepEqual([told('DELETE FROM k'), told('DELETE FROM p'), told('UPDATE k SET id = 1')], [['definite table-missing gone trigger t'], ['probable table-missing gone trigger t'], []]);
});

// An optional extension: the SQLite in Node 24 is built with it, the one in Node 22 is not.
const PERCENTILE = ['median', 'percentile', 'percentile_cont', 'percentile_disc'];

test('every function that SQLite lists is known here, but for those of its own extensions', () => {
  const db = openReference();
  const schema = schemaOf('CREATE TABLE item (id INTEGER PRIMARY KEY);');
  const names = (db.prepare('SELECT DISTINCT name FROM pragma_function_list').all() as { name: string }[]).map((row) => row.name).filter((name) => /^\w+$/.test(name) && !/^(?:fts|geopoly|rtree|sqlite_|matchinfo|offsets|optimize|load_extension|subtype)/.test(name) && !PERCENTILE.includes(name));
  db.close();
  assert.deepEqual(names.filter((name) => checkStatement(`SELECT ${name}(id) FROM item`, schema).unread.length > 0), []);
  for (const name of PERCENTILE) assert.deepEqual(checkStatement(`SELECT ${name}(id) FROM item`, schema).unread, [`it calls ${name}, which SQLite does not have by itself`], name);
});

test('the text of a literal is read as the program has it, and every place stays', () => {
  const written = String.raw`UPDATE item SET a = CASE WHEN ? LIKE \'%x%\' THEN \'error\' ELSE b END\nWHERE \"id\" = 1`;
  const text = unescape(written);
  assert.equal(text.length, written.length);
  assert.equal(text.indexOf('WHERE'), written.indexOf('WHERE'));
  const schema = schemaOf('CREATE TABLE item (id INTEGER PRIMARY KEY, a TEXT, b TEXT);');
  const { problems, uses, unread } = checkStatement(text, schema);
  assert.deepEqual([problems, unread, uses.map((use) => use.column)], [[], [], ['a', 'b', 'id']]);
});

test('cases that are not well formed are refused', () => {
  const one = { id: 'a', area: 'x', files: { '001_a.sql': 'SELECT 1;' }, statements: [] };
  assert.equal(readCases(JSON.stringify([one])).length, 1);
  for (const bad of ['{', '{}', JSON.stringify([one, one]), JSON.stringify([{ ...one, files: { '../a.sql': '' } }]), JSON.stringify([{ ...one, statements: [1] }]), JSON.stringify([{ ...one, id: '' }]), '[null]']) assert.throws(() => readCases(bad), { code: 'INVALID_INPUT' }, bad);
});

test('the comparison sees a reader that is wrong: too sure, silent, or open', () => {
  const db = openReference();
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT);');
  const verdict = (sql: string, files: string[]): string => compareStatement(sql, schemaOf(...files), db).verdict;
  const [less, more] = [['CREATE TABLE item (id INTEGER PRIMARY KEY);'], ['CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT, note TEXT);']];
  assert.deepEqual([verdict('SELECT title FROM item', less), verdict('SELECT note FROM item', more), verdict('SELECT note FROM item', less), verdict('SELECT id FROM item', more), verdict('SELECT made_up(id) FROM item', more)], ['wrongly-definite', 'missed', 'agree', 'agree', 'explicit']);
  // The database has a table that the files do not make, and lacks one column of theirs.
  const { files, facts } = compareSchema(rule, [{ path: 'm/1_x.sql', text: 'CREATE TABLE IF NOT EXISTS item (id INTEGER PRIMARY KEY, note TEXT);' }], db);
  db.close();
  assert.deepEqual(not(files, 'agree'), []);
  assert.ok(facts.some((one) => one.verdict === 'missed' && one.detail.startsWith('column item.title')) && facts.some((one) => one.verdict === 'wrongly-definite' && one.detail.startsWith('column item.note')));
});

test('an option of the database that decides is in the score: neither a sure answer nor silence is then right', () => {
  const [full, bare] = [openReference(), openReference()];
  full.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT);');
  bare.exec('CREATE TABLE item (id INTEGER PRIMARY KEY);');
  const verdict = (columns: string, db: typeof full, strict: typeof full): string => compareStatement('SELECT "id", item.title FROM item', schemaOf(`CREATE TABLE item (${columns});`), db, strict).verdict;
  const [with_, without] = ['id INTEGER PRIMARY KEY, title TEXT', 'id INTEGER PRIMARY KEY'];
  assert.deepEqual([verdict(without, bare, bare), verdict(without, bare, full), verdict(without, full, bare)], ['agree', 'wrongly-definite', 'wrongly-definite']);
  assert.deepEqual([verdict(with_, full, full), verdict(with_, full, bare), verdict(with_, bare, full)], ['agree', 'missed', 'missed']);
  full.close(); bare.close();
});

test('what is broken off, or rests on rows, is never a sure fault', () => {
  const told = (schema: ReturnType<typeof schemaOf>, sql: string): string[] => checkStatement(sql, schema).problems.map((one) => `${one.certainty} ${one.kind} ${one.column}`);
  const schema = schemaOf('CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT);');
  assert.deepEqual([told(schema, 'SELECT lost FROM item'), told(schema, 'SELECT lost FROM item WHERE')], [['definite column-missing lost'], ['probable column-missing lost']]);
  // A step that needs an empty table leaves the table certain for what comes after it.
  const filled = schemaOf('CREATE TABLE item (id INTEGER PRIMARY KEY);', 'ALTER TABLE item ADD COLUMN must TEXT NOT NULL;');
  assert.deepEqual([[...filled.uncertain], told(filled, 'SELECT lost FROM item')], [[], ['definite column-missing lost']]);
  // A key that refuses the delete fires nothing in the other table.
  const key = (action: string) => schemaOf(`CREATE TABLE p (id INTEGER PRIMARY KEY);\nCREATE TABLE k (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p(id)${action});\nCREATE TRIGGER t AFTER ${action.includes('CASCADE') ? 'DELETE' : 'UPDATE'} ON k BEGIN DELETE FROM gone; END;`);
  assert.deepEqual(['', ' ON DELETE RESTRICT', ' ON DELETE NO ACTION', ' ON DELETE CASCADE', ' ON DELETE SET NULL'].map((action) => told(key(action), 'DELETE FROM p').length), [0, 0, 0, 1, 1]);
});

test('a trigger of a trigger: a lost table is sure, a row it may add is not, and what is not read is said', () => {
  const schema = schemaOf("CREATE TABLE a (id INTEGER PRIMARY KEY);\nCREATE TABLE b (id INTEGER PRIMARY KEY);\nCREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);\nCREATE TRIGGER t1 AFTER INSERT ON a BEGIN DELETE FROM b; END;\nCREATE TRIGGER t2 AFTER DELETE ON b BEGIN INSERT INTO log (id) VALUES (1); END;\nCREATE TRIGGER t3 AFTER UPDATE ON b BEGIN DELETE FROM gone; END;\nCREATE TRIGGER t4 AFTER UPDATE ON a BEGIN UPDATE b SET id = 1; SELECT made_up(1); END;");
  const told = (sql: string) => { const { problems, unread } = checkStatement(sql, schema); return [problems.map((one) => `${one.certainty} ${one.kind} ${one.table} ${one.via}`), unread]; };
  assert.deepEqual(told('INSERT INTO a (id) VALUES (1)'), [['probable insert-omits-required log trigger t2'], []]);
  const quoted = schemaOf('CREATE TABLE a (id INTEGER PRIMARY KEY, x TEXT);\nCREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET x = "lost"; END;');
  assert.deepEqual(checkStatement('INSERT INTO a (id) VALUES (1)', quoted).problems.map((one) => `${one.certainty} ${one.kind}`), ['probable column-missing'], 'an option decides, in a trigger too');
  assert.deepEqual(told('UPDATE a SET id = 2'), [['definite table-missing gone trigger t3'], ['it calls made_up, which SQLite does not have by itself']]);
});

test('a data statement in a migration that is not read, or that its rows decide, is a gap', () => {
  const codes = (sql: string): string[] => schemaOf('CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT NOT NULL);', sql).gaps.map((gap) => gap.code);
  assert.deepEqual(codes('UPDATE item SET title = lower(title);'), []);
  for (const sql of ['UPDATE item SET title = made_up(title);', 'SELECT i.id, i.title;', 'UPDATE item SET title = ;', 'BEGIN; ROLLBACK;', 'CREATE TABLE k (id INTEGER, CHECK (made_up(id)));']) assert.deepEqual(codes(sql), ['unsupported-sql'], sql);
  for (const sql of ['UPDATE item SET title = "lost";', 'INSERT INTO item (id) SELECT 1;']) assert.deepEqual(codes(sql), ['may-not-apply'], sql);
  for (const sql of ['UPDATE item SET lost = 1;', 'EXPLAIN SELECT lost FROM item;', 'INSERT INTO item (id) VALUES (1);', 'CREATE TABLE k (id INTEGER, CHECK (lost > 1));']) assert.deepEqual(codes(sql), ['does-not-apply'], sql);
  assert.deepEqual(codes('INSERT OR IGNORE INTO item (id) VALUES (1);'), [], 'SQLite leaves the row out and goes on');
});

test('a view that was written anew is a change, and one into which a rename was written is none', () => {
  const kinds = (from: string[], to: string[]): string[] => diffSchemas(schemaOf(...from), schemaOf(...to)).map((one) => `${one.kind} ${one.name}`);
  const [base, view] = ['CREATE TABLE item (id INTEGER PRIMARY KEY, note TEXT);', 'CREATE VIEW v AS SELECT note AS n FROM item;'];
  const rename = 'ALTER TABLE item RENAME COLUMN note TO memo;';
  assert.deepEqual(kinds([base, view], [base, view, rename]), ['column-renamed note']);
  assert.deepEqual(kinds([base, view], [base, view.replace('note AS n', 'id AS n')]), ['view-changed v'], 'edited in its place');
  assert.deepEqual(kinds([base, view], [base, `DROP VIEW IF EXISTS v; ${view.replace('note AS n', 'max(note) AS n')}`, rename]).sort(), ['column-renamed note', 'view-changed v'], 'another statement at another place');
});

test('names that a join gives: known where they are known, and open where a table is not read', () => {
  const schema = schemaOf("CREATE TABLE item (id INTEGER PRIMARY KEY, note TEXT);\nCREATE TABLE team (id INTEGER PRIMARY KEY, note TEXT);\nCREATE VIRTUAL TABLE doc USING fts5(body);");
  const read = (sql: string) => { const { unread, problems } = checkStatement(sql, schema); return [unread, problems.map((one) => `${one.certainty} ${one.kind}`)]; };
  const open = 'the columns of a table it reads are not known';
  assert.deepEqual(read('SELECT * FROM doc, item, team ORDER BY note'), [[open], []], 'the star can give the name first');
  assert.deepEqual(read('SELECT id FROM doc NATURAL JOIN item NATURAL JOIN team'), [[open], []]);
  assert.deepEqual([read('SELECT x.id FROM (item i) x'), read('SELECT i.id FROM (item i) x')], [[[], []], [[], ['definite column-missing']]]);
  assert.deepEqual(read('SELECT * FROM (item i JOIN team t) x')[0], ['it gives a name to a join in brackets']);
  assert.deepEqual([read('SELECT lower(note) FROM item UNION SELECT note FROM team ORDER BY lower(note) DESC'), read('SELECT note FROM item UNION SELECT note FROM team ORDER BY lower(note)')], [[[], []], [['it orders joined queries by an expression'], []]]);
});

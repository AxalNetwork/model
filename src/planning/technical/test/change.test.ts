import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { digestOf, openDatabase } from '#shared';
import { explainFailure, type CausalAnswer, type FailedRun, type Observation } from '../../../diagnosis/index.ts';
import { replaySchema } from '../../../graph/index.ts';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { changeBrief, dropSample, dropSql, renderChangeBrief, type ChangeBrief } from '../index.ts';
import { CASES, clock, filled, MIGRATION, readChange, RULE, SERVICE, TREE } from './changes.ts';

const bench = new Workbench();
after(() => bench.remove());
const code = (name: string) => (error: unknown): boolean => (error as { code?: string }).code === name;
const FIRST = 'cloudflare-worker/sql/migrations/001_notes.sql';
const verdicts = (brief: ChangeBrief): Record<string, string> => Object.fromEntries(brief.compatibility.map((one) => [`${one.worker}/${one.schema}`, one.verdict]));

test('the order of release follows from how old and new fit together', async () => {
  const seen: Record<string, unknown[]> = {};
  for (const name of CASES) { const { brief } = await readChange(bench, name); seen[name] = [brief.rollout.order, brief.rollout.evidence, brief.rollout.steps.map((step) => step.id).join(' ')]; }
  assert.deepEqual(seen, {
    'drop-with-reader': ['blocked', 'shown', 'repair'], 'missing-client': ['blocked', 'shown', 'repair'], 'late-guard': ['blocked', 'shown', 'repair'], 'ui-only-guard': ['blocked', 'shown', 'repair'],
    // Nothing breaks either way, so what takes something away comes last.
    'drop-unused': ['worker-first', 'possible', 'worker migration'],
    additive: ['migration-first', 'possible', 'migration worker'], 'additive-used': ['migration-first', 'possible', 'migration worker'], 'new-table': ['migration-first', 'possible', 'migration worker'],
    'computed-column': ['migration-first', 'unknown', 'settle migration worker'], 'computed-table': ['migration-first', 'unknown', 'settle migration worker'], 'used-before': ['migration-first', 'possible', 'migration worker'],
    // Its own ADD COLUMN is refused where the migration has run, and whether the Worker takes that is not known.
    'made-by-worker': ['migration-first', 'unknown', 'settle migration worker'], 'copied-table': ['migration-first', 'possible', 'migration worker'],
    'required-column': ['in-steps', 'unknown', 'rehearse expand switch contract'], 'common-column': ['worker-first', 'unknown', 'settle worker migration'], 'does-not-apply': ['blocked', 'shown', 'repair'],
    'drop-after-reader': ['worker-first', 'unknown', 'settle worker migration'],
    rename: ['in-steps', 'unknown', 'rehearse expand switch contract'], unsupported: ['not-known', 'unknown', 'read'],
    'dropped-view': ['worker-first', 'possible', 'worker migration'], 'wrong-by-itself': ['migration-first', 'possible', 'migration worker'],
  });
});

test('SQLite agrees: `breaks` stands exactly where a statement of that Worker is refused, except in the cells named here', async () => {
  const files = (tree: Tree, folder: string): string[] => Object.keys(tree).filter((path) => path.startsWith(folder)).sort().map((path) => tree[path]!);
  const schema = (tree: Tree) => { const db = openDatabase(':memory:', { clock }); for (const file of files(tree, 'cloudflare-worker/sql/migrations/')) for (const sql of file.split(';\n').filter((text) => text.trim())) db.run(sql); return db; };
  // DDL of the Worker is left out: whether it runs before the other statements is what nobody knows.
  const statements = (tree: Tree, fill: Record<string, string>): string[] => files(tree, 'cloudflare-worker/src/').flatMap((text) => [...text.matchAll(/prepare\((["'`])(.*?)\1\)/g)].map((match) => match[2]!.replace(/\$\{(\w+)\}/g, (_, name: string) => fill[name]!))).filter((sql) => !/^(?:CREATE|ALTER)/.test(sql));
  /** Refused by SQLite, and the brief says that it is not certain. */
  const unsure: string[] = [];
  let checked = 0;
  for (const name of CASES) {
    const { before, tree, brief } = await readChange(bench, name);
    for (const [worker, code_] of [['old', before], ['new', tree]] as const) for (const [side, files_] of [['old', before], ['new', tree]] as const) {
      const cell = brief.compatibility.find((one) => one.worker === worker && one.schema === side)!;
      const at = `${name}: ${worker}/${side}`;
      if (name === 'does-not-apply' && side === 'new') { assert.throws(() => schema(files_), /no such column/); assert.equal(cell.verdict, worker === 'new' ? 'breaks' : 'not-known'); continue; }
      const db = schema(files_);
      const all = statements(code_, filled(name));
      const refused = all.filter((sql) => { try { db.all(sql, Array.from(sql.matchAll(/\?/g), () => 1)); return false; } catch (error) { assert.match(String(error), /no such|no column|NOT NULL/, at); return true; } });
      checked += all.length;
      if (cell.verdict === 'breaks') assert.ok(refused.length > 0, at);
      else if (refused.length) { assert.notEqual(cell.verdict, 'fits', `${at}: ${refused.join()}`); assert.notEqual(cell.evidence, 'shown'); unsure.push(`${at} ${cell.verdict} ${cell.evidence}`); }
      if (cell.verdict === 'not-known') assert.ok(['unsupported', 'does-not-apply'].includes(name), at);
    }
  }
  assert.deepEqual(unsure, ['computed-column: new/old at-risk unknown', 'computed-table: new/old at-risk unknown', 'made-by-worker: new/old at-risk possible', 'wrong-by-itself: new/old at-risk possible', 'wrong-by-itself: new/new at-risk possible']);
  assert.ok(checked > 400);
});

const cell = (brief: ChangeBrief, worker: 'old' | 'new', schema: 'old' | 'new'): string => { const one = brief.compatibility.find((item) => item.worker === worker && item.schema === schema)!; return `${one.verdict} ${one.evidence}`; };

test('a table that only the new schema has is needed by each Worker that names it, and the same code gets the same answer', async () => {
  const { brief } = await readChange(bench, 'new-table');
  assert.deepEqual([cell(brief, 'old', 'old'), cell(brief, 'new', 'old')], ['fits possible', 'breaks shown']);
  assert.ok(brief.risks.some((risk) => risk.evidence === 'shown' && /new Worker names a table or view that the old schema lacks/.test(risk.text)));
  const before = (await readChange(bench, 'used-before')).brief;
  assert.deepEqual([cell(before, 'old', 'old'), cell(before, 'new', 'old')], ['breaks shown', 'breaks shown']);
  assert.match(before.rollback.beforeMigration.text, /the old Worker does not fit that schema either/);
});

test('`fits` only says that nothing was found, and what could not be looked up is never `fits`', async () => {
  for (const name of CASES) { const { brief, impact } = await readChange(bench, name); if (impact.changes.length) assert.ok(brief.compatibility.every((one) => one.verdict !== 'fits' || one.evidence === 'possible'), name); }
  const same = (await readChange(bench, { [SERVICE]: `${TREE[SERVICE]!}\n// nothing\n` })).brief;
  assert.deepEqual([same.rollout, same.compatibility.map((one) => `${one.verdict} ${one.evidence}`)], [{ order: 'none-needed', evidence: 'shown', steps: [] }, Array.from({ length: 4 }, () => 'fits shown')]);

  for (const name of ['computed-column', 'computed-table']) { const { brief } = await readChange(bench, name); assert.equal(cell(brief, 'new', 'old'), 'at-risk unknown', name); assert.ok(brief.risks.some((risk) => risk.evidence === 'unknown' && /does not say whether it needs what the migration adds/.test(risk.text)), name); assert.ok(brief.unknowns.some((text) => /^2 findings could not be judged/.test(text))); }
  // A copy of a table with its plain columns is read. A column that it lacks is never `fits`, and SQLite refuses it.
  const copy = await readChange(bench, 'copied-table');
  assert.deepEqual([copy.impact.gaps, copy.brief.compatibility.map((one) => `${one.worker}/${one.schema} ${one.verdict}`)], [[], ['old/old fits', 'old/new fits', 'new/old breaks', 'new/new fits']]);
  const lacks = (await readChange(bench, { [MIGRATION]: copy.tree[MIGRATION]!, [SERVICE]: copy.tree[SERVICE]!.replace('SELECT legacy_code FROM note_copy', 'SELECT color FROM note_copy') })).brief;
  assert.deepEqual([cell(lacks, 'new', 'new'), lacks.rollout.steps[0]!.id], ['at-risk unknown', 'settle']);
  assert.deepEqual(lacks.compatibility.filter((one) => /not shown to fit it/.test(one.because.join())).map((one) => `${one.worker}/${one.schema}`), ['new/new']);
  assert.ok(lacks.risks.some((risk) => risk.evidence === 'unknown' && /not shown that the columns fit/.test(risk.text)));
  // The old Worker can name the new table wrongly too, and the text can be joined from parts.
  const events = await readChange(bench, 'used-before');
  const wrong = (await readChange(bench, { [MIGRATION]: events.tree[MIGRATION]!.replace('note_id', 'other_id') }, {}, { ...TREE, [SERVICE]: events.before[SERVICE]! })).brief;
  assert.deepEqual([cell(wrong, 'old', 'new'), cell(wrong, 'new', 'new')], ['at-risk unknown', 'at-risk unknown']);
  const onCopy = async (sql: string, copied = copy.tree[MIGRATION]!): Promise<string> => cell((await readChange(bench, { [MIGRATION]: copied, [SERVICE]: copy.tree[SERVICE]!.replace("'SELECT legacy_code FROM note_copy'", sql) })).brief, 'new', 'new');
  assert.deepEqual([await onCopy("'SELECT legacy_code FROM note_copy' + ' WHERE color = 1'"), await onCopy("'SELECT not_there(legacy_code) FROM note_copy'"), await onCopy('`SELECT legacy_code FROM note_copy WHERE ${1}`')], Array.from({ length: 3 }, () => 'at-risk unknown'));
  // A key to a table of an earlier migration is no fault.
  assert.equal(await onCopy("'INSERT INTO note_copy (note_id) VALUES (1)'", 'CREATE TABLE note_copy (id INTEGER PRIMARY KEY, note_id INTEGER REFERENCES notes(id));\n'), 'fits possible');
  // SQL that was not read can make what the new Worker needs.
  const unread = (await readChange(bench, 'unsupported')).brief;
  assert.deepEqual([cell(unread, 'new', 'old'), cell(unread, 'old', 'old')], ['not-known unknown', 'fits possible']);
  // A row of the old schema gives the new Worker no such value.
  const ROUTES = 'cloudflare-worker/src/routes/notes.ts';
  const reads = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\n', [ROUTES]: TREE[ROUTES]!.replace('if (note?.owner_user_id !== user.id)', "if (note?.color !== 'red')") }, {}, { ...TREE, [SERVICE]: TREE[SERVICE]!.replace('SELECT id, owner_user_id FROM notes', 'SELECT * FROM notes') })).brief;
  assert.equal(cell(reads, 'new', 'old'), 'at-risk possible');
  assert.ok(reads.risks.some((risk) => risk.evidence === 'possible' && /^1 read of a value that a row of the old schema does not have/.test(risk.text)));
  // The far read misses the column in both Workers, and the report only says that it did not look there.
  const far = (await readChange(bench, 'common-column')).brief;
  assert.deepEqual([cell(far, 'old', 'new'), cell(far, 'new', 'new'), cell(far, 'old', 'old'), far.rollback.afterMigration.evidence], ['at-risk unknown', 'at-risk unknown', 'fits possible', 'unknown']);
  // `--counts` prints the reasons, so they name nothing.
  assert.doesNotMatch(far.compatibility.flatMap((one) => one.because).join(), /legacy_code/);
  assert.ok(far.unknowns.some((text) => /legacy_code is a column of more than 3 tables/.test(text)));
  // The gap about routes does not say anything about a schema.
  const wide = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN label;\n', [SERVICE]: TREE[SERVICE]!.replace('UPDATE notes SET label = ? WHERE id = ?', 'UPDATE notes SET closed_at = ? WHERE id = ?'), 'cloudflare-worker/src/routes/notes.ts': TREE['cloudflare-worker/src/routes/notes.ts']!.replace('export default notes', `${Array.from({ length: 45 }, (_, i) => `notes.post('/:note/l${i}', async (c) => { await labelNote(c.env, 1, ''); return c.json({ ok: true }); });\n`).join('')}export default notes`) }, {}, { ...TREE, 'cloudflare-worker/src/routes/notes.ts': TREE['cloudflare-worker/src/routes/notes.ts']!.replace('export default notes', `${Array.from({ length: 45 }, (_, i) => `notes.post('/:note/l${i}', async (c) => { await labelNote(c.env, 1, ''); return c.json({ ok: true }); });\n`).join('')}export default notes`) });
  assert.ok(wide.impact.gaps.some((gap) => /routes of \d+ findings were not followed/.test(gap.detail)));
  assert.deepEqual(wide.chains.readNear, []);
});

test('a table or column that the Worker makes itself is a possible break, and only in that Worker', async () => {
  const { brief, chains } = await readChange(bench, 'made-by-worker');
  assert.deepEqual([cell(brief, 'new', 'old'), chains.makes.map((one) => [one.worker, one.schema, one.table])], ['at-risk possible', [['candidate', 'base', 'note_events'], ['candidate', 'base', 'notes']]]);
  assert.match(brief.compatibility.find((one) => one.worker === 'new' && one.schema === 'old')!.because.join(), /^2 places that fail unless the Worker first makes what is missing/);
  assert.match(brief.compatibility.find((one) => one.worker === 'new' && one.schema === 'old')!.because.join(), /2 statements by which the Worker itself makes what that schema lacks/);
  // On the new schema the column is there, and SQLite refuses to add it again.
  assert.equal(cell(brief, 'new', 'new'), 'at-risk unknown');
  assert.deepEqual(brief.risks.filter((risk) => risk.basis === 'schema').map((risk) => [risk.evidence, / on the new schema: the text does not say/.test(risk.text)]), [['possible', false], ['possible', false], ['unknown', true]]);
  // The DDL alone is never `fits`, and next to another statement or a part that is put in it stays unknown.
  const ddl = async (code_: string): Promise<string> => cell((await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\n', [SERVICE]: `${TREE[SERVICE]!}export async function make(env: Env, kind: string): Promise<void> { await env.DB.prepare(${code_}).run(); }\n` })).brief, 'new', 'old');
  assert.deepEqual([await ddl("'ALTER TABLE notes ADD COLUMN color TEXT'"), await ddl("'ALTER TABLE notes ADD COLUMN color TEXT; ALTER TABLE notes ADD COLUMN tint TEXT'"), await ddl('`ALTER TABLE notes ADD COLUMN color ${kind}`'), await ddl("'ALTER TABLE notes ADD COLUMN tint TEXT'")], ['at-risk possible', 'at-risk unknown', 'at-risk unknown', 'at-risk unknown']);
  // One of the two is made, and the other still breaks.
  const half = (await readChange(bench, { [MIGRATION]: 'CREATE TABLE note_events (id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL);\nALTER TABLE notes ADD COLUMN color TEXT;\n', [SERVICE]: (await readChange(bench, 'made-by-worker')).tree[SERVICE]!.replace('ADD COLUMN color', 'ADD COLUMN tint') })).brief;
  assert.equal(cell(half, 'new', 'old'), 'breaks shown');
  // One statement needs both columns, and only one of them is made.
  const both = { [MIGRATION]: 'ALTER TABLE boards ADD COLUMN kind TEXT;\nALTER TABLE boards ADD COLUMN size TEXT;\n', [SERVICE]: `${TREE[SERVICE]!}export async function add(env: Env): Promise<void> {\n  await env.DB.prepare('ALTER TABLE boards ADD COLUMN kind TEXT').run();\n  await env.DB.prepare("INSERT INTO boards VALUES (1, 'a', NULL, 'b', 'c')").run();\n}\n` };
  assert.equal(cell((await readChange(bench, both)).brief, 'new', 'old'), 'breaks shown');
  // It makes the new name on the old schema. On the new schema it still writes the old one.
  const renamed = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes RENAME COLUMN closed_at TO finished_at;\n', [SERVICE]: `${TREE[SERVICE]!}export async function finish(env: Env): Promise<void> {\n  await env.DB.prepare('ALTER TABLE notes ADD COLUMN finished_at TEXT').run();\n  await env.DB.prepare('UPDATE notes SET finished_at = 1').run();\n}\n` })).brief;
  assert.deepEqual([cell(renamed, 'new', 'old'), cell(renamed, 'new', 'new')], ['at-risk possible', 'breaks shown']);
  // The old Worker named the table and did not make it.
  const { tree } = await readChange(bench, 'used-before');
  const now = (await readChange(bench, { [MIGRATION]: tree[MIGRATION]!, [SERVICE]: (await readChange(bench, 'made-by-worker')).tree[SERVICE]!.replace(/.*color.*\n/g, '') }, {}, { ...TREE, [SERVICE]: tree[SERVICE]! })).brief;
  assert.deepEqual([cell(now, 'old', 'old'), cell(now, 'new', 'old')], ['breaks shown', 'at-risk possible']);
  // The old Worker makes the dropped table again, so its statements may still run.
  const make = "export async function log(env: Env): Promise<void> {\n  await env.DB.prepare('CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY)').run();\n  await env.DB.prepare('INSERT INTO logs (id) VALUES (1)').run();\n}\n";
  const again = (await readChange(bench, { [MIGRATION]: 'DROP TABLE logs;\n', [SERVICE]: TREE[SERVICE]! }, {}, { ...TREE, [FIRST]: `${TREE[FIRST]!}CREATE TABLE logs (id INTEGER PRIMARY KEY);\n`, [SERVICE]: TREE[SERVICE]! + make })).brief;
  assert.equal(cell(again, 'old', 'new'), 'at-risk possible');
});

test('a doubt beside a probable finding makes the whole cell unknown', async () => {
  const before = { ...TREE, [SERVICE]: `${TREE[SERVICE]!.replace('SELECT id, owner_user_id FROM notes', 'SELECT * FROM notes')}export const codeOf = async (env: Env, id: string): Promise<string | undefined> => (await noteById(env, id) as { legacy_code?: string } | null)?.legacy_code;\nexport async function wipe(env: Env, table: string): Promise<void> { await env.DB.prepare(\`DELETE FROM \${table} WHERE id < 0\`).run(); }\n` };
  const { impact, brief } = await readChange(bench, 'drop-unused', {}, before);
  assert.ok(impact.counts.probable > 0 && impact.counts.unknown > 0 && impact.counts.definite === 0);
  assert.deepEqual([cell(brief, 'old', 'new'), brief.rollout.steps[0]!.id], ['at-risk unknown', 'settle']);
});

test('a default that goes away is taken away, so the new Worker goes first', async () => {
  const { impact, brief } = await readChange(bench, { [MIGRATION]: 'CREATE TABLE boards_new (id INTEGER PRIMARY KEY, title TEXT NOT NULL, archived_at TEXT);\nINSERT INTO boards_new (id, title, archived_at) SELECT id, title, archived_at FROM boards;\nDROP TABLE boards;\nALTER TABLE boards_new RENAME TO boards;\n' }, {}, { ...TREE, [FIRST]: TREE[FIRST]!.replace('archived_at TEXT', "archived_at TEXT DEFAULT 'never'") });
  assert.deepEqual([impact.changes.map((change) => change.kind), brief.rollout.order], [['default-removed'], 'worker-first']);
});

test('what a list leaves out is counted', async () => {
  const ROUTES = 'cloudflare-worker/src/routes/notes.ts';
  const { brief, chains } = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n', [ROUTES]: TREE[ROUTES]!.replace('export default notes', `${Array.from({ length: 35 }, (_, i) => `notes.post('/:note/x${i}', async (c) => { await closeNote(c.env, 1); return c.json({ ok: true }); });\n`).join('')}export default notes`) }, { limits: { fanOut: 30 } });
  const open = chains.requests.filter((request) => request.stages.find((stage) => stage.stage === 'test')!.state !== 'shown').length;
  assert.deepEqual([brief.tests.write.length, brief.tests.writeNotListed, chains.leftOut], [20, open - 20, 6]);
  const { parts, counts, notListed } = brief.dependencies;
  assert.ok(notListed > 0);
  assert.equal(parts.length + notListed, Object.values(counts).reduce((sum, count) => sum + count, 0));
  assert.ok(brief.unknowns.includes('6 walks left out by a limit (fanOut).'));
  assert.ok(brief.unknowns[0]!.startsWith('What production holds is not known'));
  assert.match(renderChangeBrief(brief), new RegExp(`- ${open - 20} more, not listed here`));
  // Each statement that could not be read is a risk of its own.
  const unread = (await readChange(bench, { [MIGRATION]: `ALTER TABLE notes DROP COLUMN closed_at;\n${Array.from({ length: 60 }, (_, i) => `CREATE TABLE copy_${i} AS SELECT count(*) AS n FROM notes;\n`).join('')}` })).brief;
  assert.equal(unread.risks.length, 40);
  assert.ok(unread.risksNotListed >= 20 && unread.risks.some((risk) => risk.evidence === 'shown') && unread.risks.some((risk) => risk.basis === 'gap'));
  assert.match(renderChangeBrief(unread), new RegExp(`- ${unread.risksNotListed} more, not listed here`));
  const cut = (await readChange(bench, 'drop-with-reader', { limits: { symbols: 1 } })).brief;
  assert.ok(cut.unknowns.some((text) => /^The uses of 1 statement were not followed to the end/.test(text)));
  assert.match(renderChangeBrief(cut), /and at least 1 are not/);
  assert.ok(cut.risks.some((risk) => risk.basis === 'reach' && risk.evidence === 'unknown' && /^0 walks left out, and 1 statement whose uses/.test(risk.text)));
  // One test that names many requests gives three reasons and the number of the others, and so does the list of what stays open.
  const names = ['close', 'x0', 'x1', 'x2', 'x3'];
  const wide = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n', [ROUTES]: TREE[ROUTES]!.replace('export default notes', `${names.slice(1).map((name) => `notes.post('/:note/${name}', async (c) => { await closeNote(c.env, 1); return c.json({ ok: true }); });\n`).join('')}export default notes`), 'cloudflare-worker/test/all.fixture.ts': `import app from '../src/routes/notes.ts';\n${names.map((name) => `test('${name}', async () => { assert.equal((await app.request('/7/${name}', { method: 'POST' })).status, 200); });\n`).join('')}` })).brief;
  assert.deepEqual(wide.tests.first.find((one) => one.path.endsWith('all.fixture.ts'))!.why.slice(3), ['and 2 more reasons']);
  const reasons = Array.from({ length: 18 }, (_, i) => ({ stage: 'test' as const, code: 'test-open' as const, detail: `doubt ${i}`, walks: 1 }));
  assert.match(renderChangeBrief({ ...wide, chains: { ...wide.chains, reasons } }), /doubt 14 \(1\)\n- 3 more, not listed here/);
});

test('the rollback says that the Worker going back leaves the schema, what is lost, and when nobody knows', async () => {
  const of = async (name: string | Tree) => (await readChange(bench, name)).brief.rollback;
  const [drop, additive, rename, unsupported] = [await of('drop-after-reader'), await of('additive'), await of('rename'), await of('unsupported')];
  for (const one of [drop, additive, rename, unsupported]) { assert.equal(one.workerUndoesSchema, false); assert.match(one.afterMigration.text, /does not undo the migration/); }
  assert.deepEqual([drop, additive, rename, unsupported].map((one) => [one.afterMigration.verdict, one.afterMigration.evidence]), [['breaks', 'shown'], ['fits', 'possible'], ['breaks', 'shown'], ['not-known', 'unknown']]);
  assert.deepEqual([drop, additive, rename].map((one) => one.schema.map((item) => item.undo)), [['data-is-lost'], ['can-stay'], ['rename-back']]);
  assert.match(drop.schema[0]!.text, /Whether there is one is not known/);
  // The old Worker adds rows without the new column, so the change cannot stay under it as it is.
  const required = await of('required-column');
  assert.deepEqual([required.afterMigration.verdict, required.schema.map((item) => `${item.undo} ${item.evidence}`)], ['breaks', ['cannot-stay shown']]);
  const { tree, before } = await readChange(bench, 'required-column');
  const undo = async (old: string): Promise<string[]> => (await readChange(bench, { [MIGRATION]: tree[MIGRATION]!, [SERVICE]: before[SERVICE]! }, {}, { ...TREE, [SERVICE]: old })).brief.rollback.schema.map((item) => `${item.undo} ${item.evidence}`);
  assert.deepEqual(await undo(before[SERVICE]!.replace("'INSERT INTO boards (title) VALUES (?)'", '`INSERT INTO boards (title) VALUES (?) ${title}`')), ['not-known unknown'], 'the end of the text can save it');
  assert.deepEqual(await undo(TREE[SERVICE]!), ['can-stay possible'], 'only the new Worker fails on it');
  const refused = await of('does-not-apply');
  assert.deepEqual([refused.afterMigration.verdict, refused.afterMigration.evidence], ['not-known', 'unknown']);
  assert.match(refused.afterMigration.text, /The migration does not apply as it is written, so there is no new schema/);
  // Beside SQL that nobody could read, no change has a way back that is known.
  const both = await of({ [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\nCREATE TABLE note_counts AS SELECT count(*) AS n FROM notes;\n' });
  assert.deepEqual([...new Set(both.schema.map((item) => `${item.undo} ${item.evidence}`))], ['not-known unknown']);
});

test('a migration that its rows can stop is said for both Workers, and leaves no `fits` on the new schema', async () => {
  for (const sql of ['ALTER TABLE boards ADD COLUMN size TEXT NOT NULL;\n', 'INSERT INTO boards (id) SELECT id FROM notes;\nALTER TABLE notes ADD COLUMN color TEXT;\n']) {
    const { impact, brief } = await readChange(bench, { [MIGRATION]: sql });
    assert.deepEqual(impact.gaps.map((gap) => gap.code), ['may-not-apply']);
    assert.deepEqual(brief.compatibility.map((one) => `${one.worker}/${one.schema} ${one.verdict} ${one.evidence}`), ['old/old fits possible', 'old/new at-risk possible', 'new/old fits possible', 'new/new at-risk possible']);
    assert.deepEqual(brief.compatibility.filter((one) => one.schema === 'new').map((one) => one.because), Array.from({ length: 2 }, () => ['1 statement of the migrations that SQLite refuses or takes by the rows and options of the database']));
    assert.deepEqual(brief.risks.filter((risk) => risk.basis === 'schema').map((risk) => [risk.evidence, risk.text.split(':')[0]]), [['possible', '1 statement of the migrations']]);
    // SQLite takes it while the tables are empty, and refuses it when each has a row.
    for (const rows of [false, true]) {
      const db = openDatabase(':memory:', { clock });
      for (const text of (TREE[FIRST]! + (rows ? "INSERT INTO users VALUES (1, 'member');\nINSERT INTO notes (id, owner_user_id) VALUES (1, 1);\nINSERT INTO boards (id, title) VALUES (9, 'a');\n" : '')).split(';\n').filter((one) => one.trim())) db.run(text);
      const apply = (): void => { for (const text of sql.split(';\n').filter(Boolean)) db.run(text); };
      if (rows) assert.throws(apply, /NOT NULL/); else apply();
    }
  }
});

test('an edited migration weakens what is said about the new schema', async () => {
  const { brief } = await readChange(bench, { [FIRST]: TREE[FIRST]!.replace('label TEXT', 'label TEXT, color TEXT') });
  const now = brief.compatibility.find((one) => one.worker === 'old' && one.schema === 'new')!;
  assert.deepEqual([now.verdict, now.evidence, brief.rollout.evidence], ['fits', 'possible', 'possible']);
  assert.match(now.because.join(), /1 migration edited, removed or out of order/);
  assert.ok(brief.risks.some((risk) => risk.basis === 'gap' && risk.evidence === 'unknown' && /^modified-migration/.test(risk.text)));
  // The same schema comes out of it, and a database that ran the old text is still not known.
  const edited = (await readChange(bench, { [FIRST]: `-- again\n${TREE[FIRST]!}` })).brief;
  assert.deepEqual([edited.changes, cell(edited, 'old', 'new'), edited.rollout.order], [[], 'fits possible', 'none-needed']);
});

test('the tests to run first name the request, a guard that rests on the change comes first, and none may be skipped', async () => {
  const { brief } = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes RENAME COLUMN owner_user_id TO holder_user_id;\n' });
  assert.deepEqual([brief.tests.scope, brief.tests.maySkip], ['full-suite', false]);
  assert.deepEqual(brief.tests.first.slice(0, 3).map((one) => one.path.split('/').at(-1)), ['close.fixture.ts', 'label.fixture.ts', 'pin.fixture.ts']);
  assert.match(brief.tests.first[0]!.why[0]!, /^POST .*: "refuses another person" sends this request and expects 403 \(not_the_owner\)\. A guard of that request rests on the change$/);
  assert.deepEqual(brief.tests.write, []);
  // A test that only imports the route, or whose case is skipped, shows nothing about the request.
  const CLOSE = 'cloudflare-worker/test/close.fixture.ts';
  const listed = async (text: string): Promise<[boolean, number]> => { const { tests } = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n', [CLOSE]: text })).brief; return [tests.first.some((one) => one.path === CLOSE && one.why.some((why) => why.startsWith('POST '))), tests.write.length]; };
  assert.deepEqual(await listed(TREE[CLOSE]!), [true, 0]);
  assert.deepEqual(await listed(TREE[CLOSE]!.replace("'/7/close'", "'/7/pin'")), [false, 1]);
  assert.deepEqual(await listed(TREE[CLOSE]!.replace("test('", "test.skip('")), [false, 1]);
  assert.deepEqual(await listed(TREE[CLOSE]!.replace('403', '200').replace("'not_the_owner'", "'ok'")), [true, 1], 'it sends the request, and expects no refusal');
  const two = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n', 'cloudflare-worker/test/answers.fixture.ts': TREE[CLOSE]!.replace('403', '200').replace("'not_the_owner'", "'ok'") })).brief.tests.first;
  assert.deepEqual(two.slice(0, 2).map((one) => one.path.split('/').at(-1)), ['close.fixture.ts', 'answers.fixture.ts'], 'the one that expects a refusal comes first');
  const guard = brief.risks.find((risk) => risk.basis === 'guard')!;
  assert.equal(guard.evidence, 'shown');
  assert.match(guard.text, /was not run/);
  // Another test names its request and a refusal as well, and sorts before it. No guard there rests on the change.
  const BOARDS = 'cloudflare-worker/src/routes/boards.ts';
  const before = { ...TREE, [BOARDS]: TREE[BOARDS]!.replace('  await requireAuth(c);', "  const user = await requireAuth(c);\n  if (user.role !== 'admin') return c.json({ code: 'admin_only' }, 403);"), 'cloudflare-worker/test/a.fixture.ts': TREE['cloudflare-worker/test/boards.fixture.ts']!.replace('answer.status, 200', "(await answer.json()).code, 'admin_only'") };
  const mixed = (await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes RENAME COLUMN owner_user_id TO holder_user_id;\nALTER TABLE boards DROP COLUMN archived_at;\n' }, {}, before)).brief.tests.first;
  assert.deepEqual(mixed.slice(0, 4).map((one) => one.path.split('/').at(-1)), ['close.fixture.ts', 'label.fixture.ts', 'pin.fixture.ts', 'a.fixture.ts']);
  const board = (await readChange(bench, 'ui-only-guard')).brief;
  assert.deepEqual(board.tests.write.map((text) => text.split(' on ')[0]), ['Send POST /api/boards/:board/archive']);
  assert.equal(board.risks.some((risk) => risk.basis === 'guard'), false, 'no guard is said to rest on a write');
});

test('a statement that runs and gives something else is a possible risk, never a shown one', async () => {
  const before = { ...TREE, [SERVICE]: TREE[SERVICE]!.replace('SELECT id, owner_user_id FROM notes', 'SELECT * FROM notes').replace('export async function closeNote', 'export const codeOf = async (env: Env, id: string): Promise<string | undefined> => (await noteById(env, id) as { legacy_code?: string } | null)?.legacy_code;\nexport async function closeNote') };
  const { impact, brief } = await readChange(bench, 'drop-unused', {}, before);
  assert.ok(impact.counts.probable > 0 && impact.counts.definite === 0);
  assert.deepEqual([verdicts(brief)['old/new'], brief.compatibility.find((one) => one.worker === 'old' && one.schema === 'new')!.evidence], ['at-risk', 'possible']);
  assert.deepEqual([...new Set(brief.risks.filter((risk) => risk.basis === 'schema').map((risk) => risk.evidence))], ['possible']);
  assert.ok(brief.dependencies.parts.filter((one) => one.kind !== 'table').every((one) => one.evidence !== 'shown'));
});

test('each risk and part says how it is known, and what stays open is counted', async () => {
  for (const name of CASES) {
    const { brief, chains, impact } = await readChange(bench, name);
    assert.deepEqual([brief.chains.walks, brief.chains.complete, brief.chains.unresolved], [chains.counts.walks, chains.counts.complete, chains.counts.unresolved]);
    assert.ok([...brief.risks, ...brief.dependencies.parts].every((one) => ['shown', 'possible', 'unknown'].includes(one.evidence)));
    for (const [cls, evidence] of [['definite', 'shown'], ['probable', 'possible'], ['unknown', 'unknown'], ['unsupported', 'unknown']] as const) if (impact.findings.some((item) => item.class === cls && (item.changes.length > 0 || item.consumer.kind !== 'statement'))) assert.ok(brief.risks.some((risk) => risk.basis === 'schema' && risk.evidence === (name === 'made-by-worker' ? 'possible' : evidence)), `${name} ${cls}`);
    const text = renderChangeBrief(brief);
    assert.doesNotMatch(text, /\bis safe\b|vulnerab|guarante|undefined|\[object/i);
    assert.match(text, /The full suite is always required/);
  }
  const { brief } = await readChange(bench, 'late-guard');
  assert.deepEqual([...new Set(brief.dependencies.parts.filter((one) => one.kind === 'guard').map((one) => one.evidence))], ['possible'], 'a late check is no shown guard');
  assert.ok(brief.risks.some((risk) => risk.basis === 'reach' && risk.text === 'The guard stage is not settled in 1 of 1 walk.' && risk.evidence === 'unknown'));
});

// --- the cause of an incident ----------------------------------------------------
const seen = (id: string, fact: object, commit: string | null, run: { id: number; attempt: number } | null = { id: 70, attempt: 1 }): Observation => ({ id, at: '2026-12-01T09:30:00.000Z', commit, run, ...fact }) as Observation;
const explain = (commit: string, more: Observation[], repository = 'fixture/repo'): CausalAnswer => {
  const failed: FailedRun = { repository, commit, base: 'b'.repeat(40), runId: 70, attempt: 1, failedAt: '2026-12-01T09:20:00.000Z' };
  return explainFailure({ failed, asOf: '2026-12-01T10:00:00.000Z', observations: [seen('job', { kind: 'job', state: 'ran' }, commit), seen('disk', { kind: 'checkout', sha: commit }, commit), seen('line', { kind: 'symptom', code: 'ts-error', subject: 'x.ts' }, commit), ...more] });
};
const proof = (commit: string): Observation[] => [seen('base', { kind: 'same-check', on: 'base', result: 'passed' }, 'b'.repeat(40), { id: 60, attempt: 1 }), seen('tree', { kind: 'compared', part: 'source', result: 'changed' }, commit), seen('lock', { kind: 'compared', part: 'dependencies', result: 'same' }, commit)];

test('a cause is shown only when the diagnosis supports it, and then with what speaks against the others', async () => {
  const { impact, chains } = await readChange(bench, 'rename');
  const commit = impact.candidate.commit;
  const near = seen('deploy', { kind: 'event', what: 'deployment', name: 'elsewhere', reaches: 'unknown' }, null);
  near.at = '2026-12-01T09:10:00.000Z';
  const open = changeBrief({ impact, chains, causal: explain(commit, [near]) });
  assert.ok(open.causes.length > 1 && open.causes.every((one) => one.evidence !== 'shown'));
  assert.equal(open.causes.find((one) => one.cause === 'near-in-time')!.evidence, 'possible');
  assert.ok(open.unknowns.some((text) => /^The cause is open\. Read /.test(text)));

  // What came after the failure is no cause of it, and what was ruled out is not called possible.
  const after = seen('later', { kind: 'event', what: 'deployment', name: 'elsewhere', reaches: 'unknown' }, null);
  after.at = '2026-12-01T09:40:00.000Z';
  const late = changeBrief({ impact, chains, causal: explain(commit, [...proof(commit), after]) }).causes;
  assert.deepEqual(late.filter((one) => one.cause === 'near-in-time').map((one) => [one.evidence, one.against]), [['ruled-out', ['later']]]);

  // The other deployment was taken back, and the check still failed.
  const causal = explain(commit, [...proof(commit), near, seen('undone', { kind: 'without', part: 'deployment', result: 'failed-same' }, commit, { id: 90, attempt: 1 })]);
  assert.equal(causal.cause, 'source-defect', JSON.stringify(causal.alternatives));
  const told = changeBrief({ impact, chains, causal });
  const shown = told.causes.filter((one) => one.evidence === 'shown');
  assert.deepEqual(shown.map((one) => one.cause), ['source-defect']);
  assert.deepEqual(shown[0]!.for, causal.alternatives[0]!.for);
  const statuses = new Map(causal.alternatives.map((one) => [one.cause, one.status]));
  assert.ok(told.causes.some((one) => one.evidence === 'ruled-out'));
  for (const one of told.causes) if (one.cause !== 'near-in-time') assert.equal(one.evidence === 'ruled-out', statuses.get(one.cause) === 'ruled-out', one.cause);
  assert.ok(shown[0]!.instead.some((one) => one.status === 'ruled-out' && one.against.length > 0));
  // The commit is the cause. That this statement of it is, nobody has shown.
  assert.deepEqual(told.risks.filter((risk) => risk.basis === 'incident').map((risk) => risk.evidence), ['possible']);
  assert.match(renderChangeBrief(told), /does not show that one caused the other/);
  assert.equal(changeBrief({ impact, chains }).risks.some((risk) => risk.basis === 'incident'), false);
  // An answer that says `supported` for one cause and is open as a whole shows nothing.
  const { digest: _, ...rest } = causal;
  const undecided = { ...rest, verdict: 'open' as const };
  assert.ok(changeBrief({ impact, chains, causal: { ...undecided, digest: digestOf(undecided) } }).causes.every((one) => one.evidence !== 'shown'));
});

test('evidence of another commit or a changed record is refused, and the same evidence gives the same brief', async () => {
  const { impact, chains } = await readChange(bench, 'rename');
  const other = await readChange(bench, 'additive');
  assert.throws(() => changeBrief({ impact, chains: other.chains }), code('BRIEF_COMMIT_MISMATCH'));
  const { digest: _, ...rest } = impact;
  const redone = { ...rest, sequence: [] };
  assert.throws(() => changeBrief({ impact: { ...redone, digest: digestOf(redone) }, chains }), code('BRIEF_COMMIT_MISMATCH'), 'another report about the same commits');
  assert.throws(() => changeBrief({ impact: { ...impact, gaps: [] , sequence: [] }, chains }), code('BRIEF_INPUT_INVALID'));
  assert.throws(() => changeBrief({ impact, chains: { ...chains, quiet: ['x'] } }), code('CHANGE_CHAINS_INVALID'));
  assert.throws(() => changeBrief({ impact, chains, causal: explain('c'.repeat(40), []) }), code('BRIEF_COMMIT_MISMATCH'));
  assert.throws(() => changeBrief({ impact, chains, causal: explain(impact.candidate.commit, [], 'fixture/other') }), /another repository/);
  assert.throws(() => changeBrief({ impact, chains, causal: { ...explain(impact.candidate.commit, []), verdict: 'supported' } }), code('BRIEF_INPUT_INVALID'));
  assert.equal(changeBrief({ impact, chains }).digest, changeBrief({ impact, chains }).digest);
});

test('the sample of drops is the same each time and takes only what SQLite lets go', () => {
  const sql = 'CREATE TABLE a (id INTEGER PRIMARY KEY, code TEXT UNIQUE, seen TEXT, more TEXT, note TEXT);\nCREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id), a_code TEXT REFERENCES a(code), day TEXT, free TEXT);\nCREATE INDEX b_day ON b (day);\nCREATE VIEW v AS SELECT note FROM a;\nCREATE TABLE tiny (id INTEGER PRIMARY KEY, x TEXT);\n';
  const { schema } = replaySchema(RULE, [{ path: FIRST, text: sql }]);
  const drops = dropSample(schema, 10);
  assert.deepEqual(drops.map((one) => one.table).sort(), ['a', 'b'], 'one column of each table');
  assert.ok(['seen', 'more'].includes(drops.find((one) => one.table === 'a')!.column));
  assert.equal(drops.find((one) => one.table === 'b')!.column, 'free');
  assert.deepEqual(dropSample(schema, 1), drops.slice(0, 1));
  const db = openDatabase(':memory:', { clock });
  for (const text of (sql + dropSql(drops)).split(';\n').filter(Boolean)) db.run(text);
  assert.throws(() => dropSample(schema, 0), code('INVALID_INPUT'));
});

/** The verdicts of a change of the schema, with statements that only the old or only the new Worker has. */
const judged = async (change: { first?: string; sql: string; old?: string[]; new?: string[] }) => {
  const body = (list: string[]): string => TREE[SERVICE]! + list.map((text, i) => `export async function extra${i}(env: Env, name: string): Promise<void> {\n  await env.DB.prepare(${text}).run();\n}\n`).join('');
  const read = await readChange(bench, { [MIGRATION]: change.sql, [SERVICE]: body(change.new ?? []) }, {}, { ...TREE, [FIRST]: TREE[FIRST]! + (change.first ?? ''), [SERVICE]: body(change.old ?? []) });
  return { ...read, cells: read.brief.compatibility.map((one) => `${one.verdict} ${one.evidence}`) };
};
const VIEW = 'CREATE VIEW v AS SELECT id, label FROM notes;\n';

test('a view that a Worker reads and the migration drops or replaces is a break', async () => {
  const read = "'SELECT label FROM v'";
  const cells = async (sql: string): Promise<string[]> => (await judged({ first: VIEW, sql, old: [read] })).cells;
  assert.deepEqual(await cells('DROP VIEW v;\n'), ['fits possible', 'breaks shown', 'fits possible', 'fits possible']);
  assert.deepEqual(await cells('DROP VIEW v;\nCREATE VIEW v AS SELECT id FROM notes;\n'), ['fits possible', 'breaks shown', 'fits possible', 'fits possible']);
  assert.deepEqual(await cells('DROP VIEW v;\nCREATE TABLE v (k INTEGER);\n').then((all) => all[1]), 'breaks shown');
  // A file that the commit leaves as it is has to be found through the view.
  assert.deepEqual((await judged({ first: VIEW, sql: 'DROP VIEW v;\n', old: [read], new: [read] })).cells, ['fits possible', 'breaks shown', 'fits possible', 'breaks shown']);
  // The new Worker needs what the new view has.
  assert.deepEqual((await judged({ first: 'CREATE VIEW v AS SELECT id FROM notes;\n', sql: `DROP VIEW v;\n${VIEW}`, new: [read] })).cells, ['fits possible', 'fits possible', 'breaks shown', 'at-risk possible']);
});

test('a write to a table whose parent goes is found, although the table itself does not change', async () => {
  const write = ["'INSERT INTO q VALUES (1, 1)'"];
  const { cells } = await judged({ first: 'CREATE TABLE p (id INTEGER PRIMARY KEY);\nCREATE TABLE q (id INTEGER, p INTEGER REFERENCES p(id));\n', sql: 'DROP TABLE p;\n', old: write, new: write });
  assert.deepEqual([cells[0], cells[2]], ['fits possible', 'fits possible']);
  assert.deepEqual([cells[1], cells[3]], ['at-risk possible', 'at-risk possible'], 'the database decides whether it enforces keys');
});

test('a statement whose text was not read is counted, and leaves no `fits` where the schema lacks something or changed', async () => {
  const UNTOLD = ['name', "['SELECT legacy_code', 'FROM notes'].join(' ')", "(() => { let q = 'SELECT legacy_code'; q += ' FROM notes'; return q; })()"];
  const drop = await judged({ sql: 'ALTER TABLE notes DROP COLUMN legacy_code;\n', old: UNTOLD });
  assert.deepEqual(drop.cells, ['fits possible', 'at-risk unknown', 'fits possible', 'fits possible']);
  assert.match(drop.brief.compatibility[1]!.because.join(), /3 calls of prepare or exec whose SQL text was not read/);
  assert.ok(drop.brief.risks.some((risk) => risk.evidence === 'unknown' && risk.text.startsWith('3 calls of prepare or exec in the old Worker')));
  assert.equal(drop.impact.combinations[1]!.verdict, 'at-risk');
  const add = await judged({ sql: 'CREATE TABLE note_events (id INTEGER PRIMARY KEY);\n', new: ['name'] });
  assert.deepEqual(add.cells, ['fits possible', 'fits possible', 'at-risk unknown', 'at-risk unknown']);
  // What a constant, a list or an object holds is read, and a regular expression runs no SQL.
  const EXTRA = 'cloudflare-worker/src/extra.ts';
  const text = "import type { Env } from './env.ts';\nimport { FAR } from './far.ts';\nconst ONE = 'SELECT id FROM notes';\nconst ALL = { a: 'SELECT id FROM users' };\nconst LIST = ['SELECT id FROM boards', ONE];\nexport async function all(env: Env, on: boolean): Promise<void> {\n  await env.DB.prepare(on ? ONE : ALL.a).run();\n  await env.DB.prepare(FAR).run();\n  for (const sql of LIST) await env.DB.prepare(sql).run();\n  await Promise.all(LIST.map((sql) => env.DB.prepare(sql).run()));\n  /a/.exec(String(on));\n}\n";
  const change = (code_: string): Tree => ({ [MIGRATION]: 'ALTER TABLE notes ADD COLUMN color TEXT;\n', [EXTRA]: code_, 'cloudflare-worker/src/far.ts': "export const FAR = 'SELECT role FROM users';\n" });
  assert.equal((await readChange(bench, change(text))).impact.untold.length, 0);
  // The nearest name counts, not the constant of the file.
  assert.equal((await readChange(bench, change(text.replace('on: boolean', 'on: boolean, ONE: string').replace('const LIST = [', 'let LIST = [')))).impact.untold.length, 3);
  // What is put in later was not there when it was made: the list is used twice, the object once.
  const later = async (line: string, from = text): Promise<number> => (await readChange(bench, change(from.replace('  await env.DB.prepare(on', `  ${line}\n  await env.DB.prepare(on`)))).impact.untold.length;
  assert.deepEqual([await later('LIST.push(String(on));'), await later('LIST[0] = String(on);'), await later('ALL.a = String(on);'), await later('Object.assign(ALL, { a: String(on) });')], [2, 2, 1, 1]);
  assert.equal(await later('', text.replace("['SELECT id FROM boards', ONE]", '[] as string[]')), 2);
  assert.equal(await later("if (ALL.a === ONE || LIST[0] == ONE) return;"), 0, 'a comparison changes nothing');
});

test('a new statement that is wrong on both schemas is never `fits`, and one that was there before is not blamed on the change', async () => {
  const sql = 'ALTER TABLE notes ADD COLUMN color TEXT;\n';
  for (const text of ["'UPDATE notes SET colour = 1'", "'SELECT id FROM nowhere'", "'UPDATE boards SET colour = 1'"]) assert.deepEqual((await judged({ sql, new: [text] })).cells, ['fits possible', 'fits possible', 'at-risk possible', 'at-risk possible'], text);
  const right = await judged({ sql, new: ["'UPDATE notes SET color = 1'"] });
  assert.deepEqual(right.cells, ['fits possible', 'fits possible', 'breaks shown', 'fits possible']);
  const same = ["'UPDATE notes SET colour = 1'"];
  assert.deepEqual((await judged({ sql, old: same, new: same })).impact.findings, []);
  // Also when no schema changes at all.
  const none = await judged({ sql: '-- nothing\n', new: same });
  assert.deepEqual([none.impact.changes, none.cells[3], none.brief.rollout.evidence], [[], 'at-risk possible', 'possible']);
});

test('a text put together at run time that may meet a new part is unknown on the new schema too', async () => {
  for (const [sql, text] of [['CREATE TABLE note_events (id INTEGER PRIMARY KEY);\n', '`SELECT colour FROM ${name}`'], ['ALTER TABLE notes ADD COLUMN color TEXT;\n', '`UPDATE notes SET ${name} = 1`']] as const) assert.deepEqual((await judged({ sql, new: [text] })).cells, ['fits possible', 'fits possible', 'at-risk unknown', 'at-risk unknown'], text);
});

test('a test counts by what it does with the request, and one without a method does not count', async () => {
  const CLOSE = 'cloudflare-worker/test/close.fixture.ts';
  const { chains, brief } = await readChange(bench, { [MIGRATION]: 'ALTER TABLE notes DROP COLUMN closed_at;\n', [CLOSE]: TREE[CLOSE]!.replace("method: 'POST'", 'method: process.env.HOW') });
  const hops = chains.requests.flatMap((request) => request.hops).filter((hop) => hop.symbol === CLOSE && hop.id.startsWith('test:'));
  assert.ok(hops.some((hop) => hop.sends === 'no-method'));
  assert.equal(brief.tests.first.some((one) => one.path === CLOSE && one.why.some((why) => why.startsWith('POST '))), false);
  // The words are for a person. Other words change nothing.
  const { impact, chains: whole } = await readChange(bench, 'drop-with-reader');
  const { digest: _, ...rest } = structuredClone(whole);
  for (const request of rest.requests) for (const hop of request.hops) if (hop.stage === 'test') hop.text = 'other words';
  const said = changeBrief({ impact, chains: { ...rest, digest: digestOf(rest) } }).tests.first;
  assert.deepEqual(said.map((one) => one.path), changeBrief({ impact, chains: whole }).tests.first.map((one) => one.path));
});

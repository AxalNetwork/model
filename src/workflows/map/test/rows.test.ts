import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { rowTies, traceWorkflow, type RowTie } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const RESEARCH = 'cloudflare-worker/src/routes/research.ts';
/** The caller is a member of the project in the path, and only that is checked. */
const member = "  const user = await requireAuth(c);\n  const projectId = Number(c.req.param('project'));\n  if (!(await canReadProject(c.env, projectId, user))) return c.json({ code: 'project_not_found' }, 404);\n";
const LOOSE = 'DELETE FROM research_answers WHERE id = ?';
const BOUND = 'DELETE FROM research_answers WHERE id = ? AND project_id = ?';
const APART = 'DELETE FROM research_answers WHERE id = ? AND EXISTS (SELECT 1 FROM project_members m WHERE m.user_id = ?)';
const JOINED = 'DELETE FROM research_answers WHERE id = ? AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = research_answers.project_id AND m.user_id = ?)';
const EITHER = 'DELETE FROM research_answers WHERE id = ? AND (owner_user_id = ? OR question = ?)';
const run = (sql: string, binds: string): string => `  await c.env.DB.prepare('${sql}').bind(${binds}).run();\n`;
const answer = "c.req.param('answer')";
const read = `  const row = await c.env.DB.prepare('SELECT * FROM research_answers WHERE id = ?').bind(${answer}).first();\n  if (!row) return c.json({ code: 'answer_not_found' }, 404);\n`;
const signed = '  const user = await requireAuth(c);\n';
const ROUTES: Record<string, string> = {
  loose: member + run(LOOSE, answer),
  bound: member + run(BOUND, `${answer}, projectId`),
  // The statement names project_id, and is given a project that nobody checked.
  unrelated: member + run(BOUND, `${answer}, Number(c.req.query('project'))`),
  // Both values are there, in the wrong order.
  swapped: member + run(BOUND, `projectId, ${answer}`),
  row: signed + read + "  if (!(await canReadProject(c.env, row.project_id, user))) return c.json({ code: 'project_not_found' }, 404);\n" + run(LOOSE, 'row.id'),
  key: signed + read + "  if (!(await canReadProject(c.env, row.project_id, user))) return c.json({ code: 'project_not_found' }, 404);\n" + run(LOOSE, answer),
  // The row is read and its project is never looked at.
  ignored: member + read + run(LOOSE, 'row.id'),
  // The values of the checked statement, written as one list.
  listed: member + `  const both = [${answer}, projectId];\n` + run(BOUND, '...both'),
  grown: member + `  const both = [${answer}];\n  both.push(projectId);\n` + run(BOUND, '...both'),
  helped: member + `  await removeAnswer(c.env, { answerId: ${answer}, project: projectId });\n`,
  apart: member + run(APART, `${answer}, user.id`),
  joined: signed + run(JOINED, `${answer}, user.id`),
  either: signed + run(EITHER, `${answer}, user.id, c.req.query('q')`),
  // A name like the caller's own does not make it the caller's: this one came with the request.
  named: signed + "  const userId = Number(c.req.query('user'));\n" + run('DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?', `${answer}, userId`),
  own: signed + "  const userId = user.id;\n" + run('DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?', `${answer}, userId`),
  open: signed + run(LOOSE, answer),
  admin: `${signed}  if (user.role !== 'admin') return c.json({ code: 'admin_required' }, 403);\n${run(LOOSE, answer)}`,
  late: signed + run(LOOSE, answer) + "  if (!(await canReadProject(c.env, Number(c.req.param('project')), user))) return c.json({ code: 'project_not_found' }, 404);\n",
  thrown: `${signed}  if (!(await allowedElsewhere(c, user))) throw new OddRefusal('no');\n${run(LOOSE, answer)}`,
  built: `${member}  const extra = c.req.query('all') ? '' : ' AND project_id = ?';\n  await c.env.DB.prepare('DELETE FROM research_answers WHERE id = ?' + extra).bind(${answer}, projectId).run();\n`,
  upkeep: signed + run("DELETE FROM research_answers WHERE answer = ''", ''),
  give: `${member}  const body = await c.req.json();\n${run('INSERT INTO research_answers (project_id, owner_user_id, question) VALUES (?, ?, ?)', 'body.project_id, user.id, body.question')}`,
  keep: `${member}  const body = await c.req.json();\n${run('INSERT INTO research_answers (project_id, owner_user_id, question) VALUES (?, ?, ?)', 'projectId, user.id, body.question')}`,
};
const extra = "async function removeAnswer(env, input) {\n  await env.DB.prepare('DELETE FROM research_answers WHERE id = ? AND project_id = ?').bind(input.answerId, input.project).run();\n}\nclass OddRefusal extends Error {}\nasync function allowedElsewhere(c, user) { return Boolean(c.req.query('ok')) && Boolean(user); }\n";
const tree: Tree = { ...TREE, [RESEARCH]: TREE[RESEARCH]!.replace('export default research;', `${extra}${Object.entries(ROUTES).map(([name, body]) => `research.post('/:project/answers/:answer/${name}', async (c) => {\n${body}  return c.json({ ok: true });\n});\n`).join('')}export default research;`) };
const { graph } = await bench.build(tree, { conventions });
const options = { graph, source: blobsOf(tree) };
const of = async (name: string): Promise<RowTie> => (await rowTies(await traceWorkflow({ method: 'POST', path: `/api/research/10/answers/1/${name}` }, options), options)).rows.find((row) => row.table === 'research_answers')!;

test('a route that checks one project and changes a record by another value is told from one that does not', async () => {
  const verdicts = Object.fromEntries(await Promise.all(Object.keys(ROUTES).map(async (name) => [name, (await of(name)).verdict] as const)));
  assert.deepEqual(verdicts, {
    loose: 'other-value', unrelated: 'other-value', swapped: 'other-value', ignored: 'other-value', apart: 'other-value', give: 'other-value',
    bound: 'held', row: 'held', key: 'held', helped: 'held', listed: 'held', joined: 'held', own: 'held', keep: 'held',
    either: 'no-check', named: 'no-check', open: 'no-check', late: 'no-check', thrown: 'no-check', admin: 'role-only', built: 'unsettled', grown: 'unsettled', upkeep: 'no-value',
  });
});

test('a missing tie is called complete only when nothing was left unread', async () => {
  for (const name of ['loose', 'unrelated', 'open', 'ignored']) assert.deepEqual([name, (await of(name)).evidence, (await of(name)).open], [name, 'complete', []]);
  const thrown = await of('thrown');
  assert.equal(thrown.evidence, 'incomplete');
  assert.ok(thrown.open.some((item) => /refusal is thrown, and its status is not known/.test(item)), thrown.open.join());
  assert.equal((await of('late')).evidence, 'incomplete');
  assert.equal((await of('built')).evidence, 'incomplete');
});

test('each value says where it comes from, and each check says where it stands', async () => {
  const row = await of('unrelated');
  assert.deepEqual(row.values, [{ column: 'id', standing: 'request', from: 'request param:answer' }, { column: 'project_id', standing: 'request', from: 'request query:project' }]);
  assert.ok(row.owned && row.checks.length > 0);
  const text = tree[row.ref.path]!;
  assert.equal(Buffer.from(text).subarray(row.ref.startByte, row.ref.endByte).toString(), `'${BOUND}'`);
  assert.deepEqual((await of('ignored')).values[0]!.standing, 'row');
  const report = await rowTies(await traceWorkflow({ method: 'POST', path: '/api/research/10/answers/1/bound' }, options), options);
  assert.deepEqual(report.review, []);
});

test('SQLite does what the report says: the row of another project is reached only where no value holds it', () => {
  // User 1 is a member of project 10 and asks for answer 1, which user 3 keeps in project 20.
  const cases: [string, (string | number)[], number][] = [[LOOSE, [1], 0], [BOUND, [1, 10], 1], [BOUND, [1, 20], 0], [APART, [1, 1], 0], [JOINED, [1, 1], 1], [EITHER, [1, 1, 'q'], 0]];
  for (const [sql, values, left] of cases) {
    const db = new DatabaseSync(':memory:');
    for (const path of Object.keys(TREE).filter((name) => name.includes('/sql/migrations/')).sort()) db.exec(TREE[path]!);
    db.exec("INSERT INTO users VALUES (1, 'founder'); INSERT INTO users VALUES (3, 'founder'); INSERT INTO projects VALUES (10, 'one'); INSERT INTO projects VALUES (20, 'two'); INSERT INTO project_members (project_id, user_id) VALUES (10, 1); INSERT INTO research_answers VALUES (1, 20, 3, 'q', 'a');");
    db.prepare(sql).run(...values);
    assert.equal((db.prepare('SELECT count(*) AS n FROM research_answers').get() as { n: number }).n, left, `${sql} ${values.join()}`);
    db.close();
  }
});

test('a long function whose names rest on each other is read in the time it takes to read it', async () => {
  const names = Array.from({ length: 24 }, (_, i) => `v${i}`);
  // Each name has three values, made from the two before it: two to the power of 24 ways without a memory.
  const body = `${signed}  let ${names.join(', ')};\n${[0, 1, 2].map(() => names.map((name, i) => `  ${name} = ${i < 2 ? "c.req.query('a')" : `v${i - 1} ?? v${i - 2} ?? ${name}`};\n`).join('')).join('')}${run(BOUND, 'v23, v22')}`;
  const long: Tree = { ...TREE, [RESEARCH]: TREE[RESEARCH]!.replace('export default research;', `research.post('/:project/long', async (c) => {\n${body}  return c.json({ ok: true });\n});\nexport default research;`) };
  const built = await bench.build(long, { conventions });
  const own = { graph: built.graph, source: blobsOf(long) };
  const started = performance.now();
  const { rows } = await rowTies(await traceWorkflow({ method: 'POST', path: '/api/research/10/long' }, own), own);
  assert.ok(performance.now() - started < 5_000);
  assert.notEqual(rows.find((row) => row.table === 'research_answers')!.verdict, 'held');
});

test('rows of a table below: its foreign key says that the checked record is the one it names', async () => {
  const check = `${member}  const found = await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ? AND project_id = ?').bind(${answer}, projectId).first();\n  if (!found) return c.json({ code: 'answer_not_found' }, 404);\n`;
  const routes = { tied: run('DELETE FROM answer_notes WHERE answer_id = ?', answer), told: run('DELETE FROM loose_notes WHERE answer_id = ?', answer), other: run('DELETE FROM answer_notes WHERE id = ?', answer) };
  const below: Tree = {
    ...TREE, 'cloudflare-worker/sql/migrations/900_notes.sql': 'CREATE TABLE answer_notes (id INTEGER PRIMARY KEY, answer_id INTEGER NOT NULL REFERENCES research_answers(id));\nCREATE TABLE loose_notes (id INTEGER PRIMARY KEY, answer_id INTEGER NOT NULL);\n',
    [RESEARCH]: TREE[RESEARCH]!.replace('export default research;', `${Object.entries(routes).map(([name, body]) => `research.post('/:project/:answer/${name}', async (c) => {\n${check}${body}  return c.json({ ok: true });\n});\n`).join('')}export default research;`),
  };
  const built = await bench.build(below, { conventions });
  const own = { graph: built.graph, source: blobsOf(below) };
  const got: Record<string, string> = {};
  for (const name of Object.keys(routes)) got[name] = (await rowTies(await traceWorkflow({ method: 'POST', path: `/api/research/10/1/${name}` }, own), own)).rows.find((row) => row.op === 'delete')!.verdict;
  assert.deepEqual(got, { tied: 'held', told: 'unsettled', other: 'other-value' });
});

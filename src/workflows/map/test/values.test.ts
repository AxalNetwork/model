import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { rowTies, traceWorkflow, type RowTie } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const RESEARCH = 'cloudflare-worker/src/routes/research.ts';
const MIGRATION = 'cloudflare-worker/sql/migrations/009_market.sql';
const signed = '  const user = await requireAuth(c);\n';
/** The caller is a member of the project in the path. */
const member = `${signed}  const projectId = Number(c.req.param('project'));\n  if (!(await canReadProject(c.env, projectId, user))) return c.json({ code: 'project_not_found' }, 404);\n`;
const answer = "c.req.param('answer')";
const BOUND = "'DELETE FROM research_answers WHERE id = ? AND project_id = ?'";
const LOOSE = "'DELETE FROM research_answers WHERE id = ?'";
const OWN = "'DELETE FROM research_answers WHERE id = ? AND owner_user_id = ?'";
const run = (sql: string, binds: string): string => `  await c.env.DB.prepare(${sql}).bind(${binds}).run();\n`;

/** Each handler with the verdict that its source supports. A name that ends in `Not` is the near miss of the one before it. */
const CASES: Record<string, [verdict: RowTie['verdict'], body: string]> = {
  // Names, fields and aliases.
  alias: ['held', `${member}  const one = projectId;\n  const other = one;\n${run(BOUND, `${answer}, other`)}`],
  shadow: ['held', `${member}  { const projectId = c.req.query('project'); console.log(projectId); }\n${run(BOUND, `${answer}, projectId`)}`],
  shadowNot: ['other-value', `${member}  {\n    const projectId = c.req.query('project');\n  ${run(BOUND, `${answer}, projectId`)}  }\n`],
  taken: ['held', `${member}  const { scope: { project }, ...rest } = { scope: { project: projectId }, id: ${answer} };\n${run(BOUND, 'rest.id, project')}`],
  takenNot: ['other-value', `${member}  const { project = c.req.query('project') } = { other: projectId };\n${run(BOUND, `${answer}, project`)}`],
  spread: ['held', `${member}  const input = { ...(await c.req.json()), project: projectId };\n${run(BOUND, 'input.id, input.project')}`],
  spreadNot: ['other-value', `${member}  const input = { project: projectId, ...(await c.req.json()) };\n${run(BOUND, 'input.id, input.project')}`],
  writtenNot: ['other-value', `${member}  const input = { project: projectId };\n  if (c.req.query('p')) input.project = c.req.query('p');\n${run(BOUND, `${answer}, input.project`)}`],
  pair: ['held', `${member}  const [one, two] = await Promise.all([${answer}, projectId]);\n${run(BOUND, 'one, two')}`],
  pairNot: ['other-value', `${member}  const [one, two] = await Promise.all([projectId, ${answer}]);\n${run(BOUND, 'one, two')}`],
  // Across functions.
  passed: ['held', `${member}  await removeScoped(c.env, { row: { id: ${answer} }, scope: projectId });\n`],
  passedNot: ['other-value', `${member}  await removeScoped(c.env, { row: { id: ${answer} }, scope: c.req.query('project') });\n`],
  given: ['held', `${member}  const scope = scopeOf(projectId);\n${run(BOUND, `${answer}, scope.project`)}`],
  closure: ['held', `${member}  const remove = async (id) => { await c.env.DB.prepare(${BOUND}).bind(id, projectId).run(); };\n  await remove(${answer});\n`],
  closureNot: ['other-value', `${member}  const asked = c.req.query('project');\n  const remove = async (id) => { await c.env.DB.prepare(${BOUND}).bind(id, asked).run(); };\n  await remove(${answer});\n`],
  // A sign-in helper refuses with 401. A name like `user` proves nothing by itself.
  signedIn: ['held', `${signed}${run(OWN, `${answer}, user.id`)}`],
  namedNot: ['no-check', `${signed}  await removeOwn(c.env, ${answer}, { id: c.req.query('user') });\n`],
  // Lists.
  each: ['held', `${member}  const { ids } = await c.req.json();\n  await c.env.DB.batch(ids.map((id) => c.env.DB.prepare(${BOUND}).bind(id, projectId)));\n`],
  eachNot: ['unsettled', `${signed}  const { ids } = await c.req.json();\n  for (const id of ids) {\n    const mine = await c.env.DB.prepare('SELECT id, owner_user_id FROM research_answers WHERE id = ?').bind(id).first();\n    if (!mine || mine.owner_user_id !== user.id) return c.json({ code: 'forbidden' }, 403);\n  }\n${run(LOOSE, 'ids.at(-1)')}`],
  empty: ['held', `${signed}  const found = await c.env.DB.prepare('SELECT id FROM research_answers WHERE owner_user_id = ?').bind(user.id).all();\n  const rows = found.results || [];\n  for (const row of rows) {\n  ${run(LOOSE, 'row.id')}  }\n`],
  // Statements and their values.
  either: ['held', `${member}  const all = c.req.query('all');\n  const text = all ? ${BOUND} : ${LOOSE.replace('WHERE id', 'WHERE question = ? AND project_id')};\n  const binds = all ? [${answer}, projectId] : ['q', projectId];\n  await c.env.DB.prepare(text).bind(...binds).run();\n`],
  counted: ['held', `${member}  const all = c.req.query('all');\n  await c.env.DB.prepare(all ? 'DELETE FROM research_answers WHERE project_id = ?' : ${BOUND}).bind(...(all ? [projectId] : [${answer}, projectId])).run();\n`],
  grownNot: ['other-value', `${member}  const binds = [${answer}];\n  if (c.req.query('p')) binds.push(c.req.query('p')); else binds.push(projectId);\n${run(BOUND, '...binds')}`],
  sets: ['held', `${member}  const sets = ['answer = ?'];\n  const binds = ['x'];\n  if (c.req.query('q')) { sets.push('question = ?'); binds.push(c.req.query('q')); }\n  binds.push(${answer}, projectId);\n  await c.env.DB.prepare('UPDATE research_answers SET ' + sets.join(', ') + ' WHERE id = ? AND project_id = ?').bind(...binds).run();\n`],
  whereNot: ['unsettled', `${member}  const more = c.req.query('q') ? ' AND question = ?' : ' OR question = ?';\n  await c.env.DB.prepare(${LOOSE} + more).bind(${answer}, projectId).run();\n`],
  listed: ['held', `${member}  const { ids } = await c.req.json();\n  await c.env.DB.prepare('DELETE FROM research_answers WHERE project_id = ? AND id IN (' + ids.map(() => '?').join(', ') + ')').bind(projectId, ...ids).run();\n`],
  json: ['held', `${signed}  const found = await c.env.DB.prepare('SELECT id FROM research_answers WHERE owner_user_id = ?').bind(user.id).all();\n${run("'DELETE FROM research_answers WHERE id IN (SELECT value FROM json_each(?))'", 'JSON.stringify(found.results.map((row) => row.id))')}`],
  jsonNot: ['no-check', `${signed}  const { ids } = await c.req.json();\n${run("'DELETE FROM research_answers WHERE id IN (SELECT value FROM json_each(?))'", 'JSON.stringify(ids)')}`],
  outside: ['no-check', `${signed}  const { keep } = await c.req.json();\n${run("'DELETE FROM research_answers WHERE id NOT IN (SELECT value FROM json_each(?))'", 'JSON.stringify(keep)')}`],
  prepares: ['held', `${member}  const guarded = (sql, values) => c.env.DB.prepare(sql).bind(...values, projectId);\n  await c.env.DB.batch([guarded(${BOUND}, [${answer}])]);\n`],
  preparesNot: ['other-value', `${member}  const guarded = (sql, values) => c.env.DB.prepare(sql).bind(...values, c.req.query('project'));\n  await c.env.DB.batch([guarded(${BOUND}, [${answer}])]);\n`],
  // Values that are worked out.
  bytes: ['held', `${signed}  const bytes = new Uint8Array(16);\n  crypto.getRandomValues(bytes);\n  const key = Array.from(bytes).map((one) => one.toString(16)).join('');\n${run(LOOSE, 'key')}`],
  mixNot: ['unsettled', `${member}${run(LOOSE, `\`\${projectId}:\${${answer}}\``)}`],
  worked: ['other-value', `${member}${run(LOOSE, `\`answer:\${${answer}}\``)}`],
  nothing: ['unsettled', `${member}  const input = { project: projectId };\n${run(LOOSE, 'input.id')}`],
  // A row that was itself chosen by something not followed may be a checked one. A key that is always null chooses none.
  behindNot: ['unsettled', `${member}  const row = await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ?').bind(turning(${answer})).first();\n${run(LOOSE, 'row.id')}`],
  behindKnown: ['other-value', `${member}  const row = await c.env.DB.prepare('SELECT id FROM research_answers WHERE id = ?').bind(${answer}).first();\n${run(LOOSE, 'row.id')}`],
  // A refusal of those who have a row says nothing about those who have none.
  missing: ['held', `${signed}  const mine = await c.env.DB.prepare('SELECT 1 AS hit FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${answer}, user.id).first();\n  if (!mine) return c.json({ code: 'answer_not_found' }, 404);\n${run(LOOSE, answer)}`],
  presentNot: ['no-check', `${signed}  const used = await c.env.DB.prepare('SELECT 1 AS hit FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(${answer}, user.id).first();\n  if (used) return c.json({ code: 'already_used' }, 409);\n${run(LOOSE, answer)}`],
  roleOf: ['held', `${signed}  const role = await roleIn(c.env, ${answer}, user.id);\n  if (!role) return c.json({ code: 'answer_not_found' }, 404);\n${run(LOOSE, answer)}`],
  neverNot: ['no-value', `${member}${run(LOOSE, 'null')}`],
  // Branches and order.
  branchNot: ['unsettled', `${signed}  const asked = c.req.query('project');\n  const mine = Number(c.req.param('project'));\n  const project = asked ?? mine;\n  if (!(await canReadProject(c.env, mine, user))) return c.json({ code: 'project_not_found' }, 404);\n${run(BOUND, `${answer}, project`)}`.replace('c.env, mine, user', 'c.env, asked ?? mine, user')],
  roleNot: ['role-only', `${signed}  if (user.role !== 'admin') return c.json({ code: 'admin_required' }, 403);\n  await removeScoped(c.env, { row: { id: ${answer} }, scope: c.req.query('project') });\n`],
  lateNot: ['no-check', `${signed}  await removeScoped(c.env, { row: { id: ${answer} }, scope: c.req.param('project') });\n  if (!(await canReadProject(c.env, Number(c.req.param('project')), user))) return c.json({ code: 'project_not_found' }, 404);\n`],
  optionalNot: ['no-check', `${signed}  if (c.req.query('strict') && !(await canReadProject(c.env, Number(c.req.param('project')), user))) return c.json({ code: 'project_not_found' }, 404);\n${run(BOUND, `${answer}, Number(c.req.param('project'))`)}`],
  // Without an end.
  circle: ['unsettled', `${member}  let node = { id: ${answer} };\n  while (node.next) node = node.next;\n${run(LOOSE, 'turning(node.id)')}`],
};
const HELPERS = `async function removeScoped(env, input) {
  const { row, scope: project } = input;
  await env.DB.prepare(${BOUND}).bind(row.id, project).run();
}
async function removeOwn(env, id, user) {
  await env.DB.prepare(${OWN}).bind(id, user.id).run();
}
function scopeOf(project) {
  if (!project) return null;
  return { project, at: Date.now() };
}
async function roleIn(env, id, userId) {
  const row = await env.DB.prepare('SELECT role FROM research_answers WHERE id = ? AND owner_user_id = ?').bind(id, userId).first();
  return row ? row.role : null;
}
function turning(value) { return value ? turning(value) : other(value); }
function other(value) { return turning(value); }
const scoped = (run) => async (c) => {
${member}  return c.json(await run(c, user, projectId));
};
`;
/** Handlers that a wrapper runs with a project it has checked. */
const WRAPPED: Record<string, [RowTie['verdict'], string]> = {
  wrapped: ['held', `scoped(async (c, user, project) => {\n${run(BOUND, `${answer}, project`)}  return { ok: true };\n})`],
  wrappedNot: ['other-value', `scoped(async (c, user, project) => {\n${run(BOUND, `project, ${answer}`)}  return { ok: true };\n})`],
};
const routes = [...Object.entries(CASES).map(([name, [, body]]) => `research.post('/:project/answers/:answer/${name}', async (c) => {\n${body}  return c.json({ ok: true });\n});`), ...Object.entries(WRAPPED).map(([name, [, handler]]) => `research.post('/:project/answers/:answer/${name}', ${handler});`)];
const tree: Tree = { ...TREE, [RESEARCH]: TREE[RESEARCH]!.replace('export default research;', `${HELPERS}${routes.join('\n')}\nexport default research;`) };
const { graph } = await bench.build(tree, { conventions });
const options = { graph, source: blobsOf(tree) };
const of = async (name: string, own = options): Promise<RowTie> => (await rowTies(await traceWorkflow({ method: 'POST', path: `/api/research/10/answers/1/${name}` }, own), own)).rows.find((row) => row.table === 'research_answers')!;

test('a value is followed through names, fields, functions, lists and statements, and each near miss is not called held', async () => {
  const want = { ...CASES, ...WRAPPED };
  const got = Object.fromEntries(await Promise.all(Object.keys(want).map(async (name) => [name, (await of(name)).verdict] as const)));
  assert.deepEqual(got, Object.fromEntries(Object.entries(want).map(([name, [verdict]]) => [name, verdict])));
});

test('a value that is not followed names its kind, its reason and the exact expression', async () => {
  for (const name of Object.keys(CASES)) {
    const row = await of(name);
    assert.equal(row.verdict === 'unsettled', row.lost.length > 0, name);
    for (const lost of row.lost) if (lost.ref) assert.equal(lost.ref.commit, row.ref.commit);
  }
  // Another value on one way only: the verdict stands, and the evidence says that it is not every way.
  for (const name of ['spreadNot', 'writtenNot', 'grownNot']) assert.ok((await of(name)).open.some((why) => why.includes('on some ways')), name);
  const kinds = Object.fromEntries(await Promise.all(['whereNot', 'mixNot', 'branchNot', 'nothing', 'eachNot'].map(async (name) => [name, (await of(name)).lost.map((one) => one.kind).join()] as const)));
  assert.deepEqual(kinds, { whereNot: 'statement', mixNot: 'identity', branchNot: 'branch', nothing: 'object', eachNot: 'branch' });
});

test('a key that is written in the source is told with a doubt, because that way may never run', async () => {
  const row = await of('neverNot');
  assert.deepEqual([row.evidence, row.open], ['incomplete', ['a key gets a value that is written in the source, so this way may never run']]);
});

test('a key names the table that shares the first word, only while no other table could be meant', async () => {
  const checked = "SELECT id FROM market_analyses WHERE id = ? AND owner_user_id = ?";
  const body = `${signed}  const row = await c.env.DB.prepare('${checked}').bind(${answer}, user.id).first();\n  if (!row) return c.json({ code: 'analysis_not_found' }, 404);\n${run("'DELETE FROM market_sources WHERE analysis_id = ?'", answer)}`;
  const tables = "CREATE TABLE market_analyses (id TEXT PRIMARY KEY, owner_user_id INTEGER);\nCREATE TABLE market_sources (id INTEGER PRIMARY KEY, analysis_id TEXT);\n";
  const verdict = async (more: string): Promise<string> => {
    const now: Tree = { ...TREE, [RESEARCH]: TREE[RESEARCH]!.replace('export default research;', `research.post('/:project/answers/:answer/sources', async (c) => {\n${body}  return c.json({ ok: true });\n});\nexport default research;`), [MIGRATION]: tables + more };
    const on = { graph: (await bench.build(now, { conventions })).graph, source: blobsOf(now) };
    return (await rowTies(await traceWorkflow({ method: 'POST', path: '/api/research/10/answers/1/sources' }, on), on)).rows.find((row) => row.table === 'market_sources')!.verdict;
  };
  assert.equal(await verdict(''), 'held');
  assert.equal(await verdict('CREATE TABLE analyses (id TEXT PRIMARY KEY);\n'), 'unsettled');
  assert.equal(await verdict('CREATE TABLE other_analyses (id TEXT PRIMARY KEY);\n'), 'unsettled');
});

test('a file whose source is not there ends the trace, and nothing is said about its rows', async () => {
  const hidden = (await of('passed')).ref.blob;
  const gone = { graph, source: { readBlobs: (ids: string[], onBlob: (id: string, content: Buffer) => void) => options.source.readBlobs(ids.filter((id) => id !== hidden), onBlob) } };
  await assert.rejects(of('passed', gone), { code: 'WORKFLOW_SOURCE_MISSING' });
});

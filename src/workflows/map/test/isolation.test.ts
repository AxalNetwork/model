import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { checkClaims, isolationOf, readClaims, standingOf, traceWorkflow, type Isolation, type IsolationRow, type WorkflowTrace } from '../index.ts';
import type { Graph } from '../../../graph/index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const RESEARCH = 'cloudflare-worker/src/routes/research.ts';
const member = "  const user = await requireAuth(c);\n  const projectId = Number(c.req.param('project'));\n  if (!(await canReadProject(c.env, projectId, user))) return c.json({ code: 'project_not_found' }, 404);\n";
const route = (path: string, body: string): string => `research.post('${path}', async (c) => {\n${body}  return c.json({ ok: true });\n});\n`;
const LOOSE = 'DELETE FROM research_answers WHERE id = ?';
const BOUND = 'DELETE FROM research_answers WHERE id = ? AND project_id = ?';
const withRoutes = (...routes: string[]): Tree => ({ ...TREE, [RESEARCH]: TREE[RESEARCH]!.replace('export default research;', `${routes.join('')}export default research;`) });
const tree = withRoutes(
  route('/:project/answers/:answer/loose', `${member}  await c.env.DB.prepare('${LOOSE}').bind(c.req.param('answer')).run();\n`),
  route('/:project/answers/:answer/bound', `${member}  await c.env.DB.prepare('${BOUND}').bind(c.req.param('answer'), projectId).run();\n`),
  route('/:project/answers/:answer/open', `  await requireAuth(c);\n  await c.env.DB.prepare('${LOOSE}').bind(c.req.param('answer')).run();\n`),
  route('/:project/answers/:answer/admin', `  const user = await requireAuth(c);\n  if (user.role !== 'admin') return c.json({ code: 'admin_required' }, 403);\n  await c.env.DB.prepare('${LOOSE}').bind(c.req.param('answer')).run();\n`),
  route('/:project/answers/:answer/late', `  const user = await requireAuth(c);\n  await c.env.DB.prepare('${LOOSE}').bind(c.req.param('answer')).run();\n  if (!(await canReadProject(c.env, Number(c.req.param('project')), user))) return c.json({ code: 'project_not_found' }, 404);\n`),
  route('/:project/answers/:answer/built', `${member}  const extra = c.req.query('all') ? '' : ' AND project_id = ' + projectId;\n  await c.env.DB.prepare('DELETE FROM research_answers WHERE id = ?' + extra).bind(c.req.param('answer')).run();\n`),
);
const { graph } = await bench.build(tree, { conventions });
const look = async (path: string, on: Graph = graph, of: Tree = tree): Promise<{ trace: WorkflowTrace; isolation: Isolation }> => { const trace = await traceWorkflow({ method: 'POST', path }, { graph: on, source: blobsOf(of) }); return { trace, isolation: isolationOf(trace, on) }; };
const change = (isolation: Isolation, table: string): IsolationRow => isolation.rows.find((row) => row.table === table && row.op !== 'select')!;

test('a row chosen by its key after a check of something else is told from one that is tied to it', async () => {
  const of = async (name: string): Promise<IsolationRow> => change((await look(`/api/research/10/answers/1/${name}`)).isolation, 'research_answers');
  const loose = await of('loose');
  assert.deepEqual([loose.tie, loose.unused, loose.readFirst], ['checked-elsewhere', ['owner_user_id', 'project_id'], false]);
  assert.match(loose.question!, /chosen by id, without owner_user_id, project_id/);
  const bound = await of('bound');
  assert.deepEqual([bound.tie, bound.by, bound.question], ['tied', ['project_id'], null]);
  assert.equal((await of('open')).tie, 'not-tied');
  assert.equal((await of('admin')).tie, 'role-only');
  assert.equal((await of('late')).tie, 'not-tied', 'a check after the write protects nothing');
  assert.notEqual((await of('built')).tie, 'tied', 'text that is only added sometimes ties nothing');
});

test('the two statements do in SQLite what the report says: only one reaches the row of another project', () => {
  for (const [sql, left] of [[LOOSE, 0], [BOUND, 1]] as const) {
    const db = new DatabaseSync(':memory:');
    for (const path of Object.keys(TREE).filter((name) => name.includes('/sql/migrations/')).sort()) db.exec(TREE[path]!);
    db.exec("INSERT INTO users VALUES (3, 'founder'); INSERT INTO projects VALUES (20, 'two'); INSERT INTO research_answers VALUES (1, 20, 3, 'q', 'a');");
    // A member of project 10 asks for answer 1, which project 20 owns.
    db.prepare(sql).run(...(sql === LOOSE ? [1] : [1, 10]));
    assert.equal((db.prepare('SELECT count(*) AS n FROM research_answers').get() as { n: number }).n, left, sql);
    db.close();
  }
});

test('the sponsor journey: what the source does, what it cannot say, and which row to settle first', async () => {
  const { trace, isolation } = await look('/api/agents/queue/proposal-1/decide');
  const proposal = change(isolation, 'agent_proposals');
  // The handler read the row and compared its sponsor, so this is a question and not a fault.
  assert.deepEqual([proposal.tie, proposal.readFirst], ['checked-elsewhere', true]);
  const standing = standingOf(trace, isolation);
  assert.ok(standing.implemented.some((item) => /^authorization: refuses with 403, compares .*sponsor/.test(item.fact) && item.ref.path === 'cloudflare-worker/src/routes/agents.ts'));
  assert.ok(standing.unknownAtRuntime.some((item) => /AGENTS_ENABLED/.test(item.question)));
  assert.match(standing.unknownAtRuntime[0]!.question, /is deployed/);
  assert.deepEqual(standing.planned, []);
});

test('a plan is never told as built, and says so only for the route it names', async () => {
  const text = ['| Name | Audience | Address | Live | Backend | Status |', '| --- | --- | --- | --- | --- | --- |', '| Ask with files | founder | `/ask-files` | - | `POST /api/research/:project/ask`, `POST /api/research/:project/files` | NEW |'].join('\n');
  const claims = checkClaims(readClaims('plan.md', text), graph, Object.keys(tree));
  const { trace, isolation } = await look('/api/research/10/ask');
  const standing = standingOf(trace, isolation, claims);
  assert.deepEqual(standing.planned, [{ fact: 'the page "Ask with files" is not served', document: 'plan.md' }, { fact: 'POST /api/research/:project/files does not exist', document: 'plan.md' }]);
  assert.ok(!standing.implemented.some((item) => /files/.test(item.fact)));
  const other = await look('/api/research/10/answers/1/bound');
  assert.deepEqual(standingOf(other.trace, other.isolation, claims).planned, []);
});

test('losing the project column in one statement moves it to the top of the review', async () => {
  const before = await look('/api/research/10/answers/1/bound');
  const next = { ...tree, [RESEARCH]: tree[RESEARCH]!.replace(BOUND, LOOSE) };
  const { graph: other } = await bench.build(next, { conventions });
  const after = await look('/api/research/10/answers/1/bound', other, next);
  const id = change(after.isolation, 'research_answers').effect;
  assert.ok(!before.isolation.review.some((item) => before.isolation.rows.find((row) => row.effect === item)?.table === 'research_answers'));
  assert.equal(after.isolation.review[0], id);
});

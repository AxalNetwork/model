/** Faults that a second reader reproduced. Each test failed on the version that reader had. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { contractCases, diffTraces, routeGuards, traceWorkflow, validateTrace, type TraceCheck, type TraceDiff, type WorkflowTrace } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const W = 'cloudflare-worker/src';
const [AGENTS, RESEARCH, ACCESS] = [`${W}/routes/agents.ts`, `${W}/routes/research.ts`, `${W}/services/access.ts`];
const AGENT = { method: 'POST', path: '/api/agents/queue/proposal-1/decide' };
const ASK = { method: 'POST', path: '/api/research/10/ask' };
const SPONSOR = 'if (!sponsor) return';
const edit = (tree: Tree, path: string, from: string, to: string): Tree => { assert.ok(tree[path]!.includes(from), `${path} holds ${from}`); return { ...tree, [path]: tree[path]!.replace(from, () => to) }; };
const at = async (tree: Tree, entry: typeof ASK) => { const { graph } = await bench.build(tree, { conventions, cache: 'shared' }); return { graph, source: blobsOf(tree), trace: await traceWorkflow(entry, { graph, source: blobsOf(tree) }) }; };
const change = async (from: Tree, to: Tree, entry: typeof ASK): Promise<{ diff: TraceDiff; check: TraceCheck; trace: WorkflowTrace }> => { const [a, b] = [await at(from, entry), await at(to, entry)]; return { diff: diffTraces(a.trace, b.trace), check: await validateTrace(a.trace, b.graph, b.source), trace: b.trace }; };
const sponsor = (trace: WorkflowTrace) => trace.guards.find((guard) => guard.code === 'not_the_sponsor')!;

const LOGIN = 'const user = await requireAuth(c);';
for (const [name, code, reaches, conditional] of [
  ['nobody waits for', 'requireAuth(c); const user = { id: 1 } as any;', 'assumed', false],
  ['a catch swallows', 'const user = (await requireAuth(c).catch(() => null)) ?? ({ id: 1 } as any);', 'caught', false],
  ['only one branch runs', "const user = { id: 1 } as any;\n  if (c.req.header('x-private')) await requireAuth(c);", 'answered', true],
] as const) test(`a sign-in that ${name} does not establish who may call`, async () => {
  const { diff, trace } = await change(TREE, edit(TREE, RESEARCH, LOGIN, code), ASK);
  const guard = trace.guards.find((item) => item.status === 401)!;
  assert.deepEqual([guard.reaches, guard.conditional], [reaches, conditional]);
  assert.ok(diff.weakened.some((item) => item.startsWith('authentication 401')));
  assert.equal(routeGuards([trace])('POST', ASK.path).established, false);
});

const HELPER = edit(edit(TREE, AGENTS, 'const sponsor = row.sponsor_user_id === user.id;', 'const sponsor = mayDecide(user);'), AGENTS, 'const agents = new', "export function mayDecide(user: any): boolean { return user.role === 'admin'; }\nconst agents = new");
const LIST = edit(edit(TREE, AGENTS, SPONSOR, 'if (!DECIDERS.includes(user.role)) return'), AGENTS, 'const agents = new', "const ADMIN = 'admin';\nconst DECIDERS = [ADMIN];\nconst agents = new");
const STATEMENT = edit(edit(TREE, ACCESS, "'SELECT 1 AS yes FROM project_members WHERE project_id = ? AND user_id = ?'", 'MEMBER'), ACCESS, 'export async function', "const MEMBER = 'SELECT 1 AS yes FROM project_members WHERE project_id = ? AND user_id = ?';\nexport async function");
for (const [name, from, to, entry] of [
  ['another role in a helper', HELPER, edit(HELPER, AGENTS, "user.role === 'admin'", "user.role === 'founder'"), AGENT],
  ['a helper that always agrees', HELPER, edit(HELPER, AGENTS, "return user.role === 'admin';", "return user.role === 'admin' || true;"), AGENT],
  ['a condition that never holds', TREE, edit(TREE, AGENTS, SPONSOR, 'if (!sponsor && false) return'), AGENT],
  ['a longer list of roles', LIST, edit(LIST, AGENTS, '[ADMIN]', "[ADMIN, 'founder']"), AGENT],
  ['another value inside that list', LIST, edit(LIST, AGENTS, "ADMIN = 'admin'", "ADMIN = 'founder'"), AGENT],
  ['a wider statement in a constant', STATEMENT, edit(STATEMENT, ACCESS, "project_id = ? AND user_id = ?'", "project_id = ? OR user_id = ?'"), ASK],
] as const) test(`${name} must be read again`, async () => {
  const { diff, check } = await change(from, to, entry);
  assert.ok(diff.review.length, 'the diff asks for a review');
  assert.equal(check.status, 'stale');
});
test('an edit that decides nothing asks for no review', async () => {
  const { diff } = await change(TREE, edit(TREE, AGENTS, 'return c.json({ ok: true });', 'return c.json({ ok: true, seen: true });'), AGENT);
  assert.deepEqual([diff.weakened, diff.review], [[], []]);
});
test('another status in the error table makes the trace stale', async () => {
  const { check } = await change(TREE, edit(TREE, `${W}/util/authErrors.ts`, 'Unauthorized: 401', 'Unauthorized: 403'), ASK);
  assert.deepEqual(check.changes.map((item) => item.kind), ['constant']);
});

const BARE = edit(edit(TREE, AGENTS, "  if (!(await decideProposal(c.env, row, user, decision))) return c.json({ code: 'not_open' }, 409);\n", ''), AGENTS, "  await c.env.DB.prepare('INSERT INTO agent_events (proposal_id, actor_user_id, kind) VALUES (?, ?, ?)').bind(row.id, user.id, decision).run();\n", '');
const INSERT = "await c.env.DB.prepare('INSERT INTO agent_events (kind) VALUES (?)').bind('x').run();";
test('a writer that also ran before the guard counts from its first run', async () => {
  const twice = edit(edit(edit(BARE, AGENTS, `  ${SPONSOR}`, `  await prepareAudit(c.env);\n  ${SPONSOR}`), AGENTS, '  return c.json({ ok: true });', '  await audit(c.env);\n  return c.json({ ok: true });'), AGENTS, 'const agents = new',
    "async function audit(env: any) { await env.DB.prepare('INSERT INTO agent_events (kind) VALUES (?)').bind('x').run(); }\nasync function prepareAudit(env: any) { await audit(env); }\nconst agents = new");
  const { trace } = await at(twice, AGENT);
  assert.equal(sponsor(trace).beforeFirstWrite, false);
  assert.deepEqual(contractCases(trace).cases.find((item) => item.actor === 'no-sponsor')!.expect.noWriteTo, []);
});
test('a guard in the same loop as a write is not before it', async () => {
  const guard = "if (!sponsor) return c.json({ code: 'not_the_sponsor' }, 403);";
  const loop = edit(edit(BARE, AGENTS, `  ${guard}\n`, ''), AGENTS, '  return c.json({ ok: true });', `  for (const id of [1, 2]) {\n    void id;\n    ${guard}\n    ${INSERT}\n  }\n  return c.json({ ok: true });`);
  assert.equal(sponsor((await at(loop, AGENT)).trace).beforeFirstWrite, false);
  const after = edit(BARE, AGENTS, '  return c.json({ ok: true });', `  for (const id of [1, 2]) { void id; ${INSERT} }\n  return c.json({ ok: true });`);
  assert.equal(sponsor((await at(after, AGENT)).trace).beforeFirstWrite, true);
});
test('the role of an agent is not a permission', async () => {
  const { trace } = await at(edit(TREE, AGENTS, SPONSOR, "const agent = { role: 'x' } as any;\n  if (agent.role !== 'analyst') return"), AGENT);
  assert.deepEqual(sponsor(trace).basis, []);
  assert.ok(!contractCases(trace).cases.some((item) => item.actor === 'wrong-role'));
});

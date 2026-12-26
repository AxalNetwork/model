/** Early answers, wrappers, shared error handlers and indirect checks: what the trace may and may not claim about access. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { diffTraces, routeGuards, traceWorkflow, type WorkflowTrace } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const W = 'cloudflare-worker/src';
const DEALS = `${W}/routes/deals.ts`;
const TREE: Tree = {
  ...readTree(STUDIO),
  [`${W}/util/answers.ts`]: [
    "import { AUTH_ERROR_STATUSES } from './authErrors.ts';", 'export class DealError extends Error { code: string; status: number; constructor(code: string, status: number) { super(code); this.code = code; this.status = status; } }',
    'export function mapError(c: any, e: any) { return c.json({ code: e.message }, AUTH_ERROR_STATUSES[e.message] ?? 500); }',
    'export function failure(c: any, e: any) { if (e instanceof DealError) return c.json({ code: e.code }, e.status); return mapError(c, e); }',
    "export function silent(c: any, e: any) { return c.json({ ok: true, e: String(e) }); }", '',
  ].join('\n'),
  [DEALS]: [
    "import { Hono } from 'hono';", "import { requireAuth } from '../auth.ts';", "import { DealError, failure, silent } from '../util/answers.ts';", 'const deals = new Hono<any>();',
    "const ownRow = async (c: any, user: any) => {", "  const row = await c.env.DB.prepare('SELECT * FROM deals WHERE id = ?').bind(c.req.param('id')).first();", "  if (!row) throw new DealError('deal_not_found', 404);", "  if (Number(row.partner_id ?? 0) !== Number(user.partner_id)) throw new DealError('other_firm', 403);", '  return row;', '};',
    'const write = (run: any) => async (c: any) => {', '  try {', '    const user = await requireAuth(c);', '    const row = await ownRow(c, user);', '    return await run(c, user, row);', '  } catch (e) { return failure(c, e); }', '};',
    "deals.post('/:id/close', write(async (c: any, user: any, row: any) => {",
    "  if (row.closed_at) return c.json({ ok: true, again: true });",
    "  if (!row.ready) { await c.env.DB.prepare('INSERT INTO deal_attempts (deal_id) VALUES (?)').bind(row.id).run(); return c.json({ code: 'not_ready' }, 409); }",
    "  if (user.role !== 'partner') return c.json({ code: 'partner_only' }, 403);",
    "  await c.env.DB.prepare('UPDATE deals SET closed_at = 1 WHERE id = ?').bind(row.id).run();", '  return c.json({ ok: true });', '}));',
    "async function reopen(c: any, _user: any, row: any) { await c.env.DB.prepare('UPDATE deals SET closed_at = NULL WHERE id = ?').bind(row.id).run(); return c.json({ ok: true }); }",
    "deals.post('/:id/reopen', write(reopen));",
    "deals.post('/:id/hidden', async (c) => { try { await requireAuth(c); return c.json({ ok: true }); } catch (e) { return silent(c, e); } });",
    "deals.post('/:id/support', async (c) => { const user: any = await requireAuth(c); if (user.support_session) return c.json({ code: 'support_read_only' }, 403); return c.json({ ok: true }); });",
    "const only = async (c: any) => { const user: any = await requireAuth(c); if (user.role !== 'investor') throw new Error('Admin required'); return user; };",
    "const pass = async (c: any, user: any, id: number) => { await c.env.DB.prepare('INSERT INTO deal_passes (deal_id, user_id) VALUES (?, ?)').bind(id, user.id).run(); return { ok: true }; };",
    "const deal = (c: any): number => { const id = Number(c.req.param('id')); if (!id) throw new Error('Unauthorized'); return id; };",
    "deals.post('/:id/pass', async (c) => c.json(await pass(c, await only(c), deal(c))));",
    "deals.post('/:id/answer', async (c) => { const user = await only(c); const row = await c.env.DB.prepare('SELECT 1 FROM deal_invitations WHERE deal_id = ? AND investor_user_id = ?').bind(7, user.id).first(); if (!row) return c.json({ code: 'no_invitation' }, 404); throw new Error(`cannot answer ${user.id}`); });",
    'export default deals;', '',
  ].join('\n'),
  [`${W}/index.ts`]: readTree(STUDIO)[`${W}/index.ts`]!.replace("app.route('/api/agents', agents);", "app.route('/api/agents', agents);\napp.route('/api/deals', deals);").replace("import research", "import deals from './routes/deals.ts';\nimport research"),
};
const trace = async (name: string, tree: Tree = TREE): Promise<WorkflowTrace> => { const { graph } = await bench.build(tree, { conventions, cache: 'shared' }); return traceWorkflow({ method: 'POST', path: `/api/deals/7/${name}` }, { graph, source: blobsOf(tree) }); };
const edit = (from: string, to: string): Tree => { assert.ok(TREE[DEALS]!.includes(from)); return { ...TREE, [DEALS]: TREE[DEALS]!.replace(from, () => to) }; };
const guard = (from: WorkflowTrace, code: string) => from.guards.find((item) => item.code === code)!;
const close = await trace('close');

test('a wrapper and what it runs are one handler, in the order they run', () => {
  assert.deepEqual(close.guards.filter((item) => item.phase === 'handler').map((item) => [item.status, item.code, item.reaches, item.conditional]), [
    [401, null, 'answered', false], [404, 'deal_not_found', 'answered', false], [403, 'other_firm', 'answered', false], [409, 'not_ready', 'answered', false], [403, 'partner_only', 'answered', false]]);
  assert.deepEqual(close.transitions.map((item) => item.table).sort(), ['deal_attempts', 'deals']);
});
test('a comparison counts when the value is only written another way', () => {
  assert.deepEqual(guard(close, 'other_firm').basis.map((item) => item.kind), ['person']);
  assert.deepEqual([close.access.authentication, close.access.authorization, close.access.basis], ['shown', 'shown', ['person']]);
});
test('a write in a branch that has left does not come before what follows it', () => {
  assert.equal(guard(close, 'not_ready').beforeFirstWrite, false);
  assert.equal(guard(close, 'partner_only').beforeFirstWrite, true);
});
test('an answer before a guard is listed with the guards it skips', () => {
  const [again] = close.exits.filter((item) => item.phase === 'handler');
  assert.deepEqual([again!.condition, again!.status, again!.beforeFirstWrite, again!.skips], ['row.closed_at', 200, true, [guard(close, 'partner_only').id]]);
  assert.ok(close.access.limits.includes('1 early answer(s) come before an access guard'));
});
test('a new way out before a guard must be read, and an answer after the last guard need not', async () => {
  const first = "  if (row.closed_at) return";
  const open = diffTraces(close, await trace('close', edit(first, `  if (c.req.query('demo')) return c.json({ ok: true });\n${first}`)));
  assert.deepEqual(open.weakened, []);
  assert.deepEqual(open.review, [`${DEALS}#route:POST /:id/close can now leave when c.req.query('demo'), before authorization 403 partner_only`]);
  const last = "  await c.env.DB.prepare('UPDATE deals SET closed_at = 1";
  assert.deepEqual(diffTraces(close, await trace('close', edit(last, `  if (row.archived) return c.json({ ok: true });\n${last}`))).review, []);
});
test('a function handed to a wrapper by name is followed', async () => {
  const reopen = await trace('reopen');
  assert.deepEqual(reopen.transitions.map((item) => [item.table, item.op]), [['deals', 'update']]);
  assert.equal(guard(reopen, 'other_firm').beforeFirstWrite, true);
  assert.equal(routeGuards([reopen])('POST', '/api/deals/7/reopen').established, true);
});
test('an error handler that does not know the refusal hides it', async () => {
  const hidden = await trace('hidden');
  assert.deepEqual([hidden.guards.find((item) => item.status === 401)!.reaches, hidden.access.authentication], ['caught', 'partial']);
});
test('refusing support sessions is not proof of who may pass', async () => {
  const support = await trace('support');
  assert.deepEqual([support.access.authentication, support.access.authorization], ['shown', 'partial']);
  assert.equal(routeGuards([support])('POST', '/api/deals/7/support').established, false);
});
test('the arguments of a call run before the call', async () => {
  const pass = await trace('pass');
  assert.deepEqual(pass.guards.filter((item) => item.phase === 'handler').map((item) => [item.status, item.beforeFirstWrite]), [[401, true], [403, true], [401, true]]);
});
test('a refusal rests on the row it reads, not on the role an earlier helper asked for', async () => {
  const answer = await trace('answer');
  assert.deepEqual(guard(answer, 'no_invitation').basis.map((item) => item.kind), ['person']);
  assert.ok(answer.unknowns.some((item) => item.what === 'a thrown error whose status is not known'));
});

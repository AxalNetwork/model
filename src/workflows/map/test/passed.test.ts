/** Checks whose comparison is only known from what the callers pass: own records, handed-over gates and role helpers. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { analyseWorkflow, traceWorkflow, type WorkflowTrace } from '../index.ts';
import { gradeAccess } from '../score.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const W = 'cloudflare-worker/src';
const CARDS = `${W}/routes/cards.ts`;
const TREE: Tree = {
  ...readTree(STUDIO),
  [`${W}/util/gates.ts`]: [
    'const role = (u: any) => String(u.role).toLowerCase();',
    "export function isAdmin(u: any) { return role(u) === 'admin'; }",
    "export const canWrite = (p: any, user: any) => user.role === 'admin' || p.founder_id === user.id;",
    'export const anyone = (p: any, _user: any) => p.open === 1;',
    "export async function myPartner(env: any, user: any) { return env.DB.prepare('SELECT * FROM partners WHERE id = ?').bind(user.partner_id).first(); }",
    "export async function somePartner(env: any, name: string) { return env.DB.prepare('SELECT * FROM partners WHERE name = ?').bind(name).first(); }", '',
  ].join('\n'),
  [CARDS]: [
    "import { Hono } from 'hono';", "import { requireAuth } from '../auth.ts';", "import { anyone, canWrite, isAdmin, myPartner, somePartner } from '../util/gates.ts';", 'const cards = new Hono<any>();',
    'class CardError extends Error { status: number; constructor(code: string, status: number) { super(code); this.status = status; } }',
    'async function scope(c: any, id: number, gate: (p: any, user: any) => boolean) {', '  const user = await requireAuth(c);', "  const project = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first();", "  if (!gate(project, user)) return c.json({ code: 'gate' }, 403);", '  return { user, project };', '}',
    'async function child(env: any, partnerId: number, id: number) {', "  const row = await env.DB.prepare('SELECT * FROM cards WHERE id = ?').bind(id).first();", "  if (!row || Number(row.partner_id) !== Number(partnerId)) throw new CardError('other_partner', 404);", '  return row;', '}',
    "cards.post('/:id/gate', async (c) => { const got = await scope(c, 1, canWrite); if (got instanceof Response) return got; return c.json({ ok: true }); });",
    "cards.post('/:id/child', async (c) => { const user = await requireAuth(c); const partner = await myPartner(c.env, user); return c.json(await child(c.env, partner.id, 1)); });",
    'async function acting(c: any) { const user = await requireAuth(c); const partner = await myPartner(c.env, user); return { user, partnerId: Number(partner.id) }; }',
    "cards.post('/:id/acting', async (c) => { const { partnerId } = await acting(c); return c.json(await child(c.env, partnerId, 1)); });",
    "cards.post('/:id/own', async (c) => { const user = await requireAuth(c); const m = await myPartner(c.env, user); const row = await c.env.DB.prepare('SELECT * FROM cards WHERE id = ? AND partner_id = ?').bind(1, m.id).first(); if (!row) return c.json({ code: 'not_mine' }, 404); return c.json(row); });",
    "cards.post('/:id/admin', async (c) => { const user = await requireAuth(c); if (!isAdmin(user)) return c.json({ code: 'admin_only' }, 403); return c.json({ ok: true }); });",
    "cards.post('/:id/some', async (c) => { const user = await requireAuth(c); const ids = [1, 2]; if (ids.some(() => !isAdmin(user))) return c.json({ code: 'admin_some' }, 403); return c.json({ ok: true }); });",
    'export default cards;', '',
  ].join('\n'),
  [`${W}/index.ts`]: readTree(STUDIO)[`${W}/index.ts`]!.replace("app.route('/api/agents', agents);", "app.route('/api/agents', agents);\napp.route('/api/cards', cards);").replace('import research', "import cards from './routes/cards.ts';\nimport research"),
};
const trace = async (name: string, from = '', to = '', path = CARDS): Promise<WorkflowTrace> => {
  assert.ok(TREE[path]!.includes(from));
  const tree = from ? { ...TREE, [path]: TREE[path]!.replace(from, () => to) } : TREE;
  const { graph } = await bench.build(tree, { conventions, cache: 'shared' });
  return traceWorkflow({ method: 'POST', path: `/api/cards/7/${name}` }, { graph, source: blobsOf(tree) });
};
const kinds = (from: WorkflowTrace, code: string): string[] => { const found = from.guards.find((item) => item.code === code); assert.ok(found, code); return [...new Set(found.basis.map((item) => item.kind))].sort(); };

test('a check handed over as a parameter is read at every place that hands one over', async () => {
  const shown = await trace('gate');
  assert.deepEqual(kinds(shown, 'gate'), ['person', 'role']);
  assert.ok(shown.guards.find((item) => item.code === 'gate')!.restsOn.includes(`${W}/util/gates.ts#canWrite`));
  assert.deepEqual(kinds(await trace('gate', 'scope(c, 1, canWrite)', 'scope(c, 1, anyone)'), 'gate'), []);
  assert.deepEqual(kinds(await trace('gate', 'return got; return', 'return got; const more = await scope(c, 2, anyone); if (more instanceof Response) return more; return'), 'gate'), [], 'one caller that checks nothing is enough to lose the claim');
  assert.deepEqual(kinds(await trace('gate', 'scope(c, 1, canWrite)', 'scope(c, 1, (c as any).gate)'), 'gate'), []);
});
test('a holder compared with a parameter counts only when each caller passes its own record', async () => {
  assert.deepEqual(kinds(await trace('child'), 'other_partner'), ['person']);
  assert.deepEqual(kinds(await trace('child', 'child(c.env, partner.id, 1)', "child(c.env, Number(c.req.query('partner')), 1)"), 'other_partner'), []);
  assert.deepEqual(kinds(await trace('child', 'const partner = await myPartner(c.env, user); return c', "const partner = await somePartner(c.env, 'x'); return c"), 'other_partner'), []);
});
test('an own record that another function hands on is still the own record', async () => {
  assert.deepEqual(kinds(await trace('acting'), 'other_partner'), ['person']);
});
test("a row found by the asker's own record belongs to the asker, and one found by a value from the request does not", async () => {
  assert.deepEqual(kinds(await trace('own'), 'not_mine'), ['person']);
  assert.deepEqual(kinds(await trace('own', '.bind(1, m.id)', ".bind(1, c.req.query('partner'))"), 'not_mine'), []);
});
test('a role read through a helper is a role only when the helper gives one', async () => {
  assert.deepEqual(kinds(await trace('admin'), 'admin_only'), ['role']);
  assert.deepEqual(kinds(await trace('some'), 'admin_some'), ['role']);
  assert.deepEqual(kinds(await trace('admin', 'String(u.role)', 'String(u.nickname)', `${W}/util/gates.ts`), 'admin_only'), []);
});
test('an analysis is graded by the guards it claims, and a check stated too firmly is counted apart', async () => {
  const shown = await trace('admin');
  const labels = { session: { state: 'checked' }, role: { state: 'partial' }, project: { state: 'not_checked' } } as const;
  const whole = gradeAccess(shown, analyseWorkflow(shown, { overlap: null }), labels);
  assert.deepEqual([whole.score.found, whole.score.extras, whole.overclaimed], [2, ['role checked'], ['role']]);
  const silent = gradeAccess(shown, { claims: [] }, labels);
  assert.deepEqual([silent.score.found, silent.score.missed, silent.overclaimed], [1, ['session checked', 'role partial'], []]);
});
test('a sign-in check that middleware makes for some requests does not hide the one that every request meets', async () => {
  const guard = "cards.use('*', async (c, next) => { if (c.req.header('x-preview')) await requireAuth(c); await next(); });\ncards.post('/:id/admin'";
  const both = await trace('admin', "cards.post('/:id/admin'", guard);
  assert.equal(both.access.authentication, 'shown');
  const handler = both.guards.find((item) => item.status === 401)!;
  assert.deepEqual([handler.phase, handler.conditional, handler.reaches], ['handler', false, 'answered']);
  const some = await trace('admin', "cards.post('/:id/admin', async (c) => { const user = await requireAuth(c);", `${guard}, async (c) => { const user: any = c.req.query('x') ? await requireAuth(c) : {};`);
  assert.equal(some.access.authentication, 'partial');
});
test('a quota that counts what the account has used is not a right to the record', async () => {
  const quota = await trace('own', "return c.json({ code: 'not_mine' }, 404)", "return c.json({ code: 'not_mine' }, 402)");
  assert.deepEqual(kinds(quota, 'not_mine'), []);
});

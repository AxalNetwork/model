/** What a helper's answer proves, which roles a gate names, and when a key of the record itself stops a second write. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { rowOf } from '../coverage.ts';
import { diffTraces, traceWorkflow, type WorkflowTrace } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const W = 'cloudflare-worker/src';
const SEATS = `${W}/routes/seats.ts`;
const SQL = 'cloudflare-worker/sql/migrations/090_seats.sql';
const TREE: Tree = {
  ...readTree(STUDIO),
  [SQL]: 'CREATE TABLE seats (id INTEGER PRIMARY KEY, uid TEXT, project_id INTEGER NOT NULL, user_id INTEGER NOT NULL, note TEXT, UNIQUE (project_id, user_id));\n',
  [SEATS]: [
    "import { Hono } from 'hono';", "import { requireAuth } from '../auth.ts';", 'const seats = new Hono<any>();',
    "const FROM = 'FROM seats s WHERE s.id = ?';",
    'async function load(env: any, user: any, id: number) {', '  const row = await env.DB.prepare(`SELECT s.* ${FROM}`).bind(id).first();', "  if (!row) return 'notfound';", "  if (Number(row.user_id) !== Number(user.id)) return 'forbidden';", '  return row;', '}',
    'async function requireRole(c: any, ...roles: string[]) {', '  const user = await requireAuth(c);', "  if (!roles.includes(user.role)) throw new Error('Forbidden');", '  return user;', '}',
    "seats.post('/:id/word', async (c) => { const user = await requireAuth(c); const row = await load(c.env, user, 1); if (row === 'notfound') return c.json({ code: 'no_seat' }, 404); if (row === 'forbidden') return c.json({ code: 'not_yours' }, 403); return c.json({ ok: true }); });",
    "seats.post('/:id/role', async (c) => { const user = await requireRole(c, 'founder'); return c.json({ id: user.id }); });",
    "seats.post('/:id/join', async (c) => { const user = await requireAuth(c); await c.env.DB.prepare('INSERT INTO seats (project_id, user_id) VALUES (?, ?)').bind(1, user.id).run(); return c.json({ ok: true }); });",
    "const safe = (fn: any) => async (c: any) => { try { return await fn(c); } catch (e) { if (!e) { return c.json({ code: 'none' }, 500); } return c.json({ code: 'failed' }, 500); } };",
    "seats.post('/:id/safe', safe(async (c: any) => { const user = await requireAuth(c); await c.env.DB.prepare('INSERT INTO seats (project_id, user_id) VALUES (?, ?)').bind(1, user.id).run(); return c.json({ ok: true }); }));",
    "const relay = (c: any) => seats.fetch(new Request('https://x.invalid/'), c.env);", "seats.post('/:id/relay', (c) => relay(c));",
    'export default seats;', '',
  ].join('\n'),
  [`${W}/util/authErrors.ts`]: readTree(STUDIO)[`${W}/util/authErrors.ts`]!.replace("'Admin required': 403,", "'Admin required': 403,\n  Forbidden: 403,"),
  [`${W}/index.ts`]: readTree(STUDIO)[`${W}/index.ts`]!.replace("app.route('/api/agents', agents);", "app.route('/api/agents', agents);\napp.route('/api/seats', seats);").replace('import research', "import seats from './routes/seats.ts';\nimport research"),
};
const trace = async (name: string, from = '', to = '', path = SEATS): Promise<WorkflowTrace> => {
  assert.ok(TREE[path]!.includes(from), from);
  const tree = from ? { ...TREE, [path]: TREE[path]!.replace(from, () => to) } : TREE;
  const { graph } = await bench.build(tree, { conventions, cache: 'shared' });
  return traceWorkflow({ method: 'POST', path: `/api/seats/7/${name}` }, { graph, source: blobsOf(tree) });
};
const kinds = (from: WorkflowTrace, code: string): string[] => { const found = from.guards.find((item) => item.code === code); assert.ok(found, code); return [...new Set(found.basis.map((item) => item.kind))].sort(); };

test('a refusal on a word rests on what the helper tested before it gave that word, and on nothing later', async () => {
  const shown = await trace('word');
  assert.deepEqual(kinds(shown, 'no_seat'), [], 'the row was only looked up');
  assert.deepEqual(kinds(shown, 'not_yours'), ['person']);
  const swapped = await trace('word', "if (!row) return 'notfound';\n  if (Number(row.user_id) !== Number(user.id)) return 'forbidden';", "if (!row) return 'notfound';\n  if (row.note) return 'forbidden';");
  assert.deepEqual(kinds(swapped, 'not_yours'), []);
});

test('the roles that a gate lets pass are named only when they are written at the call', async () => {
  const allows = (from: WorkflowTrace): string[] | undefined => from.guards.find((item) => item.allows)?.allows;
  const one = await trace('role');
  assert.deepEqual(allows(one), ['founder']);
  assert.equal(allows(await trace('role', "requireRole(c, 'founder')", "requireRole(c, (c as any).role)")), undefined);
  const two = await trace('role', "requireRole(c, 'founder')", "requireRole(c, 'founder', 'partner')");
  assert.ok(diffTraces(one, two).weakened.some((text) => /also lets partner pass/.test(text)));
  const back = diffTraces(two, one);
  assert.deepEqual([back.weakened, back.review.some((text) => /now names founder, before founder, partner/.test(text))], [[], true]);
});

test('one row for each person is a replay answer of its own, and never a proven key', async () => {
  assert.equal((await trace('join')).idempotency.status, 'one-row');
  assert.notEqual((await trace('join', ', UNIQUE (project_id, user_id)', '', SQL)).idempotency.status, 'one-row');
  assert.notEqual((await trace('join', ', UNIQUE (project_id, user_id)', ', UNIQUE (uid)', SQL)).idempotency.status, 'one-row', 'an id that the server makes stops nothing');
  assert.notEqual((await trace('join', 'VALUES (?, ?)', 'VALUES (?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET note = excluded.note')).idempotency.status, 'one-row', 'an upsert writes again');
});

test('behind a catch that always answers, a refusal ends the request though its status is not certain', async () => {
  const session = (from: WorkflowTrace) => { const found = from.guards.find((item) => item.kind === 'authentication' && item.phase === 'handler')!; return [found.reaches, found.stops ?? false]; };
  const shown = await trace('safe');
  assert.deepEqual(session(shown), ['caught', true]);
  assert.equal(shown.access.authentication, 'partial', 'the trace itself claims no more than before');
  assert.deepEqual([rowOf(shown, []).authentication, rowOf(shown, []).state], ['shown', 'no-browser-caller']);
  const open = await trace('safe', " return c.json({ code: 'failed' }, 500); }", ' } return fn({ ...c, env: c.env });');
  assert.deepEqual(session(open), ['caught', false]);
  assert.equal(rowOf(open, []).authentication, 'partial');
  assert.ok(diffTraces(shown, open).weakened.some((text) => /may no longer end the request/.test(text)));
});

test('a request that is handed to another router is an unknown, and never a route without checks', async () => {
  const shown = await trace('relay');
  assert.ok(shown.unknowns.some((item) => /another router/.test(item.what)));
  assert.ok(shown.access.limits.some((item) => /another router/.test(item)));
  assert.ok(!(await trace('role')).unknowns.some((item) => /another router/.test(item.what)));
});

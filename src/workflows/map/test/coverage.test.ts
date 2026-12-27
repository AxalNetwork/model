/** Every route in one table, the parts of the platform, and what documents claim beside what is served. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { checkClaims, coverRoutes, domainOf, joinCoverage, platformSurface, readClaims, renderClaims, renderCoverage, routeAccess, summarizeCoverage, traceWorkflow, type RouteRow } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const W = 'cloudflare-worker/src';
const base = readTree(STUDIO);
const TREE: Tree = {
  ...base,
  [`${W}/routes/states.ts`]: [
    "import { Hono } from 'hono';", "import { requireAuth } from '../auth.ts';", 'const states = new Hono<any>();',
    "states.post('/later', (c) => c.json({ code: 'not_wired_yet' }, 501));", "states.post('/gone', (c) => c.json({ code: 'moved' }, 410));",
    "states.post('/off', async (c) => { if (!tourEnabled(c.env)) return c.json({ code: 'tour_off' }, 404); await requireAuth(c); return c.json({ ok: true }); });",
    "states.post('/open', async (c) => { await c.env.DB.prepare('INSERT INTO visits (page) VALUES (?)').bind('x').run(); return c.json({ ok: true }); });",
    "const tourEnabled = (env: any) => env.TOUR_ENABLED === 'true';", 'export default states;', '',
  ].join('\n'),
  [`${W}/index.ts`]: base[`${W}/index.ts`]!.replace("app.route('/api/agents', agents);", "app.route('/api/agents', agents);\napp.route('/api/deals', states);").replace('import research', "import states from './routes/states.ts';\nimport research"),
  'frontend/src/Pages.jsx': [
    "import { Routes, Route, Navigate } from 'react-router-dom';", "import CasePage from './Case';", "import NotFoundPage from './NotFoundPage';", 'export default function Pages() {', '  return (<Routes>',
    '    <Route path="/case" element={<CasePage />} />', '    <Route path="/case/:id" element={<CasePage />} />', '    <Route path="/old" element={<Navigate to="/case" replace />} />',
    '    <Route path="/desk/*" element={<NotFoundPage />} />', '    <Route path="/:handle" element={<CasePage />} />', '  </Routes>);', '}', '',
  ].join('\n'),
  'frontend/src/Case.jsx': 'export default function CasePage() { return null; }\n', 'frontend/src/NotFoundPage.jsx': 'export default function NotFoundPage() { return null; }\n',
};
const { graph } = await bench.build(TREE, { conventions, cache: 'shared' });
const options = { graph, source: blobsOf(TREE), app: `${W}/index.ts#app` };
const whole = await coverRoutes(options);
const row = (path: string): RouteRow => { const found = whole.rows.find((item) => item.path === path); assert.ok(found, path); return found; };

test('a declared route is not taken for a built one', () => {
  assert.deepEqual(['later', 'gone', 'off', 'open'].map((name) => row(`/api/deals/${name}`).state), ['not-built', 'retired', 'switched', 'no-browser-caller']);
  assert.deepEqual([row('/api/deals/later').by!.status, row('/api/deals/off').by!.code], [501, 'tour_off']);
});

test('a route with no check that was found is counted, and named only when somebody asks for the list', () => {
  const summary = summarizeCoverage(whole);
  assert.ok(summary.open.some((item) => item.path === '/api/deals/open'));
  assert.ok(!summary.open.some((item) => item.path === '/api/deals/off'));
  const report = { summary, surface: platformSurface(graph), requests: graph.unresolved('requests') };
  assert.doesNotMatch(renderCoverage(whole, report), /POST \/api\/deals\/open/);
  assert.match(renderCoverage(whole, report, { lists: true }), /POST \/api\/deals\/open/);
  assert.equal(summary.domains.reduce((sum, item) => sum + item.routes, 0), whole.rows.length, 'each route has one part of the platform');
});

test('parts join to the whole, and parts of different graphs, a missing part or a repeated one are refused', async () => {
  const parts = await Promise.all([0, 1, 2].map((part) => coverRoutes({ ...options, part, of: 3 })));
  assert.deepEqual(joinCoverage([parts[2]!, parts[0]!, parts[1]!]).rows, joinCoverage([whole]).rows);
  assert.throws(() => joinCoverage([parts[0]!, { ...parts[1]!, graphDigest: 'sha256:other' }, parts[2]!]), { code: 'COVERAGE_MIXED' });
  assert.throws(() => joinCoverage([parts[0]!, parts[0]!, parts[2]!]), { code: 'COVERAGE_INCOMPLETE' });
  assert.throws(() => joinCoverage([parts[0]!, parts[1]!]), { code: 'COVERAGE_INCOMPLETE' });
});

test('a path belongs to one part of the platform, and an unknown one is not guessed', () => {
  assert.equal(domainOf('/api/deals/1'), row('/api/deals/open').domain);
  assert.equal(domainOf('/api/zzz-nobody-placed-this'), 'unplaced');
});

test('the planner hears that a route is only declared, and what the present code refuses', async () => {
  const later = await traceWorkflow({ method: 'POST', path: '/api/deals/later' }, options);
  const review = await traceWorkflow({ method: 'POST', path: '/api/reviews/case-1/decision' }, options);
  const access = routeAccess([later, review]);
  assert.deepEqual([access('POST', '/api/deals/later').built, access('POST', '/api/reviews/case-1/decision').built], [false, true]);
  const refusals = access('POST', '/api/reviews/case-1/decision').refusals;
  assert.ok(refusals.some((item) => item.who === 'anonymous' && item.status === 401));
  assert.ok(refusals.some((item) => item.code === 'support_read_only' && item.who === 'support-session'));
  assert.deepEqual(access('POST', '/api/never/traced').refusals, []);
});

test('a document is read for its claims, and the source decides', () => {
  const line = (name: string, addresses: string, status: string, backend = '—'): string => `| ${name} | founder | ${addresses} | live | ${backend} | ${status} | Anything may stand here, also \`/not/an/address\`. |`;
  const verdict = (addresses: string, status: string) => checkClaims(readClaims('a.md', line('X', addresses, status)), graph, Object.keys(TREE))[0]!.verdict;
  assert.deepEqual([
    verdict('`/case`', 'CURRENT'), verdict('`/case`, `/case/:uid`', 'NEW'), verdict('`/case`, `/desk/one`', 'UPGRADE'), verdict('`/desk/one`', 'CURRENT'),
    verdict('`/desk/one`', 'NEW'), verdict('`/case`', 'RETIRED'), verdict('`/old`', 'RETIRED'), verdict('`/desk`', 'CURRENT'), verdict('a menu', 'CURRENT'), verdict('`/case`', 'SOMEDAY'),
  ], ['agrees', 'built-since', 'partly-served', 'not-served', 'planned', 'still-served', 'agrees', 'not-settled', 'not-settled', 'not-settled']);
  const [checked] = checkClaims(readClaims('a.md', `${line('X', '`/case`', 'UPGRADE', '{backend}')}\n\nbackend:\n- \`research.ts\` (reads)\n- \`gone.ts\`\n- \`POST /api/deals/open\`\n- \`GET /api/deals/none\`\n`), graph, Object.keys(TREE));
  assert.deepEqual([checked!.missingFiles, checked!.missingRequests], [['gone.ts'], ['GET /api/deals/none']]);
  assert.match(renderClaims([checked!], 'c'), /`gone\.ts`/);
});

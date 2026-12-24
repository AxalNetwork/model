import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AxalError, openDatabase } from '#shared';
import { matchPath } from '../compose.ts';
import { EDGE_SELECT } from '../store.ts';
import { clock, Workbench, type Tree } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());

const APP = 'cloudflare-worker/src/index.ts';
/** A small repository with the shapes StudioOS uses. All text is written for this test. */
const REPO: Tree = {
  'scripts/build-route-registry.mjs': 'export const x = 1;\n',
  'scripts/build-api-index.mjs': 'export const x = 1;\n',
  'frontend/vite.config.js': "export default { resolve: { alias: { '@assets': '../attached_assets' } } };\n",
  'attached_assets/logo.js': 'export const logo = 1;\n',
  [APP]: "import { Hono } from 'hono';\nimport deals from './routes/deals';\nimport { ROUTE_MODULES } from './routes/_registry';\nconst app = new Hono();\napp.route('/api/deals', deals);\nregister(app, ROUTE_MODULES);\nexport class AgentTask {}\nexport default app;\n",
  'cloudflare-worker/src/routes/deals.ts': "import { Hono } from 'hono';\nimport { requireAuth } from '../auth';\nimport { loadDeal } from '../services/deals';\nconst r = new Hono<{ Bindings: Env }>();\nr.get('/:id', async (c) => { await requireAuth(c); return c.json(await loadDeal(c.env.DB, c.req.param('id'))); });\nr.get('/views/list', requireAuth);\nexport default r;\n",
  'cloudflare-worker/src/routes/notes.ts': "import { Hono } from 'hono';\nconst notes = new Hono();\nnotes.post('/', (c) => c.env.DB.prepare('INSERT INTO notes (body) VALUES (?)').run());\nexport const mount = { path: '/api/notes', router: notes };\n",
  'cloudflare-worker/src/auth.ts': 'export async function requireAuth(c: any) { return c; }\n',
  'cloudflare-worker/src/services/index.ts': "export * from './deals';\n",
  'cloudflare-worker/src/services/deals.ts': "// D20 explains this read.\nexport async function loadDeal(db: any, id: string) { return db.prepare('SELECT * FROM deals WHERE id = ?').bind(id).first(); }\nexport const helper = () => 1;\n",
  'cloudflare-worker/src/services/other.ts': "import { loadDeal as load } from './index';\nexport const helper = () => 2;\nexport const run = (db: any) => load(db, '1');\n",
  'cloudflare-worker/sql/migrations/002_deals.sql': 'CREATE TABLE deals (id TEXT PRIMARY KEY);\n',
  'cloudflare-worker/sql/migrations/010_deals_note.sql': 'ALTER TABLE deals ADD COLUMN note TEXT;\n',
  'cloudflare-worker/sql/migrations/202601010101_notes.sql': 'CREATE TABLE notes (body TEXT);\nCREATE INDEX idx_notes ON notes (body);\n',
  'cloudflare-worker/test/deals.test.ts': "import { readFileSync } from 'node:fs';\nimport { loadDeal } from '../src/services/deals.ts';\nconst sql = readFileSync(new URL('../sql/migrations/002_deals.sql', import.meta.url), 'utf8');\ntest('x', () => { loadDeal(sql, '1'); });\n",
  'frontend/src/lib/api.js': "export * from './apiModules.generated.js';\nconst BASE = '/api';\nexport async function request(path, options = {}) { return fetch(`${BASE}${path}`, options); }\n",
  'frontend/src/lib/api/deals.js': "import { request } from '../api.js';\nexport const dealsApi = {\n  one: (id) => request(`/deals/${id}`),\n  save: (id) => request(`/deals/${id}`, { method: 'PUT' }),\n  dev: () => request('/dev-only'),\n};\n",
  'frontend/src/lib/api/notes.js': "import { request } from '../api.js';\nexport const addNote = (body) => request('/notes', { method: 'POST', body });\n",
  'frontend/src/pages/Deal.jsx': "import { dealsApi, addNote } from '../lib/api.js';\nimport { logo } from '@assets/logo.js';\nimport missing from './Gone.jsx';\nexport function Deal() { dealsApi.one(1); addNote(logo); return <Panel />; }\nfunction Panel() { return missing; }\n",
  'backend/app/__init__.py': '',
  'backend/app/routes.py': "from fastapi import APIRouter\nrouter = APIRouter(prefix='/dev-only')\n@router.get('')\ndef dev():\n    return 1\n",
  'backend/app/main.py': "from fastapi import FastAPI\nfrom app import routes\napp = FastAPI()\napp.include_router(routes.router, prefix='/api')\n",
  'wrangler.toml': `name = "studio"\nmain = "${APP}"\n[[d1_databases]]\nbinding = "DB"\n[[workflows]]\nbinding = "AGENT_TASK"\nclass_name = "AgentTask"\n`,
  'documentation/architecture/DECISIONS.md': '# Log\n## D10 — Old\nReads live in `services/deals.ts`.\n## D20 — New\nSupersedes D10. See `cloudflare-worker/src/services/deals.ts` and `cloudflare-worker/src/gone.ts`.\n',
};
const id = (path: string, name: string): string => `${path}#${name}`;
const SERVICE = 'cloudflare-worker/src/services/deals.ts';
const base = await bench.build(REPO, { cache: 'shared' });

test('a definition has an id, a status and an exact place at one commit', () => {
  const found = base.graph.definition({ name: 'loadDeal' });
  assert.equal(found.outcome, 'found');
  assert.equal(found.results[0]!.id, id(SERVICE, 'loadDeal'));
  assert.deepEqual([found.results[0]!.ref.startLine, found.results[0]!.ref.commit, found.results[0]!.status], [2, base.info.commit, 'production']);
});

test('same-name symbols are ambiguous until a path is given', () => {
  assert.equal(base.graph.definition({ name: 'helper' }).outcome, 'ambiguous');
  assert.equal(base.graph.definition({ name: 'helper', path: SERVICE }).outcome, 'found');
});

test('one declaration is one node', () => {
  const db = openDatabase(base.path, { clock, readOnly: true });
  assert.deepEqual(db.all('SELECT p.text, name, l1 FROM nodes n JOIN names p ON p.id = n.path GROUP BY n.path, name, b1, b2, kind HAVING count(*) > 1'), []);
  db.close();
});

test('a definition that only exists in development code says so instead of answering', () => {
  const hidden = base.graph.definition({ name: 'dev', kind: 'function' });
  assert.equal(hidden.outcome, 'not-found');
  assert.match(hidden.gaps[0]!.reason, /do not ship/);
  assert.equal(base.graph.definition({ name: 'dev', includeNonProduction: true }).results[0]!.status, 'development-only');
});

test('callers are found through aliases and barrels, and test callers are kept apart by path', () => {
  assert.deepEqual(base.graph.callers(id(SERVICE, 'loadDeal')).results.map((edge) => edge.from), [id('cloudflare-worker/src/routes/deals.ts', 'route:GET /:id'), id('cloudflare-worker/src/services/other.ts', 'run'), 'cloudflare-worker/test/deals.test.ts']);
});

test('routes resolve through written mounts and through the absent generated registry', () => {
  const written = base.graph.route('GET', '/api/deals/7').results[0]!;
  assert.equal(written.route.name, 'GET /:id');
  assert.equal(written.mounts[0]!.ref.path, APP);
  const self = base.graph.route('POST', '/api/notes').results[0]!;
  assert.equal(self.route.ref.path, 'cloudflare-worker/src/routes/notes.ts');
  assert.match(self.mounts[0]!.reason!, /build-route-registry/);
  const wrong = base.graph.route('DELETE', '/api/deals/7');
  assert.equal(wrong.outcome, 'not-found');
  assert.match(wrong.gaps[0]!.reason, /answers GET only/);
});

test('frontend requests reach Worker routes and never the FastAPI development app', () => {
  const requests = new Map(base.graph.references(id('frontend/src/lib/api.js', 'request')).results.map((edge) => [edge.from, edge]));
  assert.equal(requests.size, 4);
  assert.deepEqual(base.graph.route('GET', '/api/deals/7').results[0]!.callers.map((edge) => edge.from), [id('frontend/src/lib/api/deals.js', 'dealsApi.one')]);
  assert.deepEqual(base.graph.route('POST', '/api/notes').results[0]!.callers.map((edge) => edge.from), [id('frontend/src/lib/api/notes.js', 'addNote')]);
  const dev = base.graph.route('GET', '/api/dev-only').results[0]!;
  assert.equal(dev.route.status, 'development-only');
  assert.deepEqual(dev.callers, []);
});

test('a request helper takes its method from where it says, and a body is never read as options', async () => {
  const tree: Tree = { ...REPO,
    'cloudflare-worker/src/routes/deals.ts': "import { Hono } from 'hono';\nconst r = new Hono();\nr.get('/:id', h); r.patch('/:id', h); r.put('/:id', h); r.post('/:id', h); r.delete('/:id', h);\nexport default r;\n",
    'frontend/src/lib/api/deals.js': [
      "import { request } from '../api.js';",
      "const write = (path, body, method = 'PATCH') => { const { t, ...rest } = body; return request(path, { method, body: rest }); };",
      "const options = (path, { method = 'GET', body } = {}) => request(path, { method, body });",
      "const odd = (path, { method = 'PUT' } = {}) => request(path, { method });",
      "const through = (path, init) => request(path, init);",
      "const removed = (path) => write(path, {}, 'DELETE');",
      "const unclear = (path, body) => request(path, { method: pick(), body });",
      "const spread = (path, body, headers) => request(path, { method: 'POST', body, ...(headers ? { headers } : {}) });",
      "const open = (path, extra) => request(path, { method: 'POST', ...extra });",
      "export const api = {",
      "  byDefault: (id) => write(`/deals/${id}`, { a: 1 }),", "  given: (id) => write(`/deals/${id}`, { a: 1 }, 'PUT'),", "  asked: (id, m) => write(`/deals/${id}`, {}, m),",
      "  read: (id) => options(`/deals/${id}`),", "  post: (id) => options(`/deals/${id}`, { method: 'POST' }),", "  odd: (id) => odd(`/deals/${id}`, {}),",
      "  through: (id) => through(`/deals/${id}`, { method: 'POST' }),", "  removed: (id) => removed(`/deals/${id}`),", "  unclear: (id) => unclear(`/deals/${id}`, { a: 1 }),", "  spread: (id) => spread(`/deals/${id}`, { a: 1 }),", "  open: (id) => open(`/deals/${id}`, { b: 1 }),", "};", ""].join('\n') };
  const { path } = await bench.build(tree);
  const db = openDatabase(path, { clock, readOnly: true });
  const rows = db.all(`${EDGE_SELECT} ORDER BY 7, 8, 10`).filter((row) => /^(?:[A-Z]+|\?) \/api\/deals/.test(String(row['label'])) && String(row['path']).endsWith('api/deals.js'));
  db.close();
  assert.deepEqual(rows.map((row) => String(row['label']).split(' ')[0]), ['PATCH', 'PUT', '?', 'GET', 'POST', '?', 'POST', 'DELETE', '?', 'POST', '?']);
});

test('unresolved edges are rows with a reason, not guesses and not silence', () => {
  const db = openDatabase(base.path, { clock, readOnly: true });
  const rows = db.all(`${EDGE_SELECT} WHERE e.resolution = 2 ORDER BY 7, 8, 1`).map((row) => `${row['path']}:${row['l1']} ${row['label']}: ${row['reason']}`);
  db.close();
  assert.deepEqual(rows, [
    'documentation/architecture/DECISIONS.md:5 cloudflare-worker/src/gone.ts: no such file at this commit',
    'frontend/src/lib/api/deals.js:4 PUT /api/deals/${}: the path exists but not for this method',
    'frontend/src/lib/api/deals.js:5 GET /api/dev-only: no route at this commit matches',
    'frontend/src/pages/Deal.jsx:3 ./Gone.jsx: no such file at this commit',
    'frontend/src/pages/Deal.jsx:5 missing: no such file at this commit',
    `${APP}:6 ROUTE_MODULES: exported by a generated module (scripts/build-route-registry.mjs)`,
  ].sort((a, b) => (a.split(':')[0]! < b.split(':')[0]! ? -1 : a.split(':')[0]! > b.split(':')[0]! ? 1 : 0)));
});

test('table history is in migration order and then lists readers and writers', () => {
  assert.deepEqual(base.graph.tableHistory('deals').results.map((edge) => [edge.kind, edge.ref.path.split('/').at(-1)]), [['creates', '002_deals.sql'], ['alters', '010_deals_note.sql'], ['reads', 'deals.ts']]);
  assert.equal(base.graph.tableHistory('nothing').outcome, 'not-found');
});

test('a changed file reaches importers, readers of its tables, and the tests that cover it', () => {
  const impact = base.graph.impactedFiles([SERVICE], 1).results.map((file) => file.path);
  assert.deepEqual(impact, [SERVICE, 'cloudflare-worker/src/routes/deals.ts', 'cloudflare-worker/src/services/index.ts', 'cloudflare-worker/src/services/other.ts', 'cloudflare-worker/test/deals.test.ts']);
  assert.ok(base.graph.impactedFiles(['cloudflare-worker/sql/migrations/002_deals.sql'], 1).results.some((file) => file.path === SERVICE && file.via[0]!.edge === 'reads'));
  assert.ok(base.graph.impactedFiles(['cloudflare-worker/src/routes/deals.ts'], 1).results.some((file) => file.path === 'frontend/src/lib/api/deals.js'));
  assert.deepEqual(base.graph.applicableTests([SERVICE]).results.map((item) => [item.path, item.relation]), [['cloudflare-worker/test/deals.test.ts', 'direct']]);
  assert.deepEqual(base.graph.applicableTests(['cloudflare-worker/sql/migrations/002_deals.sql'], 1).results.map((item) => item.path), ['cloudflare-worker/test/deals.test.ts']);
  assert.throws(() => base.graph.impactedFiles(['nope.ts']), (error: AxalError) => error.code === 'GRAPH_PATH_UNKNOWN');
});

test('decisions name what they decide and what replaced them', () => {
  const edges = base.graph.decisions(SERVICE).results.map((edge) => [edge.kind, edge.label]);
  assert.deepEqual(edges, [['decides', 'services/deals.ts'], ['decides', SERVICE], ['cites', 'D20'], ['supersedes', 'D20 -> D10']]);
});

test('bindings join configuration, code and the implementing class', () => {
  assert.deepEqual(base.graph.references(id('wrangler.toml', 'DB')).results.map((edge) => edge.kind), ['uses-binding', 'uses-binding', 'binds']);
  assert.ok(base.graph.references(id(APP, 'AgentTask')).results.some((edge) => edge.kind === 'binds' && edge.from === id('wrangler.toml', 'AGENT_TASK')));
});

test('a graph refuses to answer for another commit', () => {
  assert.throws(() => base.graph.at('0'.repeat(40)), (error: AxalError) => error.code === 'GRAPH_COMMIT_MISMATCH');
});

test('no resolved edge points at something the graph does not hold', () => {
  const db = openDatabase(base.path, { clock, readOnly: true });
  const loose = db.all("SELECT t.text FROM edges e JOIN names t ON t.id = e.dst WHERE e.resolution = 0 AND t.text NOT LIKE 'table:%' AND t.text NOT LIKE 'index:%' AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = e.dst) AND NOT EXISTS (SELECT 1 FROM files f WHERE f.path = e.dst)");
  db.close();
  assert.deepEqual(loose, []);
});

const dump = (path: string): unknown[] => {
  const db = openDatabase(path, { clock, readOnly: true });
  const rows = [
    ...db.all(`${EDGE_SELECT} ORDER BY 7, 8, 10, 11, 1, 2, 3, 4, 6`),
    ...db.all('SELECT i.text, name, q, kind, exported, l1, l2, b1, b2 FROM nodes n JOIN names i ON i.id = n.id ORDER BY 1'),
    ...db.all('SELECT p.text, blob, status, role, exclusion, digest, dynamic_calls, problems FROM files f JOIN names p ON p.id = f.path ORDER BY 1'),
    ...db.all('SELECT a.text, seq, method, e.path, r.text AS route, mounts FROM endpoints e JOIN names a ON a.id = e.app JOIN names r ON r.id = e.route ORDER BY 1, 2'),
    ...db.all('SELECT * FROM info ORDER BY 1'),
  ];
  db.close();
  return rows;
};

test('a rename invalidates its dependants, and only those are linked again', async () => {
  const { [SERVICE]: text, ...rest } = REPO;
  const moved = await bench.build({ ...rest, 'cloudflare-worker/src/services/dealStore.ts': text! }, { cache: 'shared', previous: base.path });
  assert.equal(moved.stats.parsed, 0);
  assert.ok(moved.stats.linked < 10, String(moved.stats.linked));
  assert.equal(moved.stats.removed, 1);
  const gone = moved.graph.references(id(SERVICE, 'loadDeal'));
  assert.deepEqual([gone.results.length, gone.gaps[0]!.count > 0], [0, true]);
});

test('bringing a graph forward gives the same rows as a clean build, over a long random history', async () => {
  // mulberry32: a fixed seed, so a failure can be replayed.
  let state = 20_261_224;
  const random = (n: number): number => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
  const service = (n: number): string => `cloudflare-worker/src/services/s${n}.ts`;
  const body = (n: number): string => [
    `import { f${random(6)} as g } from './s${random(6)}';\nexport const f${n} = () => g();\n`, `export * from './s${random(6)}';\n`, `export function f${n}(db: any) { db.prepare('SELECT * FROM t${random(3)}'); }\n`,
    `import * as all from './s${random(6)}';\nexport const f${n} = () => all.f${random(6)}();\n`, `export default { f${n}() {} };\nexport { default as f${n} } from './s${random(6)}';\n`,
  ][random(5)]!;
  let tree: Tree = { ...REPO };
  let previous = base.path;
  for (let step = 0; step < 25; step += 1) {
    tree = { ...tree };
    for (let edits = 1 + random(3); edits > 0; edits -= 1) {
      const kind = random(6);
      if (kind <= 2) { const n = random(6); tree[service(n)] = body(n); }
      else if (kind === 3) delete tree[service(random(6))];
      else if (kind === 4) tree[`cloudflare-worker/sql/migrations/1${random(4)}0_t.sql`] = `CREATE TABLE t${random(3)} (id INTEGER);\n`;
      else { const path = 'cloudflare-worker/src/routes/extra.ts'; if (tree[path]) delete tree[path]; else tree[path] = `import { Hono } from 'hono';\nimport { f${random(6)} } from '../services/s${random(6)}';\nconst x = new Hono();\nx.get('/${random(3)}', (c) => f${random(6)}());\nexport const mount = { path: '/api/deals/extra', router: x, before: [] };\n`; }
    }
    const forward = await bench.build(tree, { cache: 'shared', previous });
    const clean = await bench.build(tree);
    assert.equal(forward.info.digest, clean.info.digest, `step ${step}`);
    assert.deepEqual(dump(forward.path), dump(clean.path), `step ${step}`);
    previous = forward.path;
  }
});

test('the number of worker threads does not change the result', async () => {
  const many: Tree = { ...REPO };
  for (let i = 0; i < 150; i += 1) many[`frontend/src/gen/m${i}.js`] = `import { v${(i + 1) % 150} } from './m${(i + 1) % 150}.js';\nexport const v${i} = () => v${(i + 1) % 150}();\n`;
  const [one, four] = [await bench.build(many, { workers: 1 }), await bench.build(many, { workers: 4 })];
  assert.equal(one.info.digest, four.info.digest);
});

test('no row is lost when buffers are written in the middle of a file', async () => {
  for (const batch of [1, 3, 7]) assert.deepEqual(dump((await bench.build(REPO, { batch })).path), dump(base.path), `batch ${batch}`);
});

test('path patterns: parameters, wildcards, optional parts and interpolations', () => {
  const cases: [string, string, 0 | 1 | 2][] = [['/a/:id', '/a/1', 2], ['/a/:id', '/a/\u0001', 2], ['/a/list', '/a/\u0001', 1], ['/a/:id{[0-9]+}', '/a/x', 0], ['/a/:id{[0-9]+}', '/a/7', 2], ['/a/:id?', '/a', 2], ['/a/*', '/a/b/c', 2], ['/a', '/a/b', 0], ['/a/b', '/a', 0]];
  for (const [pattern, url, expected] of cases) assert.equal(matchPath(pattern, url), expected, `${pattern} ${url}`);
});

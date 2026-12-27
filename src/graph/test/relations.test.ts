import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Conventions } from '../conventions.ts';
import { deployments } from '../extract/config.ts';
import { Workbench, type Tree } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const conventions: Conventions = { generated: [], registries: [], aliases: [], origins: [{ from: 'frontend/', app: 'worker/src/index.ts#app' }], migrations: [] };
const TREE: Tree = {
  'worker/src/index.ts': [
    "import { Hono } from 'hono';", "import { ACTIONS, MOVES, load } from './actions';", 'const app = new Hono();',
    'for (const action of ACTIONS) app.post(`/api/cases/:id/${action}`, (c) => c.json({}));',
    'for (const move of Object.keys(MOVES)) app.post(`/api/deals/:id/${move}`, (c) => c.json({}));',
    "const odd = new Hono();", "app.route('/api/odd', odd);", 'for (const name of load()) odd.post(`/${name}`, (c) => c.json({}));',
    "import { guard } from './actions';", "function shut(router: Hono) { router.use('/x/*', guard); router.get('/shared', (c) => c.json({})); return router; }", "const inner = shut(new Hono());", "inner.get('/x/:id', (c) => c.json({}));",
    "app.route('/api/shut', inner);", "const maybe = (router: Hono) => { if (1) return null; return router; };", "const unsure = maybe(new Hono());", "unsure.get('/y', (c) => c.json({}));", "app.route('/api/unsure', unsure);",
    "app.put('/api/qa/answers/:id', (c) => c.json({}));", "app.put('/api/two/answers/:id', (c) => c.json({}));", "app.put('/api/two/answers/:id/x', (c) => c.json({}));",
    "for (const act of ['open', 'shut']) app.post(`/api/doors/:id/${act}`, async (c) => { await guard(c, act); return c.env.DB.prepare('UPDATE doors SET a = 1').run(); });", 'export default app;', '',
  ].join('\n'),
  'worker/src/actions.ts': "export const ACTIONS = ['hold', 'release'] as const;\nexport const MOVES = { win: 1, lose: 2 };\nexport async function guard(c: any, next: any) { return next(); }\nexport const load = () => ['a'];\n",
  'wrangler.toml': [
    'name = "main"', 'main = "worker/src/index.ts"', '[[queues.producers]]', 'binding = "JOBS"', 'queue = "jobs"', '[[queues.producers]]', 'binding = "LOST"', 'queue = "nobody"',
    '[[queues.consumers]]', 'queue = "jobs"', 'dead_letter_queue = "jobs-dead"', '[[env.production.queues.producers]]', 'binding = "JOBS"', 'queue = "jobs"', '[[env.production.queues.consumers]]', 'queue = "jobs"', '',
  ].join('\n'),
  'other/wrangler.jsonc': '{ "name": "other", "main": "./index.ts", "queues": { "consumers": [{ "queue": "jobs-dead" }] } }\n',
  'other/index.ts': 'export default {};\n',
  '.github/workflows/ci.yml': 'name: CI\non: push\njobs:\n  check:\n    runs-on: x\n    steps:\n      - run: node scripts/a.mjs\n',
  '.github/workflows/part.yml': 'name: Part\non: workflow_call\njobs:\n  one:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/setup\n',
  '.github/workflows/deploy.yml': [
    'name: "Deploy"', 'on:', '  workflow_run:', '    workflows: [CI, Gone]', '    types: [completed]', 'jobs:', '  call:', '    uses: ./.github/workflows/part.yml', '  ship:', '    needs: [call]', '    runs-on: x', '    steps:',
    '      - uses: ./.github/actions/setup', '      - uses: ./.github/actions/absent', '      - run: npx wrangler deploy --dry-run --config wrangler.toml', '      - run: |', '          cd worker', '          npx --yes wrangler@4.1.0 deploy --config ../wrangler.toml --env production',
    '          echo "wrangler deploy failed"', '      - run: npx wrangler deploy --config "wrangler.${CODE}.toml"', '',
  ].join('\n'),
  '.github/actions/setup/action.yml': 'name: setup\nruns:\n  using: composite\n  steps: []\n',
  'scripts/a.mjs': 'export const a = 1;\n',
  'frontend/src/App.jsx': [
    "import React, { lazy } from 'react';", "import { Routes, Route, Navigate } from 'react-router-dom';", "import Frame from './Frame';", "const Deals = lazy(() => import('./Deals'));",
    'export default function App({ guard, authOnly, wide }) {', '  return (<Routes>',
    "    <Route path=\"/deals\" element={guard(['founder', 'investor'], <Deals tab=\"all\" />)} />",
    '    <Route path="/wide" element={guard(wide([]), <Deals />)} />', '    <Route path="/open" element={<Frame />} />',
    '    <Route path="/lab" element={<Frame />}>', '      <Route index element={authOnly(<Deals />)} />', '      <Route path="day/:n" element={<Deals />} />', '    </Route>',
    '    <Route path="*" element={<Navigate to="/" replace />} />', '  </Routes>);', '}', '',
  ].join('\n'),
  'frontend/src/Deals.jsx': 'export default function DealsPage() { return null; }\n',
  'frontend/src/Frame.jsx': 'export default function Frame() { return null; }\n',
  'frontend/src/Nested.jsx': "import { Routes, Route } from 'react-router-dom';\nimport Frame from './Frame';\nexport const Nested = () => <Routes><Route path=\"inner\" element={<Frame />} /></Routes>;\n",
  'frontend/src/Other.jsx': "import { Route } from './mine';\nexport const X = () => <Route path=\"/not-a-page\" element={<b />} />;\n",
  'frontend/src/api.js': [
    "const post = (path, method = 'POST') => fetch(`/api${path}`, { method });", 'export const hold = (id) => post(`/cases/${id}/hold`);', 'export const win = (id) => post(`/deals/${id}/win`);', 'export const odd = () => post(`/odd/a`);',
    "export const save = (id) => post(`/qa/answers${id ? `/${id}` : ''}`, 'PUT');", "export const two = (id) => post(`/two/answers${id ? `/${id}` : ''}`, 'PUT');", "export const three = (end) => post(`/two/answers${end}`, 'PUT');", '',
  ].join('\n'),
};
const { graph } = await bench.build(TREE, { conventions });
const to = (from: string, ...kinds: Parameters<typeof graph.outgoing>[1] & object): (string | null)[] => graph.outgoing(from, kinds).results.map((edge) => edge.to ?? `? ${edge.reason}`);

test('a loop over a list or the keys of an object in another file registers one route for each value', () => {
  assert.equal(graph.route('POST', '/api/cases/7/hold').outcome, 'found');
  assert.equal(graph.route('POST', '/api/deals/7/lose').outcome, 'found');
  assert.equal(graph.route('POST', '/api/cases/7/other').results.length, 0);
  assert.ok(to('frontend/src/api.js#hold', 'requests')[0]!.startsWith('worker/src/index.ts#route:'));
  assert.ok(to('frontend/src/api.js#win', 'requests')[0]!.startsWith('worker/src/index.ts#route:'));
  // The values of a call are not known, so the request is not said to have no route.
  assert.match(to('frontend/src/api.js#odd', 'requests')[0]!, /^\? /);
});

test('a helper that returns the router it was given adds its middleware and routes to that router', () => {
  const [route] = graph.route('GET', '/api/shut/x/3').results;
  assert.deepEqual(route!.middleware.map((use) => [use.pattern, use.target, use.applies]), [['/api/shut/x/*', 'worker/src/actions.ts#guard', 'always']]);
  assert.equal(graph.route('GET', '/api/shut/shared').results.length, 1);
  // A helper that may return something else is not followed, and the mount says so.
  assert.equal(graph.route('GET', '/api/unsure/y').results.length, 0);
  assert.ok(graph.outgoing('worker/src/index.ts#app', ['mounts']).results.some((edge) => edge.label === '/api/unsure' && edge.to === null));
});

test('a computed end of a URL names a route only when there is one', () => {
  assert.equal(to('frontend/src/api.js#save', 'requests')[0], 'worker/src/index.ts#route:PUT /api/qa/answers/:id');
  // Two routes lie below, and the source can build a URL for only one of them.
  assert.equal(to('frontend/src/api.js#two', 'requests')[0], 'worker/src/index.ts#route:PUT /api/two/answers/:id');
  assert.match(to('frontend/src/api.js#three', 'requests')[0]!, /^\? the end of the URL is computed and could name 2 routes/);
});

test('a request made through a small local helper is a request of each caller', async () => {
  const files = {
    'worker/src/index.ts': ["import { Hono } from 'hono';", 'const app = new Hono();', ...['get /x/a', 'post /x/a', 'put /x/a', 'post /x', 'get /x/:id', 'delete /x/:id', 'post /x/:id/charge', 'post /x/:id/refund', 'get /x/open/a', 'post /x/open/a']
      .map((line) => { const [verb, path] = line.split(' '); return `app.${verb}('/api${path}', (c) => c.json({}));`; }), 'export default app;', ''].join('\n'),
    'frontend/src/request.js': 'export const request = (path, options) => fetch(`/api${path}`, options);\n',
    'frontend/src/calls.js': [
      "import { request } from './request.js';", "const BASE = '/x';", 'const send = (method, body) => ({ method, body: JSON.stringify(body) });', 'const head = (company) => (company ? { headers: { company } } : {});',
      'const write = (path, method, body) => request(BASE + path, { method, body });', 'const act = (id, name) => request(`${BASE}/${id}/${name}`, { method: \'POST\' });',
      "export const change = (body) => request('/x/a', send('PUT', body));", "export const read = (company) => request('/x/a', head(company));", "export const create = (body) => write('', 'POST', body);", "export const drop = (id) => write(`/${id}`, 'DELETE');",
      "export const charge = (id) => act(id, 'charge');", 'export const settle = (id, yes) => request(`${BASE}/${id}/${yes ? \'charge\' : \'refund\'}`, { method: \'POST\' });',
      // Another file can call this one, so its method cannot be known here. A helper that is passed on as a value has callers that cannot be seen.
      "export const open = (method) => request('/x/open/a', { method });", "const loose = (method) => request('/x/open/a', { method });", "export const some = () => { loose('GET'); return [1].map(loose); };", '',
    ].join('\n'),
  };
  const { graph: calls } = await bench.build(files, { conventions });
  const from = (name: string): (string | null)[] => calls.outgoing(`frontend/src/calls.js#${name}`, ['requests']).results.map((edge) => edge.to?.replace(/^.*#route:/, '') ?? `? ${edge.reason}`);
  assert.deepEqual(from('change'), ['PUT /api/x/a']);
  assert.deepEqual(from('read'), ['GET /api/x/a']);
  assert.deepEqual(from('create'), ['POST /api/x']);
  assert.deepEqual(from('drop'), ['DELETE /api/x/:id']);
  assert.deepEqual(from('charge'), ['POST /api/x/:id/charge']);
  assert.deepEqual(from('settle').sort(), ['POST /api/x/:id/charge', 'POST /api/x/:id/refund']);
  assert.deepEqual([from('write'), from('act')], [[], []]);
  for (const name of ['open', 'loose']) assert.match(from(name)[0]!, /^\? method is computed/, name);
  assert.deepEqual(from('some'), []);
});

test('a page lists what it renders and what the browser checks, and the checks grant nothing', () => {
  const page = (path: string) => graph.pages(path).results[0]!;
  assert.deepEqual(page('/deals').renders.map((edge) => edge.to), ['frontend/src/Deals.jsx#DealsPage']);
  assert.deepEqual(page('/deals').requires.map((edge) => edge.to).sort(), ['ui-check:guard', 'ui-role:founder', 'ui-role:investor']);
  assert.match(page('/deals').requires[0]!.reason!, /server must check/);
  assert.deepEqual(page('/open').requires, []);
  // Roles that a call works out are unknown, and are not left out.
  assert.ok(page('/wide').requires.some((edge) => edge.to === null));
  assert.deepEqual([page('/lab').path, page('/lab/day/3').path], ['/lab', '/lab/day/:n']);
  assert.equal(graph.pages('/lab').results.length, 2);
  assert.equal(graph.pages('/not-a-page').results.map((entry) => entry.path).join(), '*');
  assert.ok(graph.pages('/inner').gaps.some((gap) => /depends on where their router is mounted/.test(gap.reason)));
});

test('a message goes from its producer to the consumer in the same environment, or to nobody that is known', () => {
  assert.deepEqual(to('wrangler.toml#JOBS', 'binds'), ['wrangler.toml#jobs']);
  assert.deepEqual(to('wrangler.toml#env.production.JOBS', 'binds'), ['wrangler.toml#env.production.jobs']);
  assert.deepEqual(to('wrangler.toml#jobs', 'binds'), ['other/wrangler.jsonc#jobs-dead']);
  assert.match(to('wrangler.toml#LOST', 'binds')[0]!, /^\? no Worker configuration/);
});

test('a workflow names the workflow it follows, what its jobs use, and the Worker it publishes', () => {
  const deploy = '.github/workflows/deploy.yml';
  assert.deepEqual(graph.outgoing(deploy, ['needs']).results.filter((edge) => edge.reason !== null).map((edge) => edge.to ?? `? ${edge.reason}`).sort(), ['.github/workflows/ci.yml', '? no workflow has this name']);
  assert.deepEqual(to(`${deploy}#job:call`, 'runs'), ['.github/workflows/part.yml']);
  assert.deepEqual(to(`${deploy}#job:ship`, 'runs'), ['.github/actions/setup/action.yml', '? no such action at this commit']);
  assert.deepEqual(to(`${deploy}#job:ship`, 'needs'), [`${deploy}#job:call`]);
  const published = graph.deployments('wrangler.toml');
  assert.deepEqual(published.results.map((edge) => [edge.from, edge.reason]), [[`${deploy}#job:ship`, 'env production']]);
  assert.equal(published.gaps[0]!.count, 1);
  assert.ok(graph.impactedFiles(['wrangler.toml']).results.some((entry) => entry.path === deploy));
});

test('only a command that publishes counts as a deployment', () => {
  const read = (command: string) => deployments(command).map(({ config, dry, env, cwd }) => [config, dry, env, cwd]);
  assert.deepEqual(read('wrangler deploy'), [[null, false, null, '.']]);
  assert.deepEqual(read('cd a/b && node node_modules/wrangler/bin/wrangler.js deploy -c x.toml --env ""'), [['x.toml', false, '', 'a/b']]);
  assert.deepEqual(read('if npx wrangler deploy --config=a.toml \\\n  --dry-run 2>&1 | tee log; then'), [['a.toml', true, null, '.']]);
  for (const other of ['wrangler deployments list', 'echo "wrangler deploy failed"', 'wrangler dev', 'my-wrangler deploy', 'wrangler d1 migrations apply', '# wrangler deploy']) assert.deepEqual(read(other), [], other);
});

test('one inline function that a loop registers for several routes belongs to each of them', () => {
  for (const act of ['open', 'shut']) assert.deepEqual(to(`worker/src/index.ts#route:POST /api/doors/:id/${act}`, 'calls', 'writes'), ['worker/src/actions.ts#guard', '? no DDL at this commit creates it'], act);
});

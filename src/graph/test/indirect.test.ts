/** Calls that go through an object of functions, a wrapper or the default of a parameter. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Conventions } from '../index.ts';
import { Workbench } from './helpers.ts';

const conventions: Conventions = { generated: [], registries: [], aliases: [], origins: [{ from: 'web/', app: 'worker/src/index.ts#app' }], migrations: [] };
const bench = new Workbench();
after(() => bench.remove());
const { graph } = await bench.build({
  'worker/src/importers.ts': "export async function zoom(c: any) { return c; }\nexport async function meet(c: any) { return c; }\nexport function other() { return 1; }\nexport const deps = { run: zoom, group: { second: meet }, limit: 3 };\n",
  'worker/src/index.ts': [
    "import { Hono } from 'hono';", "import { deps, meet, zoom } from './importers.ts';",
    'const app = new Hono();', 'const BY_KIND = { zoom, google: meet };',
    "const safe = (run: any) => async (c: any) => { try { return await run(c); } catch { return c.json({}, 500); } };",
    'async function save(c: any) { return c; }',
    "app.post('/kind/:kind', async (c) => BY_KIND[c.req.param('kind')](c));", "app.post('/named', async (c) => BY_KIND['google'](c));",
    "app.post('/deps', async (c) => { await deps.run(c); return deps.group.second(c); });",
    "app.post('/wrapped', safe(async (c: any) => zoom(c)));", "app.post('/handed', safe(save));", "app.post('/limit', (c) => (deps as any).limit(c));", 'export default app;', '',
  ].join('\n'),
  'web/api.js': "export const thingsApi = { save: () => fetch('/deps', { method: 'POST' }) };\n",
  'web/Panel.jsx': "import { thingsApi } from './api.js';\nexport function Panel({ api = thingsApi }) { return <button onClick={() => api.save()} />; }\n",
}, { conventions });
const from = (id: string) => graph.outgoing(id, ['calls', 'references']).results.map((edge) => [edge.kind, edge.to?.split('#')[1], edge.reason]);
const route = (name: string) => from(`worker/src/index.ts#route:POST ${name}`);

test('a call through a key that is known only at run time names each function of the object', () => {
  const calls = route('/kind/:kind').filter(([kind]) => kind === 'calls');
  assert.deepEqual(calls.map(([, to]) => to).sort(), ['meet', 'zoom']);
  assert.ok(calls.every(([, , reason]) => /one of 2 functions/.test(String(reason))));
  assert.deepEqual(route('/named').filter(([kind]) => kind === 'calls'), [['calls', 'meet', null]]);
});
test('a member of an imported object leads to the function it holds, also inside a group', () => {
  assert.deepEqual(route('/deps').filter(([kind]) => kind === 'calls').map(([, to]) => to), ['zoom', 'meet']);
  // A member that holds no function is still only a use of the object.
  assert.deepEqual(route('/limit').filter(([kind]) => kind === 'calls'), []);
});
test('what a route hands to a wrapper belongs to the route', () => {
  assert.ok(route('/wrapped').some(([kind, to]) => kind === 'calls' && to === 'zoom'));
  assert.ok(route('/handed').some(([kind, to]) => kind === 'references' && to === 'save'));
});
test('the default of a parameter is a reference, because a caller may pass something else', () => {
  assert.deepEqual(from('web/Panel.jsx#Panel').filter(([, to]) => to === 'thingsApi.save'), [['references', 'thingsApi.save', 'the default value of a parameter']]);
});

test('a cursor branch keeps the request edge only when both branches name the same path', async () => {
  const { graph: paged } = await bench.build({
    'worker/src/index.ts': "import { Hono } from 'hono'; export const app = new Hono(); app.get('/api/proposals', c => c.json({})); app.get('/api/negotiations', c => c.json({}));",
    'web/api.js': [
      "const request = (path, options) => fetch('/api' + path, options);",
      "export const list = (cursor) => request(cursor ? `/proposals?cursor=${encodeURIComponent(cursor)}` : '/proposals');",
      "export const viaLocal = (cursor) => { const url = cursor ? `/proposals?cursor=${cursor}` : '/proposals'; return request(url); };",
      "export const mixed = (cursor) => request(cursor ? `/negotiations?cursor=${encodeURIComponent(cursor)}` : '/proposals');",
      "export const external = (cursor) => request(cursor ? 'https://other.invalid/proposals?cursor=a' : '/proposals');",
      "export const unknown = (cursor, path) => request(cursor ? `${path}?cursor=${cursor}` : '/proposals');",
    ].join('\n'),
  }, { conventions });
  const proposals = paged.route('GET', '/api/proposals').results[0]!;
  assert.deepEqual(proposals.callers.map(one => [one.from, one.resolution]), [['web/api.js#list', 'resolved'], ['web/api.js#viaLocal', 'resolved']]);
  assert.equal(paged.route('GET', '/api/negotiations').results[0]!.callers.length, 0);
});

test('only an immutable throwing guard bounds a computed request segment', async () => {
  const { graph: guarded } = await bench.build({
    'worker/src/index.ts': [
      "import { Hono } from 'hono'; export const app = new Hono();",
      ...['start', 'stop', 'restart'].map((action) => `app.post('/records/:id/${action}', c => c.json({}));`),
    ].join('\n'),
    'web/record.js': [
      "const phases = Object.freeze(['start', 'stop']);",
      "const actions = new Set(['start', 'stop']);",
      "const changed = new Set(['start', 'stop']); changed.add('restart');",
      ...[['frozen', 'phases.includes'], ['closedSet', 'actions.has'], ['mutatedSet', 'changed.has']].map(([name, check]) =>
        `export function ${name}(id, action) { if (!${check}(action)) throw Error(\`Unknown action: \${action}\`); return fetch(\`/records/\${id}/\${action}\`, { method: 'POST' }); }`),
      "export function changedArg(id, action) { if (!phases.includes(action)) throw Error(); return fetch(`/records/${action = id}/${action}`, { method: 'POST' }); }",
    ].join('\n'),
  }, { conventions });
  for (const action of ['start', 'stop']) {
    const calls = guarded.route('POST', `/records/1/${action}`).results[0]!.callers;
    assert.deepEqual(calls.map((edge) => edge.from).sort(), ['web/record.js#closedSet', 'web/record.js#frozen']);
    assert.ok(calls.every((edge) => edge.reason === 'one of 2 URLs that the source can build here'));
  }
  assert.equal(guarded.route('POST', '/records/1/restart').results[0]!.callers.length, 0);
});

test('request options respect JavaScript overwrite order', async () => {
  const { graph: options } = await bench.build({
    'worker/src/index.ts': "import { Hono } from 'hono'; export const app = new Hono(); app.get('/record', c => c.json({})); app.post('/record', c => c.json({}));",
    'web/record.js': [
      "export const trailing = (opts) => fetch('/record', { method: 'GET', ...opts });",
      "export const computed = (key) => fetch('/record', { method: 'GET', [key]: 'POST' });",
      "export const overwritten = (opts) => fetch('/record', { ...opts, method: 'GET', ['method']: 'POST' });",
      "export const noMethod = (heads) => fetch('/record', { method: 'GET', ...(heads ? { headers: heads } : {}) });",
      "const extraHeaders = (heads) => heads ? { headers: heads } : {};",
      "const extraOptions = (opts) => opts ? { headers: opts } : { method: 'GET' };",
      "export const fromHelper = (heads) => fetch('/record', { method: 'POST', ...extraHeaders(heads) });",
      "export const maybeOverride = (opts) => fetch('/record', { method: 'POST', ...extraOptions(opts) });",
    ].join('\n'),
  }, { conventions });
  assert.deepEqual(options.route('GET', '/record').results[0]!.callers.map((edge) => edge.from), ['web/record.js#noMethod']);
  assert.deepEqual(options.route('POST', '/record').results[0]!.callers.map((edge) => edge.from), ['web/record.js#overwritten', 'web/record.js#fromHelper']);
  assert.equal(options.unresolved('requests').length, 3);
});

test('immutable namespace aliases retain route mounts and handler targets across modules', async () => {
  const { graph: aliases } = await bench.build({
    'worker/src/actions.ts': 'export function save(c) { return c.json({}); }',
    'worker/src/feature.ts': [
      "import { Hono } from 'hono'; import * as service from './actions.ts';",
      "const { save: original } = service; const write = original; export const routes = new Hono();",
      "routes.post('/save', write);",
      "const { save: pending } = import('./actions.ts');",
      "const { save: ready } = await import('./actions.ts');",
      "export function readImports() { pending(); ready(); }",
    ].join('\n'),
    'worker/src/index.ts': [
      "import { Hono } from 'hono'; import * as feature from './feature.ts';",
      "const { routes: child } = feature; const mounted = child; export const app = new Hono();",
      "app.route('/feature', mounted);",
    ].join('\n'),
  }, { conventions });
  const mounted = aliases.route('POST', '/feature/save').results[0];
  assert.ok(mounted);
  assert.ok(mounted.handlers.some((edge) => edge.to === 'worker/src/actions.ts#save'));
  const calls = aliases.outgoing('worker/src/feature.ts#readImports', ['calls']).results;
  assert.deepEqual(calls.filter((edge) => edge.to === 'worker/src/actions.ts#save').map((edge) => edge.label), ['ready']);
});

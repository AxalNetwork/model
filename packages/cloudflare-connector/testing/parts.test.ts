import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertSeparated, coreOperations, createHttpTransport, createRegistry, operationProblem, parseProfile, type Field, type Operation, type ProjectProfile } from '../index.ts';
import { drift, EXTRACT, extract, type Extract } from '../tools/openapi.ts';
import { CursorBox } from '../security/cursor.ts';
import { id32 } from './mock-cloudflare.ts';
import { ConnectorWorld, profileOf, registry, targetOf } from './world.ts';

const op = (id: string): Operation => structuredClone(registry.get(id)) as Operation;

test('the registry refuses everything that is not one scoped, fixed read', () => {
  const change = (id: string, edit: (o: Record<string, never> & Operation) => void): string | null => { const o = op(id) as Record<string, never> & Operation; edit(o); return operationProblem(o); };
  const get = (path: string) => ({ protocol: 'rest', method: 'GET', path, operationId: 'x' });
  const pattern = { type: 'pattern', pattern: '^[a-z]+$', maxLength: 9, param: 'thing', description: '' };
  const refused: [string, string, (o: Operation & Record<string, unknown>) => void][] = [
    ['a write', 'workers.list', (o) => { Object.assign(o, { effect: 'write' }); }],
    ['another capability', 'workers.list', (o) => { o.capability = 'product.deploy'; }],
    ['a write permission', 'workers.list', (o) => { o.permission = { anyOf: ['Workers Scripts Write'], basis: 'openapi' }; }],
    ['no permission', 'workers.list', (o) => { o.permission = { anyOf: [], basis: 'openapi' }; }],
    ['a schema read without approval', 'd1.tables.list', (o) => { o.approval = 'none'; }],
    ['a path outside the account', 'workers.list', (o) => { Object.assign(o, { request: get('/user/tokens') }); }],
    ['a fixed account', 'workers.list', (o) => { Object.assign(o, { request: get(`/accounts/${id32('x')}/workers/scripts`) }); }],
    ['all zones', 'zones.list', (o) => { Object.assign(o, { request: get('/zones') }); }],
    ['a full url', 'workers.list', (o) => { Object.assign(o, { request: get('https://example.com/accounts/{account_id}') }); }],
    ['a path with dots', 'workers.list', (o) => { Object.assign(o, { request: get('/accounts/{account_id}/../x') }); }],
    ['a hole without a source', 'workers.list', (o) => { Object.assign(o, { request: get('/accounts/{account_id}/{anything}') }); }],
    ['an unused input', 'workers.list', (o) => { Object.assign(o.input, { thing: pattern }); }],
    ['an account input', 'workers.list', (o) => { Object.assign(o, { input: { accountId: pattern }, request: get('/accounts/{account_id}/{thing}') }); }],
    ['an input for the account hole', 'workers.list', (o) => { Object.assign(o.input, { thing: { ...pattern, param: 'account_id' } }); }],
    ['an open pattern', 'd1.columns.list', (o) => { Object.assign(o.input['table'] ?? {}, { pattern: '[a-z]+' }); }],
    ['an sql input', 'workers.list', (o) => { Object.assign(o, { input: { sql: pattern }, request: get('/accounts/{account_id}/{thing}') }); }],
    ['a reserved input', 'workers.list', (o) => { Object.assign(o, { input: { cursor: pattern }, request: get('/accounts/{account_id}/{thing}') }); }],
    ['a post without a reason', 'd1.tables.list', (o) => { Object.assign(o.request, { readBecause: '' }); }],
    ['a mutation', 'analytics.limits.get', (o) => { Object.assign(o.request, { document: 'mutation { x }' }); }],
    ['an unbound query', 'analytics.limits.get', (o) => { Object.assign(o.request, { variables: {} }); }],
  ];
  for (const [what, id, edit] of refused) assert.notEqual(change(id, edit as never), null, what);
  for (const o of coreOperations) assert.equal(operationProblem(o), null, o.id);
  assert.throws(() => createRegistry(coreOperations, [op('kv.list')]), /twice/);
  const mine = op('kv.list');
  const reg = createRegistry([mine]);
  mine.permission = { anyOf: ['X Write'], basis: 'openapi' };
  assert.deepEqual(reg.get('kv.list')?.permission.anyOf, registry.get('kv.list')?.permission.anyOf);
  assert.throws(() => { (reg.get('kv.list') as { product: string }).product = 'x'; }, TypeError);
});

test('profiles are checked, and two projects cannot claim one resource', () => {
  const w = new ConnectorWorld();
  const good = (): ProjectProfile => profileOf('project-a', [targetOf(w.alpha, 'main', 'alpha-read', ['api'])]);
  assert.ok(parseProfile(good()));
  const bad: ((p: ProjectProfile & Record<string, unknown>) => void)[] = [
    (p) => { p['extra'] = 1; }, (p) => { p.targets = []; }, (p) => { p.targets[0]!.accountId = 'x'; }, (p) => { p.targets.push(structuredClone(p.targets[0]!)); }, (p) => { p.targets[0]!.resources.zone = '*'; },
    (p) => { p.targets[0]!.resources.zone = [{ name: 'a.example', id: 'not-a-zone-id' }]; }, (p) => { p.targets[0]!.resources.worker = [{ name: 'a', id: '../b' }]; }, (p) => { p.targets[0]!.resources.kv = [{ name: 'a', id: '1' }, { name: 'a', id: '2' }]; },
    (p) => { p.targets.push({ ...targetOf(w.beta, 'other', 'alpha-read', ['api']) }); }, (p) => { p.targets.push({ ...targetOf(w.alpha, 'other', 'alpha-read', ['web'], 'staging') }); }, (p) => { Object.assign(p.targets[0]!.resources, { secrets: '*' }); }, (p) => { Object.assign(p.targets[0]!, { environment: 'prod' }); },
  ];
  bad.forEach((edit, i) => { const p = good() as ProjectProfile & Record<string, unknown>; edit(p); assert.throws(() => parseProfile(p), { code: 'PROFILE_INVALID' }, String(i)); });
  const other = (names: string[] | '*', credentialRef = 'other-read') => profileOf('project-b', [targetOf(w.alpha, 'main', credentialRef, names)]);
  const noZones = (p: ProjectProfile): ProjectProfile => { for (const t of p.targets) delete t.resources.zone; return p; };
  assert.doesNotThrow(() => assertSeparated([noZones(good()), noZones(other(['web']))]));
  assert.throws(() => assertSeparated([noZones(good()), noZones(other(['web'], 'alpha-read'))]), /same credential/);
  assert.throws(() => assertSeparated([good(), other(['web'])]), /same zone/);
  assert.throws(() => assertSeparated([noZones(good()), noZones(other(['api']))]), /same worker/);
  assert.throws(() => assertSeparated([noZones(good()), noZones(other('*'))]), /every worker/);
});

test('a cursor key needs 32 bytes, and another key does not open a cursor', () => {
  assert.throws(() => new CursorBox(new Uint8Array(31)), { code: 'CURSOR_KEY_INVALID' });
  const state = { page: 2, provider: null, seen: 5, last: null, expiresAt: 10 };
  const [a, b] = [new CursorBox(new Uint8Array(32)), new CursorBox(new Uint8Array(32).fill(1))];
  const sealed = a.seal(state, { x: 1 });
  assert.deepEqual([a.open(sealed, { x: 1 }, 9), a.open(sealed, { x: 1 }, 10), a.open(sealed, { x: 2 }, 9), b.open(sealed, { x: 1 }, 9)], [state, null, null, null]);
});

test('the HTTP transport sends one plain request to the API origin and stops at the size limit', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  let answer = (): Response => new Response('{"success":true}', { headers: { 'retry-after': '3', 'set-cookie': 'a=b', 'cf-ray': 'x' } });
  const t = createHttpTransport({ fetch: async (url, init) => { calls.push({ url, init }); return answer(); } });
  const how = { credential: 'synthetic', signal: new AbortController().signal, maxBytes: 100 };
  const get = (path: string, query = {}) => t.send({ protocol: 'rest', method: 'GET', path, query, body: null }, how);
  const r = await get('/accounts/a/workers/scripts/x%40y', { page: '2', cursor: 'a&b=c' });
  assert.deepEqual([calls[0]?.url, r.headers], ['https://api.cloudflare.com/client/v4/accounts/a/workers/scripts/x%40y?page=2&cursor=a%26b%3Dc', { 'retry-after': '3' }]);
  const { method, redirect, headers, credentials } = calls[0]!.init;
  assert.deepEqual([method, redirect, credentials, headers], ['GET', 'error', 'omit', { authorization: 'Bearer synthetic', accept: 'application/json' }]);
  await t.query({ protocol: 'graphql', document: 'query { x }', variables: { a: 'b' } }, how);
  assert.deepEqual([calls[1]?.url, calls[1]?.init.method, calls[1]?.init.body], ['https://api.cloudflare.com/client/v4/graphql', 'POST', '{"query":"query { x }","variables":{"a":"b"}}']);
  for (const path of ['//evil.example/x', '/../x', '/a/%2e%2e/b', '/a/./b', 'https://evil.example', '/a?b=c', '/a#b', '/a\\b', '', '/a//b']) await assert.rejects(get(path), { code: 'PATH_INVALID' }, path);
  await assert.rejects(t.send({ protocol: 'rest', method: 'GET', path: '/a', query: {}, body: null }, { ...how, credential: 'a\r\nx: y' }), { code: 'CREDENTIAL_INVALID' });
  for (const jurisdiction of ['mars', '', 'eu\r\nx: y']) await assert.rejects(t.send({ protocol: 'rest', method: 'GET', path: '/a', query: {}, body: null, headers: { 'cf-r2-jurisdiction': jurisdiction } }, how), { code: 'HEADER_INVALID' });
  assert.equal(calls.length, 2);
  let pulled = 0;
  answer = () => new Response(new ReadableStream({ pull(c) { pulled += 1; if (pulled > 50) c.close(); else c.enqueue(new Uint8Array(60)); } }));
  await assert.rejects(get('/a'), { code: 'RESPONSE_TOO_LARGE' });
  assert.ok(pulled < 5, 'an endless answer is not read to the end');
});

const recorded = JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract;

test('the registry agrees with the recorded OpenAPI contract', () => {
  const kind: Record<Field['type'], string[]> = { string: ['string'], ref: ['string'], boolean: ['boolean'], integer: ['integer', 'number'], number: ['number', 'integer'], strings: ['array'], list: ['array'], param: ['string'], json: ['array', 'object', 'string', 'boolean', 'number', 'integer', 'null'] };
  // These answers are typed only as objects in the document. Their fields rest on the product documentation.
  const untyped = new Set(['d1.tables.list', 'd1.columns.list', 'd1.indexes.list', 'workers_ai.models.list']);
  for (const o of coreOperations) {
    if (o.request.protocol === 'graphql') { assert.equal(recorded.contracts[o.id], undefined); assert.equal(o.permission.basis, 'documentation'); continue; }
    const c = recorded.contracts[o.id];
    assert.ok(c, o.id);
    assert.deepEqual([c.operationId, c.method, c.deprecated, c.envelope], [o.request.operationId, o.request.method, false, ['boolean']], o.id);
    assert.equal(o.request.path.replace(/\{\w+\}/g, '{}'), c.path.replace(/\{\w+\}/g, '{}'));
    if (o.permission.basis === 'openapi') for (const g of o.permission.anyOf) assert.ok(c.permissionGroups.includes(g), `${o.id}: ${g}`);
    else assert.deepEqual(c.permissionGroups, [], `${o.id}: the document names groups, so use them`);
    assert.equal(c.plans !== null, o.entitlement.startsWith('All plans'), `${o.id}: plans`);
    const root = o.result.shape === 'list' ? `${o.result.at}.0` : o.result.at;
    const check = (fields: Record<string, Field>, base: string): void => {
      for (const f of Object.values(fields)) {
        const types = c.response[`${base}.${f.from}`] ?? [];
        if (types.includes('untyped')) { assert.ok(untyped.has(o.id), `${o.id}: ${f.from} is untyped`); continue; }
        assert.ok(types.some((x) => kind[f.type].includes(x)), `${o.id}: ${f.from} is ${types.join()} and not ${f.type}`);
        if (f.type === 'list') check(f.fields, `${base}.${f.from}.0`);
      }
    };
    check(o.result.fields, root);
    assert.deepEqual(Object.entries(c.response).filter(([, types]) => !types.length), [], `${o.id}: paths that the document does not have`);
    for (const p of Object.values(o.input)) if (p.type === 'enum') for (const v of p.values) assert.ok((c.query[p.query]?.['enum'] as string[] | undefined)?.includes(v), `${o.id}: ${v}`);
    if (o.request.method === 'GET') for (const q of Object.keys(o.request.query ?? {})) assert.ok(c.query[q], `${o.id}: ${q}`);
    const p = o.pagination;
    if (p.style === 'none') continue;
    assert.ok(c.query['per_page'] && c.query[p.style === 'page' ? 'page' : p.query], `${o.id}: paging`);
    assert.ok(p.maxPerPage <= Number(c.query['per_page']['maximum'] ?? 100) && p.minPerPage >= Number(c.query['per_page']['minimum'] ?? 1), `${o.id}: page size`);
    assert.ok(p.minPerPage <= p.defaultPerPage && p.defaultPerPage <= p.maxPerPage);
  }
});

test('drift is found in a path, a permission, a type, a limit and a missing operation', () => {
  const only = [op('kv.list')];
  const doc = (edit: (get: Record<string, never>) => void = () => {}, item: Record<string, unknown> = {}) => {
    const get = {
      operationId: 'workers-kv-namespace-list-namespaces', 'x-api-token-group': ['Workers KV Storage Read'], parameters: [{ $ref: '#/components/parameters/page' }, { name: 'per_page', in: 'query', schema: { type: 'number', maximum: 1000 } }],
      responses: { 200: { content: { 'application/json': { schema: { allOf: [{ properties: { success: { type: 'boolean' } } }, { properties: { result: { type: 'array', items: { properties: { id: { type: 'string' }, title: { type: 'string' }, jurisdiction: { type: 'string', nullable: true } } } }, result_info: { properties: { total_count: { type: 'number' } } } } }] } } } } },
    };
    edit(get as never);
    return { info: { version: '1' }, components: { parameters: { page: { name: 'page', in: 'query', schema: { type: 'number' } } } }, paths: { '/accounts/{account_id}/storage/kv/namespaces': { get, ...item } } };
  };
  const base = extract(doc(), 'a', only);
  assert.deepEqual(base.contracts['kv.list']?.response['result.0.jurisdiction'], ['null', 'string']);
  assert.deepEqual(drift(base, extract(doc(), 'b', only)), []);
  const edits: ((g: any) => void)[] = [(g) => { g['x-api-token-group'] = ['New Group Read']; }, (g) => { g.deprecated = true; }, (g) => { g.parameters[1].schema.maximum = 100; }, (g) => { g.responses[200].content['application/json'].schema.allOf[1].properties.result.items.properties.title.type = 'integer'; }, (g) => { delete g.responses[200].content['application/json'].schema.allOf[1].properties.result.items.properties.id; }];
  for (const edit of edits) assert.equal(drift(base, extract(doc(edit), 'b', only)).length, 1);
  assert.throws(() => extract(doc((g: any) => { g.operationId = 'renamed'; }), 'b', only), /no GET operation/);
});

test('each mutation still fits the code, so none of them tests nothing', () => {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./mutate.ts', import.meta.url)), '--check'], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr], [0, '']);
  assert.match(r.stdout, /^\d+ mutations fit the code\n$/);
});

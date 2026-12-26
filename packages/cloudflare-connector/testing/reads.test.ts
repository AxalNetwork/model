import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { createConnector, createHostReader, createHostRegistry, createRegistry, hostOperations, HostRecords, type Answer, type Operation, type OperationData } from '../index.ts';
import { TELEMETRY_WINDOW_MS } from '../architecture/posts.ts';
import type { AuthorizationPort, Jurisdiction, Target } from '../architecture/types.ts';
import { brokerRendering } from '../host/index.ts';
import { readInventory, reconcile } from '../inventory/inventory.ts';
import { McpSession } from '../mcp/server.ts';
import { toolName, toolsOf } from '../mcp/tools.ts';
import { sampleInput } from './cases.ts';
import { json, type Account } from './mock-cloudflare.ts';
import { ConnectorWorld, entriesOf, hostRegistry, registry, targetOf } from './world.ts';

const data = (a: Answer): OperationData => { assert.ok(a.ok, `expected an answer, got ${a.ok ? '' : a.code}`); return a.data; };
const code = (a: { ok: boolean; code?: string }): string => (a.ok ? 'OK' : String(a.code));
const op = (id: string): Operation => { const o = registry.get(id); assert.ok(o); return o; };

// Telemetry: typed bodies

const count = { target: 'main', worker: 'api', from: 1_798_156_800_000, to: 1_798_160_400_000 };
test('telemetry counts send one fixed body with typed times, and return counts only', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect();
  for (const [id, value] of [['telemetry.events.count', 120], ['telemetry.errors.count', 3], ['telemetry.traces.count', 7]] as const) {
    const d = data(await connector.invoke(id, count));
    assert.deepEqual(d.items, [{ status: 'COMPLETED', dry: true, counts: [{ value, sampleInterval: 1 }], sampleLevel: 1 }], id);
    assert.ok(!JSON.stringify(d).includes('raw-event-text'));
    const body = w.mock.sent.at(-1)?.body as { timeframe: unknown; dry: unknown; view: unknown; parameters: { filters: { value?: unknown }[] } };
    assert.deepEqual([body.timeframe, body.dry, body.view], [{ from: count.from, to: count.to }, true, 'calculations'], 'numbers stay numbers');
    assert.equal(body.parameters.filters[0]?.value, 'api');
  }
  assert.deepEqual(w.mock.writes, []);
});
test('telemetry takes no query, filter, long window or foreign Worker', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect();
  const bad: Record<string, unknown>[] = [
    { to: count.from }, { to: count.from - 1 }, { to: count.from + TELEMETRY_WINDOW_MS + 1 }, { from: String(count.from) }, { from: 1.5 }, { from: 0 }, { from: { $gt: 0 } },
    { query: 'SELECT 1' }, { filters: [] }, { sql: 'x' }, { needle: 'x' }, { dry: false }, { view: 'events' }, { queryId: 'x' }, { url: 'https://evil.example' }, { worker: { key: 'x' } },
  ];
  for (const change of bad) assert.equal(code(await connector.invoke('telemetry.events.count', { ...count, ...change })), 'INPUT_INVALID', JSON.stringify(change));
  assert.equal(code(await connector.invoke('telemetry.events.count', { ...count, worker: 'only-alpha' })), 'NOT_AVAILABLE');
  assert.equal(w.mock.sent.length, 0);
  assert.equal(code(await connector.invoke('telemetry.events.count', { ...count, to: count.from + TELEMETRY_WINDOW_MS })), 'OK');
  w.mock.fault = (_, __, answer) => { const b = JSON.parse(Buffer.from(answer().body).toString()); b.result.run.accountId = w.beta.id; return json(b); };
  assert.equal(code(await connector.invoke('telemetry.events.count', count)), 'RESPONSE_SCOPE');
});
test('only a body from the catalogue can be registered', () => {
  const o = op('telemetry.events.count');
  assert.ok(o.request.protocol === 'rest' && o.request.method === 'POST');
  const r = o.request;
  const change = (request: Partial<typeof r>, more: Partial<Operation> = {}) => () => createRegistry([{ ...o, ...more, request: { ...r, ...request } } as Operation]);
  assert.doesNotThrow(change({}));
  const bodies = [{ ...r.body, dry: false }, { ...r.body, view: 'events' }, { ...r.body, saveQuery: true }, { ...r.body, parameters: { ...(r.body['parameters'] as object), needle: { value: '{worker}' } } }, {}, { sql: 'SELECT * FROM users' }, { sql: 'DELETE FROM users' }];
  for (const body of bodies) assert.throws(change({ body: body as typeof r.body }), { code: 'OPERATION_INVALID' }, JSON.stringify(body));
  for (const path of ['/accounts/{account_id}/workers/scripts/{worker}', '/accounts/{account_id}/workers/observability/queries', '/accounts/{account_id}/workers/observability/telemetry/live-tail']) assert.throws(change({ path }), { code: 'OPERATION_INVALID' }, path);
  assert.throws(change({}, { permission: { anyOf: ['Workers Observability Write'], basis: 'openapi' } }), { code: 'OPERATION_INVALID' });
});

// R2 jurisdictions

const inPlaces = (a: Account, places: Jurisdiction[], names: readonly string[] | '*' = ['api', 'web', 'eu-alpha']): Target => {
  const t = targetOf(a, 'main', 'alpha-read', ['api', 'web']);
  return { ...t, r2Jurisdictions: places, resources: { ...t.resources, r2: names === '*' ? '*' : entriesOf(a, 'r2', names, places) } };
};
const name = (d: OperationData): unknown[] => d.items.map((i) => i['name']);

test('one bucket name in two jurisdictions is two buckets', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ targets: (a) => [inPlaces(a, ['default', 'eu'])] });
  const [plain, eu] = [data(await connector.invoke('r2.get', { target: 'main', bucket: 'api' })), data(await connector.invoke('r2.get', { target: 'main', bucket: 'api', jurisdiction: 'eu' }))];
  assert.deepEqual([plain.items[0]?.['jurisdiction'], plain.items[0]?.['location'], eu.items[0]?.['jurisdiction'], eu.items[0]?.['location']], ['default', 'weur', 'eu', 'eeur']);
  assert.deepEqual(name(data(await connector.invoke('r2.list', { target: 'main' }))), ['api', 'web']);
  assert.deepEqual(name(data(await connector.invoke('r2.list', { target: 'main', jurisdiction: 'eu' }))), ['api', 'eu-alpha']);
  assert.deepEqual(w.mock.sent.map((s) => s.jurisdiction), ['default', 'eu', 'default', 'eu'], 'the header is always sent');
  assert.equal(code(await connector.invoke('r2.get', { target: 'main', bucket: 'eu-alpha' })), 'NOT_AVAILABLE', 'the bucket is authorized in eu only');
  assert.deepEqual(connector.targets()[0]?.r2, { default: ['api', 'web'], eu: ['api', 'eu-alpha'] });
});
test('a jurisdiction that the profile does not name is refused before the transport', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ targets: (a) => [inPlaces(a, ['default', 'eu'], '*')] });
  for (const jurisdiction of ['us', 'fedramp', 'fedramp-high']) assert.equal(code(await connector.invoke('r2.list', { target: 'main', jurisdiction })), 'NOT_AVAILABLE');
  // Also when an operation names no resource, so that nothing else would stop it.
  const { key: _, ...result } = op('r2.list').result;
  const bare = w.connect({ registry: createRegistry([{ ...op('r2.list'), result }]), targets: (a) => [inPlaces(a, ['default', 'eu'], '*')] }).connector;
  assert.equal(code(await bare.invoke('r2.list', { target: 'main', jurisdiction: 'us' })), 'NOT_AVAILABLE');
  for (const jurisdiction of ['EU', 'mars', '', 1, ['eu'], 'eu\r\nx: y']) assert.equal(code(await connector.invoke('r2.list', { target: 'main', jurisdiction })), 'INPUT_INVALID');
  assert.equal(w.mock.sent.length, 0);
});
test('a cursor of one jurisdiction does not continue another, and an answer from elsewhere is discarded', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ targets: (a) => [inPlaces(a, ['default', 'eu'], '*')] });
  const first = data(await connector.invoke('r2.list', { target: 'main', pageSize: 1 }));
  const eu = data(await connector.invoke('r2.list', { target: 'main', jurisdiction: 'eu', pageSize: 1 }));
  const [a, b] = [first.page.nextCursor, eu.page.nextCursor];
  assert.ok(a && b && a !== b);
  const sent = w.mock.sent.length;
  assert.equal(code(await connector.invoke('r2.list', { target: 'main', jurisdiction: 'eu', pageSize: 1, cursor: a })), 'CURSOR_INVALID');
  assert.equal(code(await connector.invoke('r2.list', { target: 'main', pageSize: 1, cursor: b })), 'CURSOR_INVALID');
  assert.equal(w.mock.sent.length, sent);
  assert.deepEqual(name(data(await connector.invoke('r2.list', { target: 'main', jurisdiction: 'eu', pageSize: 1, cursor: b }))), ['eu-alpha']);
  w.mock.fault = () => json({ success: true, errors: [], result: { name: 'api', jurisdiction: 'default' } });
  assert.equal(code(await connector.invoke('r2.get', { target: 'main', bucket: 'api', jurisdiction: 'eu' })), 'RESPONSE_SCOPE');
  w.mock.fault = () => json({ success: true, errors: [], result: { name: 'api' } });
  assert.equal(data(await connector.invoke('r2.get', { target: 'main', bucket: 'api', jurisdiction: 'eu' })).items[0]?.['jurisdiction'], 'eu');
});
test('the inventory keeps jurisdictions apart, joins bindings to the right bucket and names what it did not ask', async () => {
  const w = new ConnectorWorld();
  (w.alpha.settings['web']?.['bindings'] as unknown[]).push({ type: 'r2_bucket', name: 'EU_FILES', bucket_name: 'api', jurisdiction: 'eu' }, { type: 'hyperdrive', name: 'POOL', id: 'x' }, { type: 'pipelines', name: 'EVENTS', pipeline: 'x' }, { type: 'secrets_store_secret', name: 'KEY', store_id: 'x', secret_name: 'y' });
  const { connector } = w.connect({ targets: (a) => [inPlaces(a, ['default', 'eu'])] });
  const i = await readInventory(connector, { pageSize: 1 });
  assert.deepEqual(i.nodes.filter((n) => n.kind === 'r2').map((n) => n.id), ['main/r2/api', 'main/r2/eu:api', 'main/r2/eu:eu-alpha', 'main/r2/web']);
  assert.deepEqual(i.edges.filter((e) => e.from === 'main/worker/web' && /FILES/.test(e.label)).map((e) => [e.label, e.to]), [['EU_FILES', 'main/r2/eu:api'], ['FILES', 'main/r2/web']]);
  assert.deepEqual(i.coverageGaps.map((g) => [g.code, g.about, g.detail.split(' ')[0]]), [
    ['BINDING_UNSUPPORTED', 'web', 'EVENTS'], ['BINDING_UNSUPPORTED', 'web', 'KEY'], ['BINDING_UNSUPPORTED', 'web', 'POOL'], ['JURISDICTION_NOT_AUTHORIZED', 'fedramp', 'the'], ['JURISDICTION_NOT_AUTHORIZED', 'fedramp-high', 'the'], ['JURISDICTION_NOT_AUTHORIZED', 'us', 'the'],
  ]);
  assert.ok(i.complete && i.gaps.length === 0);
  assert.deepEqual([...new Set(w.mock.sent.flatMap((s) => s.jurisdiction ?? []))].sort(), ['default', 'eu'], 'the others were not probed');
  assert.deepEqual(reconcile([{ target: 'main', kind: 'r2', name: 'api', jurisdiction: 'eu' }, { target: 'main', kind: 'r2', name: 'gone' }, { target: 'main', kind: 'r2', name: 'api', jurisdiction: 'us' }], i), { present: ['main/r2/eu:api'], missing: ['main/r2/gone'], unavailable: ['main/r2/us:api'], unexpected: ['main/r2/api', 'main/r2/eu:eu-alpha', 'main/r2/web'] });
});
test('one jurisdiction that fails is a gap, and the other one stays complete', async () => {
  for (const [status, want] of [[403, 'PROVIDER_AUTH'], [429, 'RATE_LIMITED'], [500, 'PROVIDER_UNAVAILABLE']] as const) {
    const w = new ConnectorWorld();
    const { connector } = w.connect({ targets: (a) => [inPlaces(a, ['default', 'eu'])], operations: ['r2.list'] });
    w.mock.fault = (r) => ('headers' in r && r.headers?.['cf-r2-jurisdiction'] === 'eu' ? json({ success: false, errors: [] }, status) : undefined);
    const i = await readInventory(connector);
    assert.deepEqual(i.nodes.filter((n) => n.kind === 'r2').map((n) => n.id), ['main/r2/api', 'main/r2/web']);
    assert.ok(!i.complete && i.gaps.some((g) => g.operation === 'r2.list' && g.about === 'eu' && g.code === want), String(status));
    assert.deepEqual(reconcile([{ target: 'main', kind: 'r2', name: 'eu-alpha', jurisdiction: 'eu' }], i).unavailable, ['main/r2/eu:eu-alpha'], 'unknown is not missing');
  }
});
test('two projects may share a bucket name in different jurisdictions, but not a bucket', async () => {
  const { assertSeparated } = await import('../security/profile.ts');
  const { profileOf } = await import('./world.ts');
  const { alpha } = new ConnectorWorld();
  const only = (project: string, j: Jurisdiction, more: Partial<Target> = {}) => profileOf(project, [{ alias: 'main', accountId: alpha.id, environment: 'production', credentialRef: 'alpha-read', r2Jurisdictions: [j], resources: { r2: entriesOf(alpha, 'r2', ['api'], [j]) }, ...more }]);
  assert.doesNotThrow(() => assertSeparated([only('project-a', 'default'), only('project-b', 'eu')]));
  assert.throws(() => assertSeparated([only('project-a', 'eu'), only('project-b', 'eu')]), { code: 'PROFILE_INVALID' });
  assert.throws(() => assertSeparated([only('project-a', 'default', { accountWide: true }), only('project-b', 'eu')]), { code: 'PROFILE_INVALID' });
});

// Host-only posture

test('every posture read works for trusted code, and its records stay in the host', async () => {
  for (const o of hostRegistry.operations) {
    const w = new ConnectorWorld();
    const { reader } = w.hostReader();
    const a = await reader.read(o.id, sampleInput(o));
    assert.ok(a.ok, `${o.id}: ${code(a)}`);
    assert.ok(!('data' in a) && a.records.use((items) => items.length > 0), o.id);
    assert.throws(() => JSON.stringify(a), { code: 'HOST_ONLY' });
    assert.ok(!/192\.0\.2|person@|ip\.src/.test(inspect(a, { depth: 9, showHidden: true }) + String(a.records)), o.id);
    const events = w.security.engine.audit.entries();
    assert.ok(!/192\.0\.2|person@|ip\.src|shared\.example/.test(JSON.stringify(events)), `${o.id}: no record in the audit`);
    assert.ok(JSON.stringify(events).includes('cloudflare.host-read'));
    assert.deepEqual(w.mock.writes, []);
  }
});
test('trusted code gets a copy, and only findings leave', async () => {
  const { reader } = new ConnectorWorld().hostReader();
  const a = await reader.read('posture.zone.rules.get', { target: 'main', zone: 'shared.example', phase: 'http_request_firewall_custom' });
  assert.ok(a.ok);
  const rule = a.records.use((items) => { const [r] = items[0]?.['rules'] as { expression: string }[]; const text = String(r?.expression); if (r) r.expression = 'changed'; return text; });
  assert.equal(rule, 'ip.src eq 192.0.2.77');
  assert.equal(a.records.use((items) => (items[0]?.['rules'] as { expression: string }[])[0]?.expression), rule);
});
test('no client can reach a host-only operation: not by name, tool, registry, grant or principal', async () => {
  const w = new ConnectorWorld();
  const { connector, grant, profile } = w.connect();
  const session = new McpSession(connector);
  const tools = toolsOf(connector);
  assert.ok(!connector.discover().some((d) => d.operation.exposure === 'host') && !JSON.stringify(tools).includes('posture'));
  for (const o of hostOperations) {
    assert.equal(code(await connector.invoke(o.id, sampleInput(o))), 'OPERATION_UNKNOWN');
    const answer = await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName(o.id), arguments: sampleInput(o), _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } });
    assert.ok(!/192\.0\.2|"items"/.test(JSON.stringify(answer)));
    assert.throws(() => createRegistry([o]), { code: 'OPERATION_INVALID' });
    // Without the mark it needs the client capability, and then it is no longer what the policy allows.
    const { exposure: _, ...open } = o;
    assert.throws(() => createRegistry([open as Operation]), { code: 'OPERATION_INVALID' });
  }
  assert.throws(() => createHostRegistry([op('workers.list')]), { code: 'OPERATION_INVALID' });
  assert.throws(() => w.open(profile, grant, { registry: hostRegistry }), { code: 'REGISTRY_INVALID' });
  const port: AuthorizationPort = { project: profile.project, binding: '', authorize: () => ({ allowed: false, code: 'X' }), recheck: () => null, visible: () => false, record: () => '' };
  assert.throws(() => createHostReader({ registry, profile, authorization: port, credentials: w.credentials, rest: w.mock, clock: w.clock, cursorKey: new Uint8Array(32), rendering: brokerRendering }), { code: 'REGISTRY_INVALID' });
  assert.throws(() => createConnector({ registry: hostRegistry, profile, authorization: port, credentials: w.credentials, rest: w.mock, clock: w.clock, cursorKey: new Uint8Array(32), rendering: brokerRendering }), { code: 'REGISTRY_INVALID' });
  assert.equal(w.mock.sent.length, 0);
  // An agent does not get the capability, whoever signs the grant.
  let read: { ok: boolean; code?: string } | null = null;
  try { read = await w.hostReader({ principal: 'agent:reviewer-1' }).reader.read('posture.dnssec.get', { target: 'main', zone: 'shared.example' }); } catch (e) { assert.match(String((e as { code?: string }).code), /./); }
  assert.ok(read === null || code(read) === 'NOT_AVAILABLE');
  assert.equal(w.mock.sent.length, 0);
});
test('a read of the whole account needs the word of the profile', async () => {
  const w = new ConnectorWorld();
  const { reader } = w.hostReader({ targets: (a) => [targetOf(a, 'main', 'alpha-posture', ['api'])] });
  for (const o of hostOperations.filter((x) => x.accountWide)) assert.equal(code(await reader.read(o.id, sampleInput(o))), 'NOT_AVAILABLE', o.id);
  assert.equal(w.mock.sent.length, 0);
  assert.equal(code(await reader.read('posture.dnssec.get', { target: 'main', zone: 'shared.example' })), 'OK');
  assert.equal(code(await reader.read('posture.dnssec.get', { target: 'main', zone: 'other.example' })), 'NOT_AVAILABLE');
  assert.equal(code(await reader.read('posture.zone.settings.get', { target: 'main', zone: 'shared.example', setting: 'ciphers' })), 'INPUT_INVALID');
});
test('a credential in a host-only record is a warning, but the own credential voids the answer', async () => {
  const w = new ConnectorWorld();
  const { reader } = w.hostReader();
  const settings = (text: string) => json({ success: true, errors: [], result: { bindings: [{ type: 'plain_text', name: 'K', text }] } });
  w.mock.fault = () => settings(`ghp_${'a'.repeat(36)}`);
  const a = await reader.read('posture.worker.settings.get', { target: 'main', worker: 'api' });
  assert.ok(a.ok && a.flags.includes('CREDENTIAL_IN_DATA'));
  w.mock.fault = () => settings('synthetic-credential-alpha');
  assert.equal(code(await reader.read('posture.worker.settings.get', { target: 'main', worker: 'api' })), 'RESPONSE_UNSAFE');
  assert.equal(new HostRecords([{ a: 1 }]).count, 1);
});

// Retry, budget and audit ports

const retrying = (w: ConnectorWorld, waits: number[], attempts = 3) => ({ retry: { attempts, maxWaitMs: 2000, sleep: async (ms: number) => { waits.push(ms); w.clock.advance(ms); } } });
test('a fault of the provider is tried again, with a limit; a refusal is not', async () => {
  const w = new ConnectorWorld();
  const waits: number[] = [];
  const { connector } = w.connect({ host: retrying(w, waits) });
  let left = 2;
  w.mock.fault = () => (left-- > 0 ? json({}, 503) : undefined);
  data(await connector.invoke('workers.list', { target: 'main' }));
  assert.deepEqual([waits, w.mock.sent.length], [[250, 500], 3]);
  for (const [status, sent, want] of [[503, 3, 'PROVIDER_UNAVAILABLE'], [403, 1, 'PROVIDER_AUTH'], [404, 1, 'NOT_FOUND'], [400, 1, 'PROVIDER_REFUSED']] as const) {
    const before = w.mock.sent.length;
    w.mock.fault = () => json({ success: false, errors: [] }, status);
    assert.deepEqual([code(await connector.invoke('workers.list', { target: 'main' })), w.mock.sent.length - before], [want, sent], String(status));
  }
});
test('a pause is kept: a short one is waited out, a long one ends the call', async () => {
  const w = new ConnectorWorld();
  const waits: number[] = [];
  const { connector } = w.connect({ host: retrying(w, waits) });
  let first = true;
  w.mock.fault = () => { if (!first) return undefined; first = false; return json({}, 429, { 'retry-after': '1' }); };
  data(await connector.invoke('workers.list', { target: 'main' }));
  assert.deepEqual(waits, [1000]);
  w.mock.fault = () => json({}, 429, { 'retry-after': '60' });
  const a = await connector.invoke('workers.list', { target: 'main' });
  assert.ok(!a.ok && a.code === 'RATE_LIMITED' && a.retryAfterMs === 60_000);
  assert.equal(waits.length, 1);
});
test('no second attempt after the authority, the credential or the call has ended', async () => {
  for (const end of ['authority', 'credential', 'call'] as const) {
    const w = new ConnectorWorld();
    const stop = new AbortController();
    const s = w.connect({ host: { retry: { attempts: 3, maxWaitMs: 2000, sleep: async () => {
      if (end === 'authority') w.clock.advance(48 * 3_600_000);
      else if (end === 'credential') { const claims = w.credentials.claims.get('alpha-read'); assert.ok(claims); w.credentials.claims.set('alpha-read', { ...claims, active: false }); } else stop.abort();
    } } } });
    w.mock.fault = () => json({}, 503);
    assert.equal(code(await s.connector.invoke('workers.list', { target: 'main' }, { signal: stop.signal })), { authority: 'AUTHORITY_ENDED', credential: 'CREDENTIAL_UNAVAILABLE', call: 'CANCELLED' }[end]);
    assert.equal(w.mock.sent.length, 1, end);
  }
});
test('a budget is reserved before the first request and settled with what was sent', async () => {
  const w = new ConnectorWorld();
  const log: unknown[] = [];
  let left = 2;
  const { connector } = w.connect({ host: { budget: { reserve: (use) => { log.push(['reserve', use.operationId, w.mock.sent.length]); return left-- > 0 ? 'r' : null; }, settle: (id, used) => { log.push(['settle', id, used.requests]); } } } });
  data(await connector.invoke('workers.list', { target: 'main' }));
  w.mock.fault = () => json({}, 500);
  assert.equal(code(await connector.invoke('workers.list', { target: 'main' })), 'PROVIDER_UNAVAILABLE');
  const before = w.mock.sent.length;
  assert.equal(code(await connector.invoke('workers.list', { target: 'main' })), 'BUDGET_EXHAUSTED');
  assert.equal(w.mock.sent.length, before);
  assert.deepEqual(log, [['reserve', 'workers.list', 0], ['settle', 'r', 1], ['reserve', 'workers.list', 1], ['settle', 'r', 1], ['reserve', 'workers.list', 2]]);
});
test('an audit port of the host gets counts and digests, and its failure withholds the answer', async () => {
  const w = new ConnectorWorld();
  const entries: Record<string, unknown>[] = [];
  const { connector } = w.connect({ host: { audit: { record: (e) => { entries.push(e); return 'receipt-1'; } } } });
  const a = await connector.invoke('zones.list', { target: 'main' });
  assert.ok(a.ok && a.receipt === 'receipt-1');
  assert.ok(!/shared\.example|synthetic-credential|192\.0\.2/.test(JSON.stringify(entries)));
  const broken = w.connect({ host: { audit: { record: () => { throw new Error('disk full'); } } } }).connector;
  assert.equal(code(await broken.invoke('zones.list', { target: 'main' })), 'INTERNAL');
});
test('one operation cannot use up the whole limit of a credential, and one group is one limit', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ limits: { requestsPerOperation: 2, requestsPerWindow: 3 } });
  const go = async (id: string) => code(await connector.invoke(id, { target: 'main' }));
  assert.deepEqual([await go('workers.list'), await go('workers.list'), await go('workers.list'), await go('zones.list'), await go('zones.list')], ['OK', 'OK', 'RATE_LIMITED', 'OK', 'RATE_LIMITED']);
});

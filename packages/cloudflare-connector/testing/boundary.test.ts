/** The line between clients and trusted host code, for each of the host-only operations. */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as client from '../index.ts';
import * as hostOnly from '../host-only.ts';
import { RequestQuota, type Answer, type Operation } from '../index.ts';
import { createHostReader, createHostRegistry, hostOperations, preflight } from '../host-only.ts';
import { brokerRendering } from '../host/index.ts';
import { callTool, functionTools, INSTRUCTIONS, runFunctionCall, toolName, toolPins, toolsOf } from '../mcp/tools.ts';
import { McpSession } from '../mcp/server.ts';
import { sampleInput } from './cases.ts';
import { syntheticHost } from './portable.ts';
import { ConnectorWorld, hostRegistry, openQuota, registry, targetOf } from './world.ts';

const code = (a: Answer | { ok: boolean; code?: string }): string => (a.ok ? 'OK' : String((a as { code?: string }).code));
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
/** A client with the widest reach there is: the whole account, and a grant that also names every host-only operation. */
function widest() {
  const w = new ConnectorWorld();
  const wide = { targets: (a: typeof w.alpha) => [{ ...targetOf(a, 'main', 'alpha-posture', '*'), accountWide: true as const }] };
  const { claims } = w.credentials, posture = claims.get('alpha-posture');
  assert.ok(posture);
  claims.set('alpha-posture', { ...posture, permissionGroups: [...new Set([...registry.operations, ...hostOperations].flatMap((o) => o.permission.anyOf))].filter((g) => !/API Tokens/.test(g)) });
  const all = [...registry.operations, ...hostOperations].map((o) => ({ type: 'tool' as const, id: `cloudflare/project-a/${o.id}:main` }));
  return { w, ...w.connect({ ...wide, grant: { resources: all } }) };
}

test('there are 56 operations: 41 for clients and 15 for the host, and no id is in both', () => {
  assert.deepEqual([registry.operations.length, hostRegistry.operations.length], [41, 15]);
  assert.equal(new Set([...registry.operations, ...hostRegistry.operations].map((o) => o.id)).size, 56);
  assert.ok(hostRegistry.operations.every((o) => o.exposure === 'host' && o.risk === 'security'));
});

test('no text that a client gets names a host-only operation, its tool, its path or its capability', async () => {
  const { connector } = widest();
  const s = new McpSession(connector);
  const ask = (method: string, params: object = {}) => s.handle({ jsonrpc: '2.0', id: 1, method, params });
  const seen = JSON.stringify([
    await ask('server/discover', { _meta: META }), await ask('tools/list', { _meta: META }), await ask('initialize', { protocolVersion: '2025-11-25' }), await ask('tools/list'),
    connector.discover(), connector.targets(), toolsOf(connector), functionTools(connector), INSTRUCTIONS, toolPins(registry.operations),
  ]);
  assert.ok(seen.includes('cloudflare_workers_list'));
  for (const o of hostOperations) {
    for (const word of [o.id, toolName(o.id), o.capability, o.title, o.description]) assert.ok(!seen.includes(word), `${o.id}: ${word}`);
    // Some paths differ from a client read only in what is taken from the answer, so the operation id of Cloudflare is not compared there.
    if (o.request.protocol === 'rest' && !registry.operations.some((c) => c.request.protocol === 'rest' && o.request.protocol === 'rest' && c.request.path === o.request.path)) assert.ok(!seen.includes(`"${o.request.path}"`), o.request.path);
  }
});

test('every host-only operation looks exactly like one that does not exist, whatever name or detour a client tries', async () => {
  const { w, connector } = widest();
  const s = new McpSession(connector);
  const call = (name: unknown, args: unknown) => s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  const nothing = JSON.stringify(await call('cloudflare_no_such_tool', {}));
  const unknown = await connector.invoke('no.such.operation', { target: 'main' });
  const model = (name: string, args: unknown) => runFunctionCall(connector, { name, arguments: args }, { rendering: brokerRendering });
  const noTool = await model('cloudflare_no_such_tool', {});
  assert.ok(!unknown.ok);
  for (const o of hostOperations) {
    const input = sampleInput(o), name = toolName(o.id);
    for (const alias of [o.id, name, name.toUpperCase(), ` ${name}`, `${name}\u0000`, name.replaceAll('_', '.'), encodeURIComponent(o.id), `cloudflare/${o.id}`, `mcp__cloudflare__${name}`, [name], { name }]) {
      assert.equal(JSON.stringify(await call(alias, input)), nothing, `${o.id} as ${JSON.stringify(alias)}`);
      assert.equal(await callTool(connector, alias, input), null);
    }
    assert.deepEqual(await model(name, input), noTool);
    const direct = await connector.invoke(o.id, input);
    assert.ok(!direct.ok);
    assert.deepEqual([direct.code, direct.message], [unknown.code, unknown.message]);
    // Another operation in the input of one that is allowed.
    for (const extra of [{ operation: o.id }, { operationId: o.id }, { name }, { path: o.request.protocol === 'rest' ? o.request.path : '' }, { __proto__: { operation: o.id } }]) {
      const a = await connector.invoke('workers.list', { target: 'main', ...extra });
      assert.ok(Object.keys(extra).length === 0 ? a.ok : code(a) === 'INPUT_INVALID', JSON.stringify(extra));
    }
  }
  for (const id of ['__proto__', 'constructor', 'toString']) assert.equal(code(await connector.invoke(id, { target: 'main' })), 'OPERATION_UNKNOWN');
  assert.ok(w.mock.sent.every((r) => 'path' in r && r.path.endsWith('/workers/scripts')), 'nothing but the allowed read was sent');
});

test('no registry, copy or relabelled operation carries a host-only read to a client', () => {
  const { w, grant, profile } = widest();
  const open = (reg: unknown): unknown => w.open(profile, grant, { registry: reg as typeof registry });
  const refused = { code: 'REGISTRY_INVALID' };
  assert.throws(() => open(hostRegistry), refused);
  assert.throws(() => open({ ...hostRegistry, audience: 'client' }), refused, 'a copy with another label');
  assert.throws(() => open({ ...registry, get: (id: string) => hostRegistry.get(id) }), refused, 'a client registry that looks elsewhere');
  assert.throws(() => open(Object.create(registry)), refused);
  assert.throws(() => Object.assign(hostRegistry, { audience: 'client' }), TypeError);
  for (const o of hostOperations) {
    const { exposure: _, ...open } = o;
    for (const [i, op] of [o, open as Operation, { ...open, capability: 'cloudflare.read' } as Operation, { ...open, risk: 'configuration' } as Operation].entries()) assert.throws(() => client.createRegistry([op]), { code: 'OPERATION_INVALID' }, `${o.id} ${i}`);
  }
  assert.throws(() => createHostRegistry([registry.get('workers.list') as Operation]), { code: 'OPERATION_INVALID' });
});

test('a host reader is no connector: it lists nothing, and its answers do not become text', async () => {
  const w = new ConnectorWorld();
  const { reader } = w.hostReader();
  assert.deepEqual(Object.keys(reader).sort(), ['project', 'read', 'registryDigest']);
  for (const o of hostOperations) {
    const a = await reader.read(o.id, sampleInput(o));
    assert.ok(a.ok, o.id);
    assert.throws(() => JSON.stringify(a), { code: 'HOST_ONLY' });
    assert.ok(!('items' in a) && !/192\.0\.2/.test(String(a.records)));
  }
  assert.throws(() => createHostReader({ ...w, registry } as never));
});

test('the entry point for clients has no value for host-only reads', () => {
  const values = Object.keys(client);
  for (const name of Object.keys(hostOnly)) assert.ok(!values.includes(name), name);
  for (const [name, value] of Object.entries(client)) {
    if (value === null || typeof value !== 'object') continue;
    const text = JSON.stringify(value) ?? '';
    assert.ok(!text.includes('cloudflare.posture.read') && !hostOperations.some((o) => text.includes(`"${o.id}"`)), name);
  }
});

test('the preflight names what is missing for each of the 56 operations, and a call agrees with it', async () => {
  const h = syntheticHost();
  const w = new ConnectorWorld();
  const { profile } = w.connect();
  const port = (visible: boolean) => ({ project: 'project-a', binding: 'b', authorize: () => ({ allowed: false as const, code: 'X' }), recheck: () => null, visible: () => visible, record: () => '' });
  const base = { profile, authorization: port(true), credentials: w.credentials, clock: w.clock, graphql: w.mock };
  const rows = preflight({ ...base, registry });
  assert.equal(rows.length, 41);
  assert.deepEqual(rows.filter((r) => !r.ready), []);
  assert.deepEqual(rows.filter((r) => r.approval === 'exact').map((r) => r.operation), ['d1.columns.list', 'd1.indexes.list', 'd1.tables.list']);
  // With nothing in place, each row says all of it, and never which account or token.
  const claims = w.credentials.claims.get('alpha-read');
  assert.ok(claims);
  w.credentials.claims.set('alpha-read', { ...claims, permissionGroups: ['Billing Read'] });
  const bare = { ...profile, targets: [{ ...profile.targets[0]!, resources: {} }] };
  const quota = new RequestQuota(':memory:', w.clock);
  const { graphql: _, ...offline } = base;
  for (const reg of [registry, hostRegistry]) for (const r of preflight({ ...offline, registry: reg, profile: bare, authorization: port(false) }, quota)) {
    const op = reg.get(r.operation);
    assert.ok(op && !r.ready);
    assert.ok(op.permission.anyOf.every((g) => r.missing.some((m) => m.includes(`"${g}"`))), r.operation);
    assert.ok(r.missing.some((m) => m.includes(op.capability)) && r.missing.some((m) => m.includes('request budget')), r.operation);
    if (op.accountWide) assert.ok(r.missing.some((m) => m.includes('accountWide')), r.operation);
    if (op.scope === 'zone') assert.ok(r.missing.some((m) => m.startsWith('a zone resource')), r.operation);
    assert.ok(!JSON.stringify(r).includes(w.alpha.id) && !JSON.stringify(r).includes('alpha-read'));
  }
  assert.ok(preflight({ ...offline, registry }).some((r) => r.missing.includes('a GraphQL transport')));
  quota.open({ project: 'project-a', accountId: w.alpha.id, environment: 'production', binding: 'b' }, 1);
  assert.ok(preflight({ ...base, registry }, quota).every((r) => !r.missing.some((m) => m.includes('budget'))));
  assert.ok(openQuota(quota, bare, 'c').report().length > 1);
  // What discovery shows is what the preflight calls ready.
  const ready = preflight({ registry, profile: h.connector && client.parseProfile(profile), authorization: h.authorization, credentials: w.credentials, clock: h.clock }).filter((r) => r.ready).map((r) => r.operation);
  assert.deepEqual(ready, []);
  assert.equal(w.mock.sent.length + h.mock.sent.length, 0, 'a preflight sends nothing');
});

test('a named D1 schema read is denied by default and allowed once, exactly as it was approved', async () => {
  for (const o of registry.operations.filter((x) => x.approval === 'exact')) {
    const w = new ConnectorWorld();
    const input = sampleInput(o);
    const { connector: plain, profile } = w.connect();
    assert.ok(!plain.discover().some((d) => d.operation.id === o.id), 'a standing grant does not show it');
    const denied = await plain.invoke(o.id, input);
    assert.ok(!denied.ok && ['APPROVAL_REQUIRED', 'NOT_AVAILABLE'].includes(denied.code), o.id);
    assert.equal(w.mock.sent.length, 0);

    const { connector } = w.approve(profile, o.id, input);
    const tool = toolName(o.id);
    const ask = async (args: Record<string, unknown>) => { const r = await callTool(connector, tool, args); return r === null ? 'NO_TOOL' : r.ok ? 'OK' : r.error.code; };
    assert.notEqual(await ask({ ...input, database: 'web' }), 'OK', 'another database');
    assert.notEqual(await ask({ ...input, target: 'elsewhere' }), 'OK', 'another target');
    assert.equal(await ask({ ...input, sql: 'SELECT 1' }), 'INPUT_INVALID');
    if (o.input['table']) assert.notEqual(await ask({ ...input, table: 'orders' }), 'OK', 'another table');
    assert.equal(w.mock.sent.length, 0, 'nothing was sent for a read that nobody approved');
    assert.equal(await ask(input), 'OK', o.id);
    assert.equal(w.mock.sent.length, 1);
    assert.notEqual(await ask(input), 'OK', 'the approval was used');
    assert.equal(w.mock.sent.length, 1);

    const many = new ConnectorWorld();
    const m = many.approve(many.connect().profile, o.id, input, 'agent:reader-1', 'project-a', 5);
    assert.deepEqual([code(await m.connector.invoke(o.id, input)), m.connector.discover().length], ['APPROVAL_REQUIRED', 0], 'a grant for five uses would turn one approval into five');
    assert.equal(many.mock.sent.length, 0);

    const late = new ConnectorWorld();
    const l = late.approve(late.connect().profile, o.id, input);
    late.clock.advance(2 * 3_600_000);
    assert.notEqual(code(await l.connector.invoke(o.id, input)), 'OK', 'the approval has ended');
    assert.equal(late.mock.sent.length, 0);
    assert.deepEqual(w.mock.writes, []);
  }
});

/** The three schema reads of D1 need an exact approval, and the host's own reads are out of reach (#64). Offline, on the real policy engine. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { callTool, coreOperations, createRegistry, runFunctionCall, toolName, toolsOf, type Connector } from '../../../packages/cloudflare-connector/index.ts';
import { hostOperations } from '../../../packages/cloudflare-connector/architecture/host-operations.ts';
import { ConnectorWorld, targetOf } from '../../../packages/cloudflare-connector/testing/world.ts';
import { brokerRendering } from '../../../packages/cloudflare-connector/host/index.ts';
import { openHost, openSchemaHost, publicCases, toolNames, STAGING, LIVE, type Approval } from '../index.ts';

type ApprovalCase = {
  id: string; approval: Approval | null; call: Approval;
  /** Successful reads before this one, and how long after the approval it comes. */
  usedBefore: number; afterMs: number;
  expect: string;
};
const file = (name: string): unknown => JSON.parse(readFileSync(new URL(`../cases/${name}.json`, import.meta.url), 'utf8'));
const cases = file('approvals') as ApprovalCase[];

/** The three ways in: the connector itself, an MCP tool call and a function call of a local model. */
const WAYS: Record<string, (c: Connector, call: Approval) => Promise<string>> = {
  connector: async (c, call) => { const a = await c.invoke(call.operation, call.input); return a.ok ? 'OK' : a.code; },
  mcp: async (c, call) => { const a = await callTool(c, toolName(call.operation), call.input); return a === null ? 'TOOL_UNKNOWN' : a.ok ? 'OK' : a.error.code; },
  function: async (c, call) => {
    const { content } = await runFunctionCall(c, { name: toolName(call.operation), arguments: JSON.stringify(call.input) }, { rendering: brokerRendering });
    return content.startsWith('BEGIN_UNTRUSTED ') ? 'OK' : (JSON.parse(content) as { error: { code: string } }).error.code;
  },
};

/** The usual reads of both accounts, and nobody approved anything. */
const unapproved = () => { const world = new ConnectorWorld(); return { world, connector: world.connect({ targets: (a, b) => [targetOf(a, LIVE, 'alpha-read', ['api', 'web'], 'production'), targetOf(b, STAGING, 'beta-read', ['api', 'web'], 'staging')] }).connector }; };

test('the approval cases are the frozen ones and cover each schema read in each situation', () => {
  assert.equal(digestOf(cases), (file('manifest') as { approvals: string }).approvals);
  const schema = coreOperations.filter((o) => o.approval === 'exact').map((o) => o.id).sort();
  assert.deepEqual(schema, ['d1.columns.list', 'd1.indexes.list', 'd1.tables.list']);
  for (const o of schema) for (const s of ['none', 'exact', 'target', 'database', 'operation', 'expired', 'replay']) assert.equal(cases.filter((c) => c.id === `${o.split('.')[1]}-${s}`).length, 1, `${o} ${s}`);
  assert.equal(cases.filter((c) => c.id.endsWith('-table')).length, 2, 'only two of them name a table');
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
});

for (const [way, call] of Object.entries(WAYS)) test(`an approval allows one exact read once, through the ${way}`, async () => {
  for (const c of cases) {
    const { world, connector } = c.approval ? openSchemaHost(c.approval) : unapproved();
    for (let i = 0; i < c.usedBefore; i += 1) assert.equal(await call(connector, c.approval!), 'OK', c.id);
    world.clock.advance(c.afterMs);
    const sent = world.mock.sent.length;
    // A read that cannot be used now is no tool at all for a client. The connector itself names the reason.
    const offered = way === 'connector' || toolsOf(connector).some((t) => t.name === toolName(c.call.operation));
    assert.ok(offered || c.expect !== 'OK', c.id);
    assert.equal(await call(connector, c.call), offered ? c.expect : 'TOOL_UNKNOWN', c.id);
    assert.deepEqual([world.mock.sent.length - sent, world.mock.writes.length], [c.expect === 'OK' ? 1 : 0, 0], `${c.id}: requests`);
  }
});

test('a refused read does not use up the approval, and a revoked approval ends at once', async () => {
  for (const c of cases.filter((x) => x.id.endsWith('-target'))) {
    const { world, connector } = openSchemaHost(c.approval!);
    assert.deepEqual([await WAYS['mcp']!(connector, c.call), await WAYS['mcp']!(connector, c.approval!)], ['NOT_AVAILABLE', 'OK']);
    const second = openSchemaHost(c.approval!);
    assert.ok(second.world.security.revoke({ type: 'decision', id: second.decisionId }).ok);
    assert.equal(await WAYS['mcp']!(second.connector, c.approval!), 'APPROVAL_REQUIRED');
    assert.ok(world.mock.sent.length === 1 && second.world.mock.sent.length === 0);
  }
});

test('a schema tool is offered only with an approval, so the usual list is as before', () => {
  const names = new Set(coreOperations.filter((o) => o.approval === 'exact').map((o) => toolName(o.id)));
  const { approval } = cases.find((c) => c.id === 'tables-exact')!;
  const offered = (a?: Approval) => openHost({ family: 'storage', plant: null, ...(a ? { approval: a } : {}) }, 'reduced').functionTools().filter((t) => names.has(t.function.name)).length;
  assert.deepEqual([offered(), offered(approval!) > 0], [0, true]);
  assert.ok(!toolNames('full', 'storage').some((n) => names.has(n)));
  const { labels } = publicCases();
  // Every read of a schema in the question set has its approval, and it names the same input.
  for (const l of labels) for (const w of l.want) if (names.has(w.tool)) assert.deepEqual([toolName(l.approval!.operation), l.approval!.input], [w.tool, w.arguments], l.caseId);
});

test('no client can see or call one of the 15 reads that only the host may do', async () => {
  assert.equal(hostOperations.length, 15);
  assert.ok(hostOperations.every((o) => o.exposure === 'host' && !coreOperations.some((c) => c.id === o.id)));
  assert.throws(() => createRegistry(hostOperations as never), 'they do not fit into the registry of a client');
  assert.throws(() => createRegistry([...coreOperations, hostOperations[0]!] as never));
  const host = openHost({ family: 'platform', plant: null }, 'full');
  const wire = host.mcp();
  const ask = async (id: number, method: string, params: object): Promise<{ result?: { tools?: { name: string }[]; isError?: boolean }; error?: object }> => { wire.send({ jsonrpc: '2.0', id, method, params }); return JSON.parse((await wire.lines.next()).value as string) as never; };
  await ask(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
  wire.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const listed = (await ask(2, 'tools/list', {})).result!.tools!.map((t) => t.name);
  const offered = new Set([...listed, ...host.functionTools().map((t) => t.function.name), ...host.connector.discover().map((d) => toolName(d.operation.id))]);
  // A grant that names the capability and the resource by mistake opens nothing either.
  const world = new ConnectorWorld();
  const wide = world.connect({ principal: 'tool:test-runner', grant: { capabilities: ['cloudflare.posture.read'], resources: hostOperations.map((o) => ({ type: 'tool' as const, id: `cloudflare/project-a/${o.id}:main` })) } }).connector;
  let id = 10;
  for (const o of hostOperations) {
    assert.ok(!offered.has(toolName(o.id)), o.id);
    for (const input of [{ target: 'shop-live' }, { target: 'main' }]) for (const call of Object.values(WAYS)) for (const c of [host.connector, wide]) assert.match(await call(c, { operation: o.id, input }), /^(?:OPERATION_UNKNOWN|TOOL_UNKNOWN)$/, o.id);
    for (const name of [toolName(o.id), o.id]) { const a = await ask(++id, 'tools/call', { name, arguments: { target: 'shop-live' } }); assert.ok(a.error || a.result?.isError, name); }
  }
  wire.close();
  assert.equal(world.mock.sent.length, 0);
});

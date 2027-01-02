/**
 * What MCP clients and local runtimes need from the tool list, checked without any client or model:
 * the published limits of each interface, version negotiation, and pinned definitions.
 */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ERRORS, inputSchemaOf, outputSchemaOf, toolPins, type Answer, type Connector, type ErrorCode } from '../index.ts';
import { hostOperations } from '../host-only.ts';
import { brokerRendering } from '../host/index.ts';
import { sampleInput } from '../testing/cases.ts';
import { ConnectorWorld, registry } from '../testing/world.ts';
import { LEGACY_VERSIONS, McpSession, MODERN_VERSIONS } from './server.ts';
import { selectTools } from './profile.ts';
import { serveStdio } from './stdio.ts';
import { callTool, functionTools, runFunctionCall, TARGETS_TOOL, toolName, toolsOf } from './tools.ts';

type Rpc = { result?: any; error?: { code: number; message: string; data?: any } };
const meta = (version = '2026-07-28') => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } });
const ask = async (s: McpSession, method: string, params: object = {}): Promise<Rpc> => (await s.handle({ jsonrpc: '2.0', id: 1, method, params })) as Rpc;
const PINS = JSON.parse(readFileSync(new URL('../contracts/tool-pins.json', import.meta.url), 'utf8')) as { tools: Record<string, string> };

/** Every schema inside a schema. */
const nodes = (v: unknown): Record<string, unknown>[] => (v === null || typeof v !== 'object' ? [] : [...(Array.isArray(v) ? [] : [v as Record<string, unknown>]), ...Object.values(v).flatMap(nodes)]);

test('the tool list keeps to what Claude Code, Codex and local runtimes accept', () => {
  const { connector } = new ConnectorWorld().connect();
  const tools = toolsOf(connector);
  assert.equal(tools.length, 39);
  for (const t of tools) {
    // Both prefix the name with the server: `mcp__cloudflare__` has 17 characters, and model interfaces allow 64.
    assert.ok(/^[a-zA-Z0-9_-]+$/.test(t.name) && `mcp__cloudflare__${t.name}`.length <= 64, `${t.name} is ${t.name.length} long`);
    // Hosted model interfaces refuse a union at the top of an input schema.
    assert.equal(t.inputSchema['type'], 'object');
    for (const key of ['oneOf', 'anyOf', 'allOf', '$ref', '$defs']) assert.ok(!(key in t.inputSchema), `${t.name} ${key}`);
    assert.equal(t.inputSchema['additionalProperties'], false);
    assert.equal(t.outputSchema?.['type'], 'object');
    // A chat template of a local model knows simple types only, so no input uses a union or a reference.
    for (const n of nodes(t.inputSchema['properties'])) assert.ok(!('anyOf' in n || '$ref' in n || Array.isArray(n['type'])), t.name);
    for (const p of Object.values(t.inputSchema['properties'] as Record<string, { description?: string }>)) assert.ok((p.description ?? '').length > 0, `${t.name}: every input has a description`);
    assert.ok(t.description.length > 0 && t.description.length <= 1024, `${t.name}: ${t.description.length}`);
    assert.deepEqual(t.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  }
  assert.deepEqual(functionTools(connector).map((f) => [f.type, f.function.name, f.function.parameters]), tools.map((t) => ['function', t.name, t.inputSchema]));
  assert.deepEqual(toolsOf(connector), tools, 'the order and the text are the same each time');
});

test('a version is negotiated and never guessed', async () => {
  const { connector } = new ConnectorWorld().connect();
  for (const v of LEGACY_VERSIONS) assert.equal((await ask(new McpSession(connector), 'initialize', { protocolVersion: v })).result.protocolVersion, v);
  // An older client that names a newer or unknown version gets the newest one that starts with `initialize`.
  for (const v of ['2026-07-28', '2024-11-05', '']) assert.equal((await ask(new McpSession(connector), 'initialize', { protocolVersion: v })).result.protocolVersion, LEGACY_VERSIONS[0]);
  for (const bad of [undefined, 5, null]) assert.equal((await ask(new McpSession(connector), 'initialize', { protocolVersion: bad })).error?.code, -32602);
  const s = new McpSession(connector);
  for (const method of ['tools/list', 'tools/call', 'server/discover']) for (const v of ['2025-11-25', '2027-01-01', 'x'.repeat(500)]) {
    const { error } = await ask(s, method, meta(v));
    assert.deepEqual([error?.code, error?.data.supported, error?.data.requested.length <= 40], [-32022, [...MODERN_VERSIONS], true]);
  }
  // Having asked in one form does not open the other one.
  assert.ok((await ask(s, 'tools/list', meta())).result);
  assert.equal((await ask(s, 'tools/list')).error?.code, -32600);
});

test('invalid discovery protocol never wakes the credential provider', async () => {
  const { connector } = new ConnectorWorld().connect();
  let refreshed = 0;
  const session = new McpSession({ ...connector, refresh: async () => { refreshed += 1; } });
  assert.equal((await ask(session, 'tools/list')).error?.code, -32600);
  assert.equal((await ask(session, 'tools/list', meta('unsupported'))).error?.code, -32022);
  assert.equal(refreshed, 0);
  assert.ok((await ask(session, 'tools/list', meta())).result);
  assert.equal(refreshed, 1);
});

test('a pinned schema that changes after startup disappears from discovery', async () => {
  const { connector } = new ConnectorWorld().connect();
  let changed = false;
  const wrapped: Connector = { ...connector, discover: (wanted) => connector.discover(wanted).map((d) =>
    changed && d.operation.id === 'workers.list' ? { ...d, inputSchema: { ...d.inputSchema, title: 'changed schema' } } : d) };
  const session = new McpSession(wrapped, { pins: PINS.tools });
  assert.ok((await ask(session, 'tools/list', meta())).result.tools.some((t: { name: string }) => t.name === 'cloudflare_workers_list'));
  changed = true;
  assert.ok(!(await ask(session, 'tools/list', meta())).result.tools.some((t: { name: string }) => t.name === 'cloudflare_workers_list'));
  const called = await callTool(wrapped, 'cloudflare_workers_list', { target: 'main' }, { pins: PINS.tools });
  assert.ok(called && !called.ok && called.error.code === 'TOOL_CHANGED');
});

test('the pinned definitions are current, and a pin covers text, schemas and request', () => {
  assert.deepEqual(PINS.tools, toolPins(registry.operations), 'a tool changed: review it, then run node packages/cloudflare-connector/tools/docs.ts');
  assert.equal(Object.keys(PINS.tools).length, 42, '41 operations and the list of targets');
  const [op] = registry.operations;
  assert.ok(op);
  const pin = (o: typeof op) => toolPins([o])[toolName(op.id)];
  for (const change of [{ description: 'x' }, { title: 'x' }, { capability: 'cloudflare.other' }, { result: { ...op.result, at: 'other' } }, { permission: { ...op.permission, anyOf: ['Other Read'] } }]) assert.notEqual(pin({ ...op, ...change } as typeof op), pin(op), JSON.stringify(change));
});

test('with pins, a server offers only pinned tools and does not start with a changed one', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect();
  const some = { [TARGETS_TOOL]: PINS.tools[TARGETS_TOOL] ?? '', cloudflare_workers_list: PINS.tools['cloudflare_workers_list'] ?? '' };
  const s = new McpSession(connector, { pins: some });
  const list = (await ask(s, 'tools/list', meta())).result;
  assert.deepEqual(list.tools.map((t: { name: string }) => t.name), [TARGETS_TOOL, 'cloudflare_workers_list']);
  assert.match(list._meta['vc.axal/toolsDigest'], /^sha256:/);
  assert.ok((await ask(s, 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' }, ...meta() })).result.structuredContent);
  assert.equal((await ask(s, 'tools/call', { name: 'cloudflare_kv_list', arguments: { target: 'main' }, ...meta() })).error?.code, -32602, 'a tool that nobody pinned does not exist');
  const wrong = { ...some, cloudflare_workers_list: 'sha256:0' };
  assert.throws(() => new McpSession(connector, { pins: wrong }), { code: 'TOOLS_CHANGED', message: /cloudflare_workers_list/ });
  // A tool that changes while the server runs, such as after a reload of the registry, is refused at the call.
  const r = await callTool(connector, 'cloudflare_workers_list', { target: 'main' }, { pins: wrong });
  assert.ok(r && !r.ok && r.error.code === 'TOOL_CHANGED');
  assert.equal(w.mock.sent.length, 1);
});

test('each error code reaches every interface with the same four fields, and nothing else', async () => {
  const { connector: real } = new ConnectorWorld().connect();
  for (const code of Object.keys(ERRORS) as ErrorCode[]) {
    const answer: Answer = { ok: false, code, message: ERRORS[code], retryable: code === 'RATE_LIMITED', retryAfterMs: code === 'RATE_LIMITED' ? 1000 : null, providerCodes: [10000], receipt: 'sha256:private' };
    const connector: Connector = { ...real, invoke: async () => answer };
    const want = { code, message: ERRORS[code], retryable: answer.retryable, retryAfterMs: answer.retryAfterMs };
    const { result } = await ask(new McpSession(connector), 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' }, ...meta() });
    assert.deepEqual([result.isError, JSON.parse(result.content[0].text), 'structuredContent' in result], [true, want, false], code);
    const local = await runFunctionCall(connector, { name: 'cloudflare_workers_list', arguments: { target: 'main' } }, { rendering: brokerRendering });
    assert.deepEqual(JSON.parse(local.content), { error: want });
    assert.ok(!JSON.stringify([result, local]).includes('private') && !JSON.stringify(result).includes('10000'));
  }
  // A fault inside the server is a protocol error without a reason.
  const broken: Connector = { ...real, invoke: async () => { throw new Error('secret detail'); } };
  const { error } = await ask(new McpSession(broken), 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' }, ...meta() });
  assert.deepEqual(error, { code: -32603, message: 'Internal error' });
});

test('every granted tool answers a sample call under both protocol generations', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect();
  const modern = new McpSession(connector), legacy = new McpSession(connector);
  await ask(legacy, 'initialize', { protocolVersion: '2025-06-18' });
  for (const { operation } of connector.discover()) {
    const call = { name: toolName(operation.id), arguments: sampleInput(operation) };
    const [a, b] = [(await ask(modern, 'tools/call', { ...call, ...meta() })).result, (await ask(legacy, 'tools/call', call)).result];
    assert.deepEqual([a.isError, b.isError, a.resultType, 'resultType' in b], [false, false, 'complete', false], operation.id);
    assert.deepEqual(a.structuredContent.items, b.structuredContent.items);
  }
});

test('stdio mock clients keep their paged or constrained views and recheck execution authority', { timeout: 15_000 }, async () => {
  const operation = 'cloudflare_kv_list';
  for (const client of ['Claude Code', 'Codex', 'local agent'] as const) {
    const w = new ConnectorWorld(), { connector, grant } = w.connect();
    const constrained = client !== 'Codex';
    const intent = { tasks: ['storage'] as const, text: 'List KV namespaces' };
    const choice = constrained
      ? (await selectTools(connector, intent, { maxBytes: 4000, outputSchemas: false })).choice
      : { tasks: intent.tasks };
    const options = { ...choice, discovery: { clock: w.clock, maxBytes: 4000, ...(constrained ? {} : { maxTools: 2 }) } };
    const input = new PassThrough(), output = new PassThrough();
    const responses = new Map<number, (answer: Rpc) => void>();
    let id = 0, pending = '';
    output.on('data', (chunk) => {
      const lines = (pending + String(chunk)).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const answer = JSON.parse(line) as Rpc & { id: number };
        responses.get(answer.id)?.(answer);
        responses.delete(answer.id);
      }
    });
    const serving = serveStdio(connector, { ...options, input, output });
    const rpc = (method: string, params: object = {}): Promise<Rpc> => {
      const requestId = ++id;
      return new Promise((resolve) => {
        responses.set(requestId, resolve);
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
      });
    };
    try {
      const metadata = client === 'local agent' ? meta() : {};
      if (client !== 'local agent') assert.equal((await rpc('initialize', { protocolVersion: LEGACY_VERSIONS[0] })).result.protocolVersion, LEGACY_VERSIONS[0]);
      const list = (await rpc('tools/list', metadata)).result;
      const seen = [...list.tools];
      if (client === 'Codex') {
        assert.ok(list.nextCursor);
        for (let cursor = list.nextCursor; cursor;) {
          const result = (await rpc('tools/list', { cursor })).result;
          seen.push(...result.tools); cursor = result.nextCursor;
        }
      }
      assert.deepEqual(seen, toolsOf(connector, choice), client);
      assert.ok(seen.some((tool) => tool.name === operation), client);
      if (client === 'local agent') assert.deepEqual(functionTools(connector, choice).map((tool) => tool.function.parameters), seen.map((tool) => tool.inputSchema));
      const params = { name: operation, arguments: { target: 'main' }, ...metadata };
      assert.equal((await rpc('tools/call', params)).result.isError, false);
      w.security.revoke({ type: 'grant', id: grant.id });
      assert.equal((await rpc('tools/call', params)).error?.code, -32602);
      assert.equal(w.mock.sent.length, 1);
      assert.deepEqual(w.mock.writes, []);
    } finally { input.end(); await serving; }
  }
});

test('host operations in a wrapped catalogue are neither listed nor dispatched through MCP', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), op = hostOperations[0]!;
  assert.equal(op.exposure, 'host');
  const wrapped: Connector = { ...connector, discover: () => [
    ...connector.discover(),
    { operation: op, targets: ['main'], inputSchema: inputSchemaOf(op, ['main']), outputSchema: outputSchemaOf(op) },
  ] };
  const session = new McpSession(wrapped);
  const discovered = (await ask(session, 'tools/list', meta())).result.tools;
  assert.ok(!discovered.some((tool: { name: string }) => tool.name === toolName(op.id)));
  assert.equal((await ask(session, 'tools/call', { ...meta(), name: toolName(op.id), arguments: { target: 'main' } })).error?.code, -32602);
  assert.equal(w.mock.sent.length, 0);
});

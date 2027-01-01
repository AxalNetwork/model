/** Fewer and shorter tools for a small context, and an answer before the client gives up. */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { compileSchema } from '../contracts.ts';
import type { Connector } from '../index.ts';
import { sampleInput } from '../testing/cases.ts';
import { json } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld, registry } from '../testing/world.ts';
import { McpSession, type McpOptions } from './server.ts';
import { serveStdio } from './stdio.ts';
import { callTool, functionTools, TARGETS_TOOL, TASKS, toolName, toolsOf, type Task } from './tools.ts';

type Rpc = { id?: number; result?: any; error?: { code: number; message: string; data?: any } };
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const ask = async (s: McpSession, method: string, params: object = {}, waitedMs = 0): Promise<Rpc> => JSON.parse(String(await s.text({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } }, waitedMs))) as Rpc;
const LIST = { name: 'cloudflare_workers_list', arguments: { target: 'main' } };
const tasks = Object.keys(TASKS) as Task[];

test('every operation belongs to a task, and a task offers only what is granted', () => {
  const { connector } = new ConnectorWorld().connect(), names = (choice: object) => toolsOf(connector, choice).map((t) => t.name);
  for (const o of registry.operations) assert.ok(tasks.some((t) => TASKS[t].some((begin) => o.id.startsWith(begin))), o.id);
  for (const t of tasks) {
    assert.ok(names({ tasks: [t] }).length > 1 && names({ tasks: [t] }).length <= 14, t);
    for (const begin of TASKS[t]) assert.ok(registry.operations.some((o) => o.id.startsWith(begin)), `${t}: nothing begins with ${begin}`);
  }
  assert.deepEqual(names({ tasks }), names({}));
  assert.deepEqual(names({ tasks: [] }), [TARGETS_TOOL]);
  assert.deepEqual(names({ tasks: ['ai'], tools: ['cloudflare_kv_list'] }).filter((n) => n.includes('_kv_')), ['cloudflare_kv_list'], 'both choices add up');
  // With a small grant, a task shows less and never more.
  const small = new ConnectorWorld().connect({ operations: ['workers.list', 'kv.list'] }).connector;
  assert.deepEqual(toolsOf(small, { tasks: ['workers', 'ai'] }).map((t) => t.name), [TARGETS_TOOL, 'cloudflare_workers_list']);
  for (const wrong of ['worker', 'toString', '']) {
    assert.throws(() => toolsOf(connector, { tasks: [wrong as Task] }), { code: 'TASK_UNKNOWN' });
    assert.throws(() => new McpSession(connector, { tasks: [wrong as Task] }), { code: 'TASK_UNKNOWN' });
  }
});

test('a tool outside the task cannot be called, whatever the client knows', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), s = new McpSession(connector, { tasks: ['storage'] });
  assert.equal((await ask(s, 'tools/call', LIST)).error?.code, -32602);
  assert.equal(await callTool(connector, LIST.name, LIST.arguments, { tasks: ['storage'] }), null);
  assert.equal(w.mock.sent.length, 0);
  assert.equal((await ask(s, 'tools/call', { name: 'cloudflare_kv_list', arguments: { target: 'main' } })).result.isError, false);
});

test('a short output schema has the same fields and accepts every result', async () => {
  const { connector } = new ConnectorWorld().connect(), full = toolsOf(connector), short = toolsOf(connector, { outputSchemas: 'compact' });
  /** The names of all fields, whatever is said about them. */
  const fields = (v: any): unknown => (v?.properties ? Object.fromEntries(Object.entries(v.properties).map(([k, x]) => [k, fields(x)])) : v?.items ? [fields(v.items)] : v?.anyOf?.[0]?.properties || v?.anyOf?.[0]?.items ? fields(v.anyOf[0]) : null);
  for (const [i, t] of full.entries()) assert.deepEqual([short[i]?.name, short[i]?.inputSchema, fields(short[i]?.outputSchema)], [t.name, t.inputSchema, fields(t.outputSchema)]);
  const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));
  assert.ok(bytes(short) < bytes(full) * 0.68, `${bytes(short)} of ${bytes(full)}`);
  for (const { operation } of connector.discover()) {
    const problems = compileSchema(short.find((t) => t.name === toolName(operation.id))!.outputSchema!), r = await callTool(connector, toolName(operation.id), sampleInput(operation));
    assert.ok(r?.ok, operation.id);
    assert.deepEqual(problems(r.data), [], operation.id);
    assert.ok(problems({ ...r.data, items: 'none' }).length > 0 && problems({ ...r.data, trust: 'trusted' }).length > 0, operation.id);
  }
  assert.throws(() => new McpSession(connector, { outputSchemas: 'short' as never }), { code: 'MCP_LIMITS_INVALID' });
});

test('a list that is too large for the context stops the start, and one that grows is an error and not a part', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), size = (o: McpOptions) => Buffer.byteLength(JSON.stringify(toolsOf(connector, o)));
  const choice: McpOptions = { tasks: ['workers'], outputSchemas: false }, exact = size(choice);
  assert.throws(() => new McpSession(connector, { ...choice, maxToolBytes: exact - 1 }), (e: Error & { code?: string }) => e.code === 'TOOLS_TOO_LARGE' && e.message.includes(String(exact)));
  assert.equal((await ask(new McpSession(connector, { ...choice, maxToolBytes: exact }), 'tools/list')).result.tools.length, toolsOf(connector, choice).length);
  // Later the grant covers more, with and without pages.
  for (const discovery of [undefined, { clock: w.clock, maxTools: 2 }]) {
    let more = false;
    const growing: Connector = { ...connector, discover: (wanted) => connector.discover(wanted).filter((d) => more || d.operation.id === 'workers.list') };
    const s = new McpSession(growing, { ...choice, maxToolBytes: exact - 1, ...(discovery ? { discovery } : {}) });
    assert.equal((await ask(s, 'tools/list')).result.tools.length, 2);
    more = true;
    assert.deepEqual((await ask(s, 'tools/list')).error?.data, { code: 'TOOLS_TOO_LARGE', tools: toolsOf(connector, choice).length, bytes: exact, maxBytes: exact - 1 });
    assert.equal((await ask(s, 'tools/call', LIST)).result.isError, false, 'calls go on');
  }
  assert.throws(() => functionTools(connector, { tasks: ['workers'], maxBytes: 1000 }), { code: 'TOOLS_TOO_LARGE' });
});

test('a call that takes too long is stopped and answered in time, in both protocols', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect();
  let stopped = 0;
  w.mock.fault = (_, how) => new Promise((resolve) => { how.signal.addEventListener('abort', () => { stopped += 1; resolve(json({}, 503)); }); });
  const s = new McpSession(connector, { callMs: 40 });
  const { result } = await ask(s, 'tools/call', LIST);
  assert.deepEqual([result.isError, result.resultType, JSON.parse(result.content[0].text)], [true, 'complete', { code: 'TIMEOUT', message: 'The provider did not answer in time.', retryable: true, retryAfterMs: null }]);
  assert.deepEqual([stopped, w.mock.sent.length], [1, 1], 'the request to the provider was stopped');
  await s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const old = (await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: LIST })) as Rpc;
  assert.deepEqual([old.result.isError, 'resultType' in old.result], [true, false]);
  // The place in the budget stays taken, because the request may have arrived.
  const last = w.security.engine.audit.entries().at(-1);
  assert.ok(JSON.stringify(last).includes('"requestsUnknown":1'), JSON.stringify(last));
  // The id is free again, and the next call works.
  w.mock.fault = null;
  assert.equal((await ask(s, 'tools/call', LIST)).result.isError, false);
  // A check of the credential that hangs holds up a list in the same way.
  const slow = new McpSession({ ...connector, refresh: () => new Promise(() => {}) }, { callMs: 20 });
  assert.deepEqual((await ask(slow, 'tools/list')).error?.data, { code: 'TIMEOUT' });
  assert.throws(() => new McpSession(connector, { callMs: 0 }), { code: 'MCP_LIMITS_INVALID' });
});

test('a call that waited too long sends nothing, and a cancelled one is not answered late', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), s = new McpSession(connector, { callMs: 100 });
  assert.equal(JSON.parse((await ask(s, 'tools/call', LIST, 100)).result.content[0].text).code, 'TIMEOUT');
  // With hardly any time left, a request would only cost a place. A call that did not wait may be as short as the host wants.
  const long = new McpSession(connector, { callMs: 60_000 });
  assert.equal(JSON.parse((await ask(long, 'tools/call', LIST, 59_100)).result.content[0].text).code, 'TIMEOUT');
  assert.equal(w.mock.sent.length, 0);
  assert.equal((await ask(long, 'tools/call', LIST, 50_000)).result.isError, false);
  assert.equal(w.mock.sent.length, 1);
  // Over stdio: one call hangs, and the others wait behind it.
  w.mock.fault = (_, how) => new Promise((resolve) => { how.signal.addEventListener('abort', () => resolve(json({}, 503))); });
  const input = new PassThrough(), output = new PassThrough(), got: Rpc[] = [], at = new Map<number, number>(), start = performance.now();
  output.on('data', (d) => { for (const l of String(d).split('\n').filter(Boolean)) { const m = JSON.parse(l) as Rpc; got.push(m); at.set(Number(m.id), performance.now() - start); } });
  const served = serveStdio(connector, { input, output, maxInFlight: 1, callMs: 500 });
  const send = (m: object): void => { input.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); };
  for (const id of [1, 2, 3, 4]) send({ id, method: 'tools/call', params: { ...LIST, _meta: META } });
  send({ id: 5, method: 'server/discover', params: { _meta: META } });
  send({ method: 'notifications/cancelled', params: { requestId: 3 } });
  while (got.length < 4) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(got.map((m) => m.id).sort(), [1, 2, 4, 5]);
  for (const id of [1, 2, 4]) { assert.equal(JSON.parse(got.find((m) => m.id === id)!.result.content[0].text).code, 'TIMEOUT'); assert.ok(at.get(id)! >= 390 && at.get(id)! < 5000, `${id} after ${at.get(id)}`); }
  assert.ok(got.find((m) => m.id === 5)!.result.capabilities);
  w.mock.fault = null;
  send({ id: 6, method: 'tools/call', params: { ...LIST, _meta: META } });
  while (got.length < 5) await new Promise((r) => setTimeout(r, 5));
  assert.equal(got.at(-1)?.result.isError, false);
  input.end();
  assert.deepEqual([(await served).undelivered, w.mock.sent.length], [0, 3], 'the one before, the one that hung, and the last one');
});

test('cancellation frees a slot even if an adapter ignores abort', { timeout: 5000 }, async () => {
  const { connector } = new ConnectorWorld().connect();
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  let first = true;
  const stuck: Connector = { ...connector, invoke: (...args) => {
    if (!first) return connector.invoke(...args);
    first = false;
    start();
    return new Promise(() => {});
  } };
  const session = new McpSession(stuck, { maxInFlight: 1, callMs: 30_000 });
  const call = session.handle({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { ...LIST, _meta: META } });
  await started;
  await session.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 21 } });
  assert.equal(await call, null);
  const next = await ask(session, 'tools/call', LIST);
  assert.equal(next.result.isError, false);
  session.close();
});

test('a waiting call is answered in its own time, also while the one before it does not stop', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = new ConnectorWorld(), { connector } = w.connect();
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  const stuck: Connector = { ...connector, invoke: () => { calls += 1; started(); return new Promise(() => {}); } };
  const input = new PassThrough(), output = new PassThrough(), replies: Rpc[] = [];
  output.on('data', (d) => { for (const l of String(d).split('\n').filter(Boolean)) replies.push(JSON.parse(l) as Rpc); });
  const callMs = 10_000;
  const served = serveStdio(stuck, { input, output, maxInFlight: 1, callMs });
  const send = (id: number): void => { input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { ...LIST, _meta: META } })}\n`); };
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  try {
    send(1);
    await firstStarted;
    send(2); send(3);
    await turn();
    t.mock.timers.tick(callMs);
    await turn();
    assert.deepEqual(replies.map((reply) => reply.id), [2, 3], 'both waiting calls expire while the first call can still write its audit');
    t.mock.timers.tick(200);
    await turn();
    assert.deepEqual(replies.map((reply) => reply.id), [2, 3, 1]);
    assert.ok(replies.every((reply) => JSON.parse(reply.result.content[0].text).code === 'TIMEOUT'));
    assert.equal(calls, 1);
  } finally { t.mock.timers.reset(); input.end(); await served; }
});

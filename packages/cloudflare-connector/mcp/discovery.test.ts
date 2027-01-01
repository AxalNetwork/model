/** The tool list in pages: complete, inside its limits, and over as soon as anything about it changes. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { openSchemaHost, type Approval } from '../../../eval/connector/index.ts';
import { digestOf, ManualClock } from '../contracts.ts';
import { hostOperations } from '../host-only.ts';
import { brokerRendering } from '../host/index.ts';
import type { Connector } from '../index.ts';
import { measure, table } from '../tools/discovery-bench.ts';
import { ConnectorWorld, registry, targetOf } from '../testing/world.ts';
import type { DiscoveryLimits } from './discovery.ts';
import { McpSession, type McpOptions } from './server.ts';
import { serveStdio } from './stdio.ts';
import { callTool, functionTools, runFunctionCall, TARGETS_TOOL, toolName, toolPins, toolsOf } from './tools.ts';

type Rpc = { id?: unknown; result?: any; error?: { code: number; message: string; data?: any } };
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const DIGEST = 'vc.axal/toolsDigest';
const send = async (s: McpSession, method: string, params: object = {}, modern = true, id: string | number = 1): Promise<Rpc> => (await s.handle({ jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: META } : params })) as Rpc;
const list = (s: McpSession, cursor?: unknown, modern = true, id?: string | number) => send(s, 'tools/list', cursor === undefined ? {} : { cursor }, modern, id);
const session = (w: { clock: ManualClock }, connector: Connector, limits: Partial<DiscoveryLimits> = { maxTools: 5 }, more: McpOptions = {}) => new McpSession(connector, { ...more, discovery: { clock: w.clock, ...limits } });
const denied = (r: Rpc) => { assert.deepEqual([r.error?.code, r.error?.data, r.result], [-32602, { code: 'CURSOR_INVALID' }, undefined]); };
/** Follows the cursors to the end. */
async function walk(s: McpSession, modern = true, id: string | number = 1): Promise<Rpc[]> {
  const pages: Rpc[] = [];
  for (let cursor: string | undefined; ;) {
    const page = await list(s, cursor, modern, id);
    assert.ok(page.result, JSON.stringify(page.error));
    pages.push(page);
    if (page.result.nextCursor === undefined) return pages;
    cursor = page.result.nextCursor;
    assert.ok(pages.length < 100);
  }
}
const toolsIn = (pages: Rpc[]) => pages.flatMap((p) => p.result.tools as { name: string }[]);

test('the pages together are exactly the list without pages, for both generations and any limit', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect();
  const all = toolsOf(connector);
  for (const modern of [true, false]) {
    const start = async (limits?: Partial<DiscoveryLimits>) => { const s = limits ? session(w, connector, limits) : new McpSession(connector); if (!modern) await send(s, 'initialize', { protocolVersion: '2025-11-25' }, false); return s; };
    const [plain] = await walk(await start(), modern);
    assert.deepEqual([plain?.result.tools, 'nextCursor' in (plain?.result ?? {})], [all, false], 'without limits nothing changes');
    for (const limits of [{ maxTools: 1 }, { maxTools: 7 }, { maxTools: 39 }, { maxTools: 1000 }, { maxBytes: 5000 }, { maxBytes: 16_000 }, { maxBytes: 16_000, maxTools: 3 }, {}]) {
      const pages = await walk(await start(limits), modern);
      assert.deepEqual(toolsIn(pages), all, JSON.stringify(limits));
      assert.deepEqual([...new Set(pages.map((p) => p.result._meta[DIGEST]))], [digestOf(all)], 'each page names the digest of the whole list');
      for (const p of pages) {
        assert.ok(p.result.tools.length >= 1 && p.result.tools.length <= (limits.maxTools ?? 39));
        assert.ok(Buffer.byteLength(JSON.stringify(p)) <= (limits.maxBytes ?? Infinity), JSON.stringify(limits));
        if (modern) assert.deepEqual([p.result.resultType, p.result.ttlMs, p.result.cacheScope], ['complete', 0, 'private']);
      }
      if ('maxTools' in limits && !('maxBytes' in limits)) assert.equal(pages.length, Math.ceil(39 / Number(limits.maxTools)));
    }
  }
});

test('the limit covers the whole response at every size, also with a long request id', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect({ operations: ['account.get', 'workers.list', 'kv.list', 'd1.list'] });
  const all = toolsOf(connector), { nowMs } = w.clock;
  assert.equal(typeof nowMs, 'function');
  for (const id of [1, 'x'.repeat(700)]) for (let maxBytes = 1024; maxBytes < 16_000; maxBytes += 97) {
    const s = session(w, connector, { maxBytes }), first = await list(s, undefined, true, id);
    if (first.error) { assert.deepEqual([first.error.code, first.error.data.code, first.error.data.maxBytes, first.error.data.bytes > maxBytes], [-32603, 'TOOL_TOO_LARGE', maxBytes, true]); continue; }
    let seen = 0;
    for (let page = first; ; page = await list(s, page.result.nextCursor, true, id)) {
      if (page.error) { assert.equal(page.error.data.tool, all[seen]?.name, 'the tool that does not fit is named'); assert.ok(page.error.data.bytes > maxBytes); break; }
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= maxBytes);
      assert.deepEqual(page.result.tools, all.slice(seen, seen + page.result.tools.length), 'nothing is cut');
      seen += page.result.tools.length;
      if (!page.result.nextCursor) { assert.equal(seen, all.length); break; }
    }
  }
});

test('explicit paging fits the smaller of the page and message limits', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect();
  const session = new McpSession(connector, { discovery: { clock: w.clock, maxBytes: 8000 }, maxMessageBytes: 4096 });
  const result = await session.text({ jsonrpc: '2.0', id: 17, method: 'tools/list', params: { _meta: META } });
  assert.ok(result && Buffer.byteLength(result) <= 4096);
  const page = JSON.parse(result) as { result?: { tools: unknown[]; nextCursor: string } };
  assert.ok(page.result?.nextCursor && page.result.tools.length);
});

test('a page can be asked for twice, and gives the same tools', async () => {
  const w = new ConnectorWorld(), s = session(w, w.connect().connector);
  const { nextCursor } = (await list(s)).result;
  const [a, b] = [await list(s, nextCursor), await list(s, nextCursor)];
  assert.deepEqual(a, b);
  assert.notEqual(a.result.nextCursor, nextCursor);
});

test('a cursor that was changed, made up, too long, too old or from elsewhere does not open', async () => {
  const w = new ConnectorWorld(), { connector, profile, grant } = w.connect();
  const s = session(w, connector, { maxTools: 5, ttlMs: 60_000 });
  const cursor = String((await list(s)).result.nextCursor);
  assert.ok(cursor.length < 200 && !Buffer.from(cursor, 'base64url').toString('latin1').includes('cloudflare_'), 'it shows nothing');
  const flipped = Buffer.from(cursor, 'base64url');
  for (let i = 0; i < flipped.length; i += 1) { flipped[i]! ^= 1; denied(await list(s, flipped.toString('base64url'))); flipped[i]! ^= 1; }
  for (const bad of ['', '0', '5', cursor.slice(1), `${cursor}A`, `${cursor}=`, 'A'.repeat(100_000), null, 5, {}, [cursor]]) denied(await list(s, bad));
  // Another session over the same connector, another start of the host with the same grant, another principal, another project.
  denied(await list(session(w, connector), cursor));
  denied(await list(session(w, w.open(profile, grant)), cursor));
  denied(await list(session(w, w.connect({ principal: 'agent:coordinator-1' }).connector), cursor));
  denied(await list(session(w, w.connect({ project: 'project-b', targets: (_, b) => [targetOf(b, 'main', 'beta-read', ['api', 'web'])] }).connector), cursor));
  // A cursor of a read is no cursor of the list, and the other way round.
  const zones = await callTool(w.connect({ limits: {} }).connector, 'cloudflare_kv_list', { target: 'main', cursor });
  assert.ok(zones && !zones.ok && ['CURSOR_INVALID', 'INPUT_INVALID'].includes(zones.error.code));
  denied(await list(new McpSession(connector), cursor));
  assert.ok((await list(s, cursor)).result, 'none of this used it up');
  w.clock.advance(60_000);
  denied(await list(s, cursor));
});

test('a change between two pages ends the list, and nothing of the rest is shown', async () => {
  type Change = (w: ConnectorWorld, at: ReturnType<ConnectorWorld['connect']>) => void;
  const changes: Record<string, Change> = {
    'the grant was revoked': (w, { grant }) => { assert.ok(w.security.revoke({ type: 'grant', id: grant.id }).ok); },
    'the grant ended': (w) => w.clock.advance(25 * 3_600_000),
    'the credential is gone': (w) => w.credentials.claims.clear(),
    'the credential lost one permission': (w) => { const c = w.credentials.claims.get('alpha-read')!; w.credentials.claims.set('alpha-read', { ...c, permissionGroups: c.permissionGroups.filter((g) => !/Queues/.test(g)) }); },
  };
  for (const [what, change] of Object.entries(changes)) {
    const w = new ConnectorWorld(), at = w.connect(), s = session(w, at.connector, { maxTools: 5, ttlMs: 3_600_000 });
    const before = (await list(s)).result;
    change(w, at);
    denied(await list(s, before.nextCursor));
    const after = toolsIn(await walk(s));
    assert.deepEqual(after, toolsOf(at.connector), what);
    assert.ok(after.length < 39 && after[0]?.name === TARGETS_TOOL, what);
  }
  // A changed text, a new tool, a missing one and another order are all another list.
  const w = new ConnectorWorld(), { connector } = w.connect();
  const edits: ((d: ReturnType<Connector['discover']>) => ReturnType<Connector['discover']>)[] = [
    (d) => d.slice(1), (d) => d.slice(0, -1), (d) => [...d].reverse(), (d) => d.map((x, i) => (i === 30 ? { ...x, operation: { ...x.operation, description: 'changed' } } : x)),
    (d) => d.map((x, i) => (i === 30 ? { ...x, inputSchema: { ...x.inputSchema, required: [] } } : x)), (d) => d.map((x, i) => (i === 0 ? { ...x, outputSchema: {} } : x)),
  ];
  for (const [i, edit] of edits.entries()) {
    let now = connector.discover();
    const s = session(w, { ...connector, discover: () => now });
    const { nextCursor } = (await list(s)).result;
    now = edit(now);
    denied(await list(s, nextCursor));
    assert.ok((await list(s)).result, String(i));
  }
});

test('a session without a binding still keeps its cursors to itself', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), { binding, ...bare } = connector;
  assert.match(String(binding), /^sha256:/);
  assert.notEqual(binding, w.connect().connector.binding, 'each grant has its own');
  const cursor = (await list(session(w, bare))).result.nextCursor;
  denied(await list(session(w, bare), cursor));
});

test('limits that make no sense stop the server, and a client cannot choose its own', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect();
  for (const bad of [{ maxTools: 0 }, { maxTools: 1.5 }, { maxTools: Number.NaN }, { maxBytes: 100 }, { maxBytes: Infinity }, { ttlMs: 0 }, { ttlMs: 86_400_000 }, { clock: undefined as never }]) assert.throws(() => session(w, connector, bad), { code: 'DISCOVERY_INVALID' });
  const s = session(w, connector, { maxTools: 5 }, { tools: ['cloudflare_workers_list'] });
  for (const extra of [{ maxTools: 100 }, { tools: ['cloudflare_kv_list'] }, { limit: 100 }, { discovery: {} }]) assert.deepEqual((await send(s, 'tools/list', extra)).result.tools.map((t: { name: string }) => t.name), [TARGETS_TOOL, 'cloudflare_workers_list']);
});

test('a task profile takes tools away and never adds one, in the list and at the call', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect({ operations: ['workers.list', 'kv.list'] });
  // One granted, one real but not granted, one of the host, one that does not exist.
  const tools = ['cloudflare_workers_list', 'cloudflare_d1_list', toolName(hostOperations[0]!.id), 'cloudflare_nothing'];
  const s = session(w, connector, { maxTools: 1 }, { tools });
  assert.deepEqual(toolsIn(await walk(s)).map((t) => t.name), [TARGETS_TOOL, 'cloudflare_workers_list']);
  const call = async (name: string) => (await send(s, 'tools/call', { name, arguments: { target: 'main' } })).error?.code ?? 'OK';
  const got: unknown[] = [];
  for (const name of [...tools, 'cloudflare_kv_list']) got.push(await call(name));
  assert.deepEqual(got, ['OK', -32602, -32602, -32602, -32602]);
  const local = async (name: string) => (JSON.parse((await runFunctionCall(connector, { name, arguments: { target: 'main' } }, { rendering: brokerRendering, tools })).content.replace(/^BEGIN[^]*$/, '{}')) as { error?: { code: string } }).error?.code ?? 'OK';
  assert.deepEqual([await local('cloudflare_workers_list'), await local('cloudflare_kv_list')], ['OK', 'TOOL_UNKNOWN']);
  assert.equal(w.mock.sent.length, 2);
});

test('a list for a local model that is too large is an error with its size, and never a part of a list', () => {
  const { connector } = new ConnectorWorld().connect();
  const full = functionTools(connector), bytes = Buffer.byteLength(JSON.stringify(full));
  assert.deepEqual(functionTools(connector, { maxBytes: bytes }), full);
  assert.throws(() => functionTools(connector, { maxBytes: bytes - 1 }), { code: 'TOOLS_TOO_LARGE', message: `39 tools take ${bytes} bytes and the limit is ${bytes - 1}` });
  const few = functionTools(connector, { maxBytes: 4096, tools: ['cloudflare_workers_list', 'cloudflare_workers_settings_get'] });
  assert.deepEqual(few.map((f) => f.function.name), [TARGETS_TOOL, 'cloudflare_workers_list', 'cloudflare_workers_settings_get']);
});

test('without output schemas the list is small, and pins and results are as before', async () => {
  const w = new ConnectorWorld(), { connector } = w.connect(), pins = toolPins(registry.operations);
  const s = session(w, connector, { maxTools: 10 }, { pins, outputSchemas: false });
  const tools = toolsIn(await walk(s));
  assert.deepEqual(tools, toolsOf(connector).map(({ outputSchema: _, ...t }) => t));
  assert.ok(JSON.stringify(tools).length < JSON.stringify(toolsOf(connector)).length / 2);
  const { result } = await send(s, 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' } });
  assert.equal(result.structuredContent.items.length, 2);
  assert.throws(() => session(w, connector, {}, { outputSchemas: false, pins: { ...pins, cloudflare_workers_list: 'sha256:0' } }), { code: 'TOOLS_CHANGED' });
});

test('pages over stdio, for a client that starts with initialize', async () => {
  const w = new ConnectorWorld(), input = new PassThrough(), output = new PassThrough();
  const { connector } = w.connect(), served = serveStdio(connector, { input, output, discovery: { clock: w.clock, maxBytes: 12_000 } });
  let text = '', id = 0;
  output.on('data', (d) => { text += String(d); });
  const ask = async (method: string, params: object): Promise<Rpc> => { const from = text.split('\n').length; input.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`); while (text.split('\n').length === from) await new Promise((r) => setImmediate(r)); const line = text.split('\n')[from - 1]!; assert.ok(Buffer.byteLength(line) <= 12_000); return JSON.parse(line) as Rpc; };
  await ask('initialize', { protocolVersion: '2025-06-18' });
  const names: string[] = [];
  for (let cursor: string | undefined; ;) { const { result } = await ask('tools/list', cursor ? { cursor } : {}); names.push(...result.tools.map((t: { name: string }) => t.name)); cursor = result.nextCursor; if (!cursor) break; }
  assert.deepEqual(names, toolsOf(connector).map((t) => t.name));
  input.end(); await served;
});

test('an approved D1 read is listed on a page and works once, in every case of the shared approval set', async () => {
  const cases = JSON.parse(readFileSync(new URL('../../../eval/connector/cases/approvals.json', import.meta.url), 'utf8')) as { id: string; approval: Approval | null; call: Approval; usedBefore: number; afterMs: number; expect: string }[];
  assert.ok(cases.length >= 20);
  for (const c of cases) {
    const host = c.approval ? openSchemaHost(c.approval) : { world: new ConnectorWorld(), connector: null };
    const connector = host.connector ?? host.world.connect().connector, { world } = host;
    const s = session(world, connector, { maxTools: 1 });
    const call = async (a: Approval) => { const r = await send(s, 'tools/call', { name: toolName(a.operation), arguments: a.input }); return r.error ? 'TOOL_UNKNOWN' : r.result.isError ? JSON.parse(r.result.content[0].text).code : 'OK'; };
    for (let i = 0; i < c.usedBefore; i += 1) assert.equal(await call(c.approval!), 'OK');
    world.clock.advance(c.afterMs);
    const sent = world.mock.sent.length;
    const listed = toolsIn(await walk(s)).some((t) => t.name === toolName(c.call.operation));
    assert.equal(world.mock.sent.length, sent, 'a list sends nothing and uses up no approval');
    assert.equal(await call(c.call), listed ? c.expect : 'TOOL_UNKNOWN', c.id);
    assert.ok(listed || c.expect !== 'OK', c.id);
    assert.equal(world.mock.sent.length - sent, c.expect === 'OK' ? 1 : 0, c.id);
  }
});

test('no page, error or cursor names one of the 15 host-only operations', async () => {
  const w = new ConnectorWorld();
  const { connector } = w.connect({ grant: { capabilities: ['cloudflare.read'], resources: [...registry.operations, ...hostOperations].map((o) => ({ type: 'tool' as const, id: `cloudflare/project-a/${o.id}:main` })) } });
  const text = JSON.stringify([await walk(session(w, connector, { maxTools: 4 })), await list(session(w, connector, { maxBytes: 1024 })), await list(session(w, connector), 'x')]);
  assert.equal(hostOperations.length, 15);
  for (const o of hostOperations) for (const word of [o.id, toolName(o.id), o.title]) assert.ok(!text.includes(word), word);
});

test('the measured sizes in the guide are the ones of this version', async () => {
  const guide = readFileSync(new URL('../docs/mcp.md', import.meta.url), 'utf8');
  const rows = await measure(1);
  assert.ok(rows.every((r) => r.complete && r.largest <= (r.maxBytes ?? Infinity)));
  assert.ok(guide.includes(table(rows)), `docs/mcp.md needs this table:\n${table(rows)}`);
});

/** The stdio channel with clients that read slowly, stop reading, leave, or send too much. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import type { Connector } from '../index.ts';
import { ConnectorWorld } from '../testing/world.ts';
import { jsonBytes } from './json-size.ts';
import { serveStdio, type StdioOptions, type StdioReport } from './stdio.ts';

type Rpc = { id?: unknown; result?: any; error?: { code: number; message: string; data?: any } };
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const text = (id: unknown, method: string, params: object = {}): string => `${JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } })}\n`;
const ping = (id: unknown): string => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n`;
const workers = (id: unknown): string => text(id, 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' } });
const cancel = (requestId: unknown): string => `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } })}\n`;
const turns = async (n = 20): Promise<void> => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
/** How many whole lines there are, without reading them all again. */
const count = (raw: string): number => { let n = 0; for (let i = raw.indexOf('\n'); i >= 0; i = raw.indexOf('\n', i + 1)) n += 1; return n; };
const lines = (raw: string): Rpc[] => { assert.ok(raw === '' || raw.endsWith('\n'), 'the last line is whole'); return raw.split('\n').slice(0, -1).map((l) => JSON.parse(l) as Rpc); };

/** A client that takes one write at a time, and only when the test lets it. */
class Client extends Writable {
  raw = '';
  reading = false;
  #held: (() => void) | null = null;
  constructor(highWaterMark = 1) { super({ highWaterMark }); }
  override _write(chunk: Buffer, _: string, done: () => void): void { const take = () => { this.raw += chunk.toString('utf8'); done(); }; if (this.reading) setImmediate(take); else this.#held = take; }
  read(): void { this.reading = true; const held = this.#held; this.#held = null; held?.(); }
  /** Takes exactly one write. */
  step(): void { const held = this.#held; this.#held = null; held?.(); }
}
const SMALL = { maxMessageBytes: 8192, maxBufferedBytes: 40_000, maxBufferedReplies: 10, maxWaiting: 12, closeMs: 100 };
const open = (connector: Connector, client: Writable, more: Partial<StdioOptions> = {}) => { const input = new PassThrough({ highWaterMark: 1 << 24 }); return { input, done: serveStdio(connector, { input, output: client, ...SMALL, ...more }) }; };
const within = (r: StdioReport, o = SMALL): void => { assert.ok(r.peakBufferedBytes <= o.maxBufferedBytes && r.peakBufferedReplies <= o.maxBufferedReplies && r.peakWaiting <= o.maxWaiting, JSON.stringify(r)); };
/** Nothing of the server stays behind on the streams. */
const clean = (client: Writable): void => { for (const event of ['drain', 'error', 'close', 'finish']) assert.equal(client.listenerCount(event), 0, event); };

test('a client that stops reading stops the work, and gets every reply once when it goes on', async () => {
  const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client);
  input.write(Array.from({ length: 80 }, (_, i) => workers(i)).join(''));
  await turns(200);
  const sent = w.mock.sent.length;
  assert.ok(sent > 0 && sent <= SMALL.maxBufferedReplies, `${sent} calls ran`);
  await turns(200);
  assert.deepEqual([w.mock.sent.length, client.raw], [sent, ''], 'nothing more starts while nobody reads');
  client.read();
  while (count(client.raw) < 80) await turns(1);
  input.end();
  const r = await done;
  assert.deepEqual(lines(client.raw).map((l) => l.id), Array.from({ length: 80 }, (_, i) => i));
  assert.ok(lines(client.raw).every((l) => l.result.structuredContent.items.length === 2));
  assert.equal(w.mock.sent.length, 80, 'each call ran one time');
  assert.deepEqual([r.replies, r.undelivered], [80, 0]);
  within(r); clean(client);
});

test('the limit of bytes holds with replies near it, and also counts the calls that run', async () => {
  const limits = { ...SMALL, maxBufferedBytes: 20_000 };
  for (const slow of [false, true]) {
    const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client, limits);
    if (slow) w.mock.fault = async (_, __, answer) => { await turns(3); return answer(); };
    for (let i = 0; i < 10; i += 1) input.write(text(i, 'tools/call', { name: 'cloudflare_workers_deployments_list', arguments: { target: 'main', worker: 'api' } }));
    await turns(100);
    client.read(); while (count(client.raw) < 10) await turns(1);
    input.end();
    const r = await done;
    assert.ok(client.raw.length > 50_000 && r.peakBufferedBytes > 10_000);
    within(r, limits);
  }
});

test('a slow client gets whole messages with any size of its buffer', async () => {
  for (const highWaterMark of [1, 7, 100, 16_384]) {
    const w = new ConnectorWorld(), client = new Client(highWaterMark), { input, done } = open(w.connect().connector, client);
    for (let i = 0; i < 60; i += 1) input.write(i % 3 ? ping(i) : workers(i));
    while (count(client.raw) < 60) { client.step(); await turns(1); }
    input.end();
    const r = await done;
    assert.deepEqual(lines(client.raw).map((l) => l.id).sort((a, b) => Number(a) - Number(b)), Array.from({ length: 60 }, (_, i) => i));
    assert.equal(r.undelivered, 0); within(r); clean(client);
  }
});

test('an answer over the limit is a whole error, counted with its envelope and both copies, and runs once', async () => {
  const w = new ConnectorWorld({ extra: 40 }), { connector } = w.connect();
  const ask = async (maxMessageBytes: number, ...messages: string[]) => {
    const client = new Client(); client.read();
    const { input, done } = open(connector, client, { maxMessageBytes, maxBufferedBytes: 2_000_000 });
    input.write(messages.join(''));
    while (count(client.raw) < messages.length) await turns(1);
    input.end(); await done;
    return client.raw;
  };
  const history = (id: unknown) => text(id, 'tools/call', { name: 'cloudflare_workers_deployments_list', arguments: { target: 'main', worker: 'api' } });
  const whole = await ask(1_000_000, history('é'.repeat(100)));
  const size = Buffer.byteLength(whole) - 1, data = Buffer.byteLength(JSON.stringify(lines(whole)[0]!.result.structuredContent));
  assert.ok(size > 2 * data && size > lines(whole)[0]!.id!.toString().length + 2 * data + 100, 'both copies and the bytes of the id count');
  const limit = Math.max(size, 4096);
  assert.equal(size > 4096, true, String(size));
  assert.equal(await ask(limit, history('é'.repeat(100))), whole, 'exactly the limit is fine');
  const sent = w.mock.sent.length;
  const [small] = lines(await ask(limit - 1, history('é'.repeat(100))));
  assert.deepEqual([small?.result.isError, small?.result.resultType, JSON.parse(small?.result.content[0].text).code, 'structuredContent' in small!.result], [true, 'complete', 'RESULT_TOO_LARGE', false]);
  assert.equal(w.mock.sent.length, sent + 1, 'the read is not made again');
  // An older client, a list and an id that no answer could carry.
  const old = `${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } })}\n`, list = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`;
  // A refusal may come before an answer that takes longer.
  const answers = lines(await ask(4096, old, list, ping('x'.repeat(5000)))), listed = answers.find((l) => l.id === 1), long = answers.find((l) => l.id === undefined);
  assert.deepEqual([listed?.id, listed?.error?.code, listed?.error?.data.code, listed?.error?.data.maxBytes], [1, -32603, 'RESPONSE_TOO_LARGE', 4096]);
  assert.ok(listed?.error?.data.bytes > 50_000);
  assert.deepEqual([long?.id, long?.error?.code], [undefined, -32600]);
});

test('input in single bytes keeps every character', async () => {
  const client = new Client(); client.read();
  const { input, done } = open(new ConnectorWorld().connect().connector, client);
  const ids = ['日本', '😀', 'ü\u2028'];
  for (const b of Buffer.from(ids.map(ping).join(''))) input.write(Buffer.from([b]));
  while (count(client.raw) < 3) await turns(1);
  input.end(); await done;
  assert.deepEqual(lines(client.raw).map((l) => l.id), ids);
});

test('more calls than may run wait for their turn, and none is refused', async () => {
  const w = new ConnectorWorld(), client = new Client(); client.read();
  let now = 0, most = 0;
  const { input, done } = open(w.connect().connector, client, { maxInFlight: 3, maxBufferedBytes: 1_000_000 });
  w.mock.fault = async (_, __, answer) => { now += 1; most = Math.max(most, now); await turns(2); now -= 1; return answer(); };
  input.write(Array.from({ length: 50 }, (_, i) => workers(i)).join(''));
  while (count(client.raw) < 50) await turns(1);
  input.end();
  within(await done, { ...SMALL, maxBufferedBytes: 1_000_000 });
  assert.ok(lines(client.raw).every((l) => l.result?.isError === false));
  assert.equal(most, 3);
});

test('with a slow provider and the usual limits, a client that sends many calls at once gets data for each', async () => {
  const w = new ConnectorWorld(), client = new Client(), input = new PassThrough(); client.read();
  w.mock.fault = async (_, __, answer) => { await new Promise((r) => setTimeout(r, 5)); return answer(); };
  const done = serveStdio(w.connect().connector, { input, output: client });
  input.write(Array.from({ length: 40 }, (_, i) => workers(i)).join(''));
  while (count(client.raw) < 40) await turns(1);
  input.end(); await done;
  assert.ok(lines(client.raw).every((l) => l.result?.isError === false), client.raw.slice(0, 300));
});

test('thousands of small and broken messages in one piece stay inside the limits, read or not', async () => {
  for (const [name, message, good] of [['pings', (i: number) => ping(i), true], ['broken', () => '{"id":1,\n', false], ['no request', () => '[]\n', false], ['too long', () => `${'x'.repeat(300)}\n`, false]] as const) {
    const client = new Client(1000), { input, done } = open(new ConnectorWorld().connect().connector, client, { maxLineBytes: 200 });
    input.write(Array.from({ length: 5000 }, (_, i) => message(i)).join(''));
    await turns();
    assert.equal(client.raw, '');
    client.read();
    while (count(client.raw) < 5000) await turns(5);
    input.end();
    const r = await done;
    assert.ok(lines(client.raw).every((l, i) => (good ? l.id === i && l.result : l.error)), name);
    assert.deepEqual([r.replies, r.undelivered], [5000, 0], name);
    assert.ok(r.peakWaiting > 1, name); within(r); clean(client);
  }
});

test('reading stops when too many messages wait, so the pipe holds the client back', async () => {
  const client = new Client(), input = new PassThrough({ highWaterMark: 1000 }), done = serveStdio(new ConnectorWorld().connect().connector, { input, output: client, ...SMALL });
  let written = 0;
  while (written < 5000 && input.write(ping(written))) { written += 1; await turns(1); }
  assert.ok(written < 100, `${written} messages were taken`);
  await turns(50);
  assert.equal(input.writableNeedDrain, true);
  client.read(); await turns(100);
  assert.equal(input.writableNeedDrain, false);
  input.end(); await done;
});

test('a cancellation is seen while nobody reads: it stops a call, takes back a reply and drops what waits', async () => {
  const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client, { maxInFlight: 1 });
  let stopped = 0;
  input.write(ping('written') + ping('ready')); await turns();
  w.mock.fault = (_, o) => new Promise((__, reject) => o.signal.addEventListener('abort', () => { stopped += 1; reject(new Error('x')); }));
  input.write(workers('runs') + workers('waits') + ping('last')); await turns();
  assert.equal(w.mock.sent.length, 1);
  input.write(cancel('waits') + cancel('ready') + cancel('unknown') + cancel({ no: 'id' })); await turns();
  assert.deepEqual([stopped, w.mock.sent.length], [0, 1]);
  input.write(cancel('runs')); await turns();
  assert.deepEqual([stopped, w.mock.sent.length], [1, 1], 'the waiting call never started');
  // An id is free again after its cancellation.
  input.write(ping('ready')); client.read(); await turns();
  input.end();
  const r = await done;
  assert.deepEqual(lines(client.raw).map((l) => l.id), ['written', 'last', 'ready']);
  assert.deepEqual([r.replies, r.undelivered], [3, 0]); clean(client);
});

test('an id is refused while it runs, waits or has a reply that nobody took', async () => {
  const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client, { maxInFlight: 1 });
  input.write(ping(0) + workers('a')); await turns();
  input.write(workers('a')); await turns();
  w.mock.fault = async (_, __, answer) => { await turns(5); return answer(); };
  input.write(workers('b') + workers('b') + workers('c') + workers('c'));
  await turns(60); client.read(); await turns(60);
  input.end(); await done;
  assert.deepEqual(lines(client.raw).map((l) => [l.id, l.error?.code]), [[0, undefined], ['a', undefined], ['a', -32600], ['b', undefined], ['b', -32600], ['c', undefined], ['c', -32600]]);
  assert.equal(w.mock.sent.length, 3);
});

test('an id stays in use until the stream completes the write', async () => {
  const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client);
  try {
    input.write(workers('pending'));
    await turns(40);
    assert.ok(client.writableLength > 0);
    input.write(workers('pending'));
    await turns(40);
    assert.equal(w.mock.sent.length, 1);
    client.read();
    while (count(client.raw) < 2) await turns(1);
    input.write(workers('pending'));
    while (count(client.raw) < 3) await turns(1);
    assert.deepEqual(lines(client.raw).map((reply) => reply.error?.code ?? 0), [0, -32600, 0]);
    assert.equal(w.mock.sent.length, 2);
  } finally { client.read(); input.end(); await done; }
});

test('ill-formed UTF-8 is refused before dispatch and the next line still works', async () => {
  const w = new ConnectorWorld(), client = new Client(); client.read();
  const { input, done } = open(w.connect().connector, client);
  const buffer = Buffer.from(workers('broken-id'));
  buffer[buffer.indexOf('broken-id')] = 0xff;
  input.end(Buffer.concat([buffer, Buffer.from(workers('valid'))]));
  await done;
  assert.deepEqual(lines(client.raw).map((r) => [r.id, r.error?.code]), [[undefined, -32700], ['valid', undefined]]);
  assert.equal(w.mock.sent.length, 1);
});

test('a call that waits is decided when it starts: a grant withdrawn meanwhile sends nothing', async () => {
  const w = new ConnectorWorld(), client = new Client(), { connector, grant } = w.connect(), { input, done } = open(connector, client);
  input.write(Array.from({ length: 12 }, (_, i) => workers(i)).join('')); await turns(100);
  const sent = w.mock.sent.length;
  assert.ok(sent < 12);
  assert.ok(w.security.revoke({ type: 'grant', id: grant.id }).ok);
  client.read(); await turns(100); input.end(); await done;
  const answers = lines(client.raw);
  assert.deepEqual([answers.length, w.mock.sent.length, answers.filter((l) => l.error?.message === 'Unknown tool').length], [12, sent, 12 - sent]);
});

test('an approved D1 read is used once when its reply cannot be delivered, and not at all when it only waited', async () => {
  for (const starts of [true, false]) {
    const w = new ConnectorWorld(), { profile } = w.connect(), { connector } = w.approve(profile, 'd1.tables.list', { target: 'main', database: 'api' }), client = new Client();
    const { input, done } = open(connector, client, starts ? {} : { maxBufferedReplies: 1 });
    const read = (id: number) => text(id, 'tools/call', { name: 'cloudflare_d1_tables_list', arguments: { target: 'main', database: 'api' } });
    input.write(ping(0) + read(1) + read(2)); await turns(60);
    const { sent } = w.mock;
    assert.equal(sent.length, starts ? 1 : 0, 'the second call finds the approval used');
    const before = sent.length;
    client.destroy();
    const r = await done;
    assert.deepEqual([r.replies, r.undelivered, sent.length], [0, 3, before], 'nothing is tried again');
    // Another client asks for the same read.
    const next = new Client(); next.read();
    const again = open(connector, next); again.input.write(read(3)); await turns(60); again.input.end(); await again.done;
    assert.equal(lines(next.raw)[0]?.result?.isError === false, !starts, next.raw);
    assert.equal(sent.length, 1);
  }
});

test('when the client goes away, everything ends soon, and the audit has each call that ran', async () => {
  const unhandled: unknown[] = [], note = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', note);
  try {
    for (const how of ['destroyed', 'broken pipe', 'end of input'] as const) {
      const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client, { maxInFlight: 2 });
      input.write(Array.from({ length: 5 }, (_, i) => workers(i)).join('')); await turns(60);
      let stopped = 0;
      w.mock.fault = (_, o) => new Promise((__, reject) => o.signal.addEventListener('abort', () => { stopped += 1; reject(new Error('x')); }));
      input.write([5, 6, 7].map(workers).join('')); await turns(20);
      const sent = w.mock.sent.length, start = performance.now();
      if (how === 'destroyed') client.destroy(); else if (how === 'broken pipe') client.destroy(new Error('EPIPE')); else input.end();
      const r = await done;
      assert.ok(performance.now() - start < 2000, how);
      assert.equal(sent, 7, 'two calls run and one waits');
      // Without an error the client may still read, so what waits starts as long as there is room.
      if (how !== 'end of input') assert.equal(w.mock.sent.length, sent, 'nothing starts after the end');
      const ran = w.mock.sent.length;
      assert.equal(stopped, 2, 'the calls that ran were stopped');
      assert.equal(r.replies + r.undelivered, 8, how);
      assert.ok(r.undelivered > 0);
      const outcomes = w.security.engine.audit.entries('tool').map((e) => String((e as { outcome?: unknown }).outcome ?? JSON.stringify(e)));
      assert.equal(outcomes.length, ran, `${outcomes.length} audit entries for ${ran} calls, ${stopped} stopped`);
      assert.equal(input.destroyed, true);
      await turns();
      if (how !== 'end of input') clean(client);
      // The client is still there but reads nothing. An error that comes later must not end the process.
      else { client.destroy(new Error('late')); await turns(); }
    }
    assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', note); }
});

test('a broken input wakes a paused reader and prevents queued calls from starting', { timeout: 5000 }, async () => {
  const w = new ConnectorWorld(), client = new Client(), { input, done } = open(w.connect().connector, client, { maxWaiting: 1, maxBufferedReplies: 1 });
  input.write(workers(1) + workers(2) + workers(3));
  await turns(40);
  assert.equal(w.mock.sent.length, 1);
  input.destroy(new Error('synthetic input disconnect'));
  const r = await done;
  assert.equal(w.mock.sent.length, 1);
  assert.equal(r.replies, 0);
  assert.ok(r.undelivered >= 1);
  client.destroy(new Error('late disconnect'));
  await turns();
  clean(client);
});

test('wire sizing accounts exactly for long strings, quoting and nested data', () => {
  const value = { 'é"\n': ['\n"\u0000😀'.repeat(2048), '\ud800\ud800x\udfff'.repeat(4096), NaN, undefined, { '日本': 'ok' }], absent: undefined };
  assert.equal(jsonBytes(value), Buffer.byteLength(JSON.stringify(value)));
  assert.ok(jsonBytes(value, 4096) > 4096);
  const cyclic: Record<string, unknown> = {};
  cyclic.loop = cyclic;
  assert.throws(() => jsonBytes(cyclic), TypeError);
});

test('a script that sends all it wants and closes gets every answer', async () => {
  const w = new ConnectorWorld(), client = new Client(); client.read();
  const { input, done } = open(w.connect().connector, client, { maxMessageBytes: 200_000, maxBufferedBytes: 400_000, closeMs: 5000 });
  w.mock.fault = async (_, __, answer) => { await turns(3); return answer(); };
  input.end(ping(0) + text(1, 'server/discover') + text(2, 'tools/list') + workers(3) + workers(4));
  const r = await done;
  assert.deepEqual([lines(client.raw).map((l) => l.id), w.mock.sent.length, r.undelivered], [[0, 1, 2, 3, 4], 2, 0]);
});

test('ready work does not hide a cancellation', async () => {
  const w = new ConnectorWorld(), client = new Client(); client.read();
  const { input, done } = open(w.connect().connector, client, { maxBufferedReplies: 64, maxWaiting: 64 });
  input.write(Array.from({ length: 30 }, (_, i) => workers(i)).join('') + cancel(29)); await turns(3);
  input.write(cancel(28));
  for (let i = 0, before = w.mock.sent.length; i < 100; i += 1) { await turns(1); assert.ok(w.mock.sent.length <= before + 1, 'one call starts in one turn'); before = w.mock.sent.length; }
  input.end(); await done;
  assert.deepEqual([w.mock.sent.length, lines(client.raw).length], [28, 28]);
});

test('an already disconnected client does not need to send input to end the session', { timeout: 5000 }, async () => {
  const { connector } = new ConnectorWorld().connect(), client = new Client();
  client.destroy();
  const { input, done } = open(connector, client);
  assert.equal((await done).replies, 0);
  assert.equal(input.destroyed, true);
  clean(client);
});

test('a client that is gone from the start, and limits without sense', async () => {
  const { connector } = new ConnectorWorld().connect(), client = new Client(); client.destroy();
  const { input, done } = open(connector, client); input.write(ping(1));
  assert.deepEqual([(await done).replies, client.raw], [0, '']);
  for (const bad of [{ maxMessageBytes: 100 }, { maxMessageBytes: 8192, maxBufferedBytes: 8192 }, { maxBufferedReplies: 0 }, { maxWaiting: 0 }, { maxInFlight: 0 }, { closeMs: NaN }, { maxLineBytes: -1 }, { maxResultBytes: 1.5 }]) await assert.rejects(open(connector, new Client(), bad).done, { code: 'MCP_LIMITS_INVALID' }, JSON.stringify(bad));
});

test('a real process ends when its client reads nothing and closes the input', async () => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', './test/support/offline.ts', 'packages/cloudflare-connector/mcp/demo.ts', '--project', 'project-a'], { cwd: new URL('../../../', import.meta.url).pathname });
  child.stdout.pause();
  child.stdin.on('error', () => {});
  child.stdin.end(Array.from({ length: 40 }, (_, i) => text(i, 'tools/list')).join(''));
  const code = await new Promise((resolve) => { child.on('exit', resolve); });
  assert.equal(code, 1, 'it says that replies were not taken');
});

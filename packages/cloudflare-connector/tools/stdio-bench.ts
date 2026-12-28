/**
 * Compares the stdio channel with one that writes every reply at once, on the mock. It sends nothing to
 * Cloudflare.
 *
 *   node --expose-gc packages/cloudflare-connector/tools/stdio-bench.ts
 *
 * The buffered bytes are those that the server holds for the client: queued, and written but not taken.
 * Times and memory depend on the computer.
 */
import { PassThrough, Writable } from 'node:stream';
import type { Connector } from '../architecture/types.ts';
import { McpSession, type McpOptions } from '../mcp/server.ts';
import { serveStdio } from '../mcp/stdio.ts';
import { ConnectorWorld } from '../testing/world.ts';

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const message = (id: number, method: string, params: object = {}): string => `${JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: META } })}\n`;
const LIST = (i: number) => message(i, 'tools/list'), CALL = (i: number) => message(i, 'tools/call', { name: 'cloudflare_workers_list', arguments: { target: 'main' } });
type Case = { name: string; messages: number; make: (i: number) => string; options?: 'pages'; groups?: true; /** `stalled`: reads nothing until no more work happens. `leaves`: is gone then. */ client: 'fast' | 'slow' | 'stalled' | 'leaves' };
const CASES: readonly Case[] = [
  { name: 'whole tool list', messages: 40, make: LIST, client: 'fast' },
  { name: 'first page of 16 kB', messages: 40, make: LIST, options: 'pages', client: 'fast' },
  { name: 'calls at once', messages: 100, make: CALL, client: 'fast' },
  { name: 'small requests', messages: 5000, make: (i) => message(i, 'none'), client: 'fast' },
  { name: 'tool lists in groups, slow client', messages: 40, make: LIST, groups: true, client: 'slow' },
  { name: 'tool lists in groups, stalled client', messages: 200, make: LIST, groups: true, client: 'stalled' },
  { name: 'calls, client leaves', messages: 100, make: CALL, client: 'leaves' },
];
type Row = { name: string; way: 'before' | 'now'; asked: number; replies: number; refused: number; worked: number; peakBytes: number; peakReplies: number; medianMs: number; perSecond: number; heapMb: number };

class Client extends Writable {
  readonly at: number[] = [];
  refused = 0;
  readonly #speed: Case['client'];
  #held: (() => void) | null = null;
  going: boolean;
  constructor(speed: Case['client']) { super({ highWaterMark: 16_384 }); this.#speed = speed; this.going = speed === 'fast' || speed === 'slow'; }
  override _write(chunk: Buffer, _: string, done: () => void): void { const take = () => { this.at.push(performance.now()); if (chunk.includes('"isError":true') || chunk.includes('Too many requests')) this.refused += 1; done(); }; if (!this.going) this.#held = take; else if (this.#speed === 'slow') setTimeout(take, 5); else take(); }
  go(): void { this.going = true; this.#held?.(); }
}
/** What the server did until this change: each reply is written at once, whatever the stream says. */
async function atOnce(connector: Connector, input: PassThrough, output: Writable, options: McpOptions, seen: (bytes: number, replies: number) => void): Promise<void> {
  const session = new McpSession(connector, options);
  let replies = 0, held = 0, left = '';
  const jobs: Promise<void>[] = [];
  for await (const chunk of input) {
    const parts = (left + String(chunk)).split('\n'); left = parts.pop() ?? '';
    for (const p of parts) jobs.push(session.handle(JSON.parse(p)).then((r) => { if (!r || output.destroyed) return; const line = Buffer.from(`${JSON.stringify(r)}\n`); replies += 1; held += line.length; output.write(line, () => { replies -= 1; held -= line.length; }); seen(held, replies); }));
  }
  session.close();
  await Promise.all(jobs);
}
const heap = (): number => { const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
async function run(c: Case, way: Row['way']): Promise<Row> {
  const w = new ConnectorWorld(), { connector } = w.connect(), client = new Client(c.client), input = new PassThrough();
  const options: McpOptions = c.options ? { discovery: { clock: w.clock, maxBytes: 16_000 } } : {};
  let peakBytes = 0, peakReplies = 0, worked = 0;
  // Counts the work that was begun, also for lists, which send nothing to the provider.
  const counted: Connector = Object.create(connector, { discover: { value: () => { worked += 1; return connector.discover(); } }, invoke: { value: (...a: Parameters<Connector['invoke']>) => connector.invoke(...a) }, targets: { value: () => connector.targets() }, refresh: { value: undefined }, project: { value: connector.project }, binding: { value: connector.binding }, registryDigest: { value: connector.registryDigest } });
  const texts = Array.from({ length: c.messages }, (_, i) => c.make(i));
  (globalThis as { gc?: () => void }).gc?.();
  const before = heap();
  let most = before;
  const watch = setInterval(() => { most = Math.max(most, heap()); }, 2), start = performance.now();
  const served = way === 'now' ? serveStdio(counted, { ...options, input, output: client }).then((r) => { peakBytes = r.peakBufferedBytes; peakReplies = r.peakBufferedReplies; }) : atOnce(counted, input, client, options, (b, n) => { peakBytes = Math.max(peakBytes, b); peakReplies = Math.max(peakReplies, n); });
  if (!c.groups) input.write(texts.join(''));
  // Sends the next eight when the last eight are done, or when nothing happens any more.
  else for (let i = 0; i < texts.length; i += 8) { input.write(texts.slice(i, i + 8).join('')); for (let t = 0; t < 100 && worked < i + 8; t += 1) await new Promise((r) => setTimeout(r, 1)); await new Promise((r) => setTimeout(r, 1)); }
  const quiet = async () => { for (let last = -1; last !== worked;) { last = worked; await new Promise((r) => setTimeout(r, 250)); } };
  if (c.client === 'stalled' || c.client === 'leaves') await quiet();
  if (c.client === 'stalled') client.go();
  if (c.client === 'leaves') client.destroy(); else while (client.at.length < c.messages) await new Promise((r) => setTimeout(r, 1));
  most = Math.max(most, heap());
  const took = performance.now() - start;
  input.end(); await served; clearInterval(watch);
  const times = client.at.map((t) => t - start);
  return { name: c.name, way, asked: c.messages, replies: times.length, refused: client.refused, worked, peakBytes, peakReplies, medianMs: times[Math.floor(times.length / 2)] ?? NaN, perSecond: times.length / took * 1000, heapMb: (most - before) / 1e6 };
}
const n = (v: number, digits = 0): string => (Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits }) : '-');
if (import.meta.main) {
  console.log('| Case | Way | Asked | Work done | Replies taken | Of these refused | Most bytes held | Most replies held | Median wait, ms | Replies per second | Memory, MB |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const c of CASES) for (const way of ['before', 'now'] as const) { const r = await run(c, way); console.log(`| ${r.name} | ${r.way} | ${n(r.asked)} | ${n(r.worked)} | ${n(r.replies)} | ${n(r.refused)} | ${n(r.peakBytes)} | ${n(r.peakReplies)} | ${n(r.medianMs)} | ${n(r.perSecond)} | ${n(r.heapMb, 1)} |`); }
}

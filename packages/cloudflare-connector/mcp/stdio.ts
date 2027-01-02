import type { Readable, Writable } from 'node:stream';
import { DEFAULT_LIMITS } from '../architecture/connector.ts';
import type { Connector } from '../architecture/types.ts';
import { AxalError } from '../contracts.ts';
import { CALL_MS, TIMED, isId, isObject, MAX_MESSAGE, McpSession, refusal, type Id, type McpOptions } from './server.ts';

export type StdioOptions = McpOptions & {
  input: Readable;
  output: Writable;
  maxLineBytes?: number;
  /** Most bytes of replies that the client has not taken yet, with the one being written and room for every call that runs. */
  maxBufferedBytes?: number;
  /** Most replies that the client has not taken yet, counted in the same way. */
  maxBufferedReplies?: number;
  /** Most messages that wait to start. When there are as many, the server stops reading until one starts. */
  maxWaiting?: number;
  /** After the end of the input: how long work that was received may go on, and the client may take replies. Then calls are stopped. */
  closeMs?: number;
};
/** The peaks never pass the limits. `undelivered` counts requests that got no whole reply and were not cancelled. */
export type StdioReport = { replies: number; undelivered: number; peakBufferedBytes: number; peakBufferedReplies: number; peakWaiting: number };
type Reply = { bytes: Buffer; id: Id | null };

/** Writes replies in order and one time each, and never more than the stream asks for. */
class Replies {
  readonly #output: Writable;
  readonly #limits: { bytes: number; count: number; message: number };
  #changed: (() => void) | null;
  readonly #queue: Reply[] = [];
  readonly #writing = new Set<Reply>();
  #blocked: boolean;
  /** Everything that is queued or written and not confirmed. */
  #bytes = 0;
  #count = 0;
  gone = false;
  sent = 0;
  peakBytes = 0;
  peakCount = 0;
  constructor(output: Writable, limits: { bytes: number; count: number; message: number }, changed: () => void) {
    this.#output = output; this.#limits = limits; this.#changed = changed;
    this.#blocked = output.writableNeedDrain;
    output.on('drain', this.#drained).on('error', this.#ended).on('close', this.#ended).on('finish', this.#ended);
    if (output.destroyed || !output.writable) this.gone = true;
  }
  get waiting(): number { return this.#count; }
  /** Whether one more reply of the largest size has room, beside those of the calls that run. */
  room(running: number): boolean { return !this.gone && this.#count + running < this.#limits.count && this.#bytes + (running + 1) * this.#limits.message <= this.#limits.bytes; }
  has(id: Id): boolean { return this.#queue.some((r) => r.id === id) || [...this.#writing].some((r) => r.id === id); }
  /** Takes back a reply that is not written yet. */
  drop(id: Id): boolean {
    const at = this.#queue.findIndex((r) => r.id === id);
    if (at < 0) return false;
    this.#count -= 1; this.#bytes -= this.#queue[at]!.bytes.length;
    this.#queue.splice(at, 1);
    return true;
  }
  push(text: string, id: Id | null): void {
    if (this.gone) return;
    const bytes = Buffer.from(`${text}\n`);
    this.#queue.push({ bytes, id });
    this.#count += 1; this.#bytes += bytes.length;
    this.peakCount = Math.max(this.peakCount, this.#count); this.peakBytes = Math.max(this.peakBytes, this.#bytes);
    this.#write();
  }
  release(): void {
    this.#changed = null;
    this.#discardQueued();
    const out = this.#output;
    // A write already accepted by the stream can still fail after our shutdown deadline.
    if ((this.#writing.size > 0 || out.errored) && !out.closed && !out.writableFinished) {
      const ignore = (): void => {};
      const clean = (): void => { out.off('error', ignore).off('finish', clean).off('close', clean); };
      out.on('error', ignore).once('finish', clean).once('close', clean);
    }
    out.off('drain', this.#drained).off('error', this.#ended).off('close', this.#ended).off('finish', this.#ended);
  }

  #discardQueued(): void {
    for (const { bytes } of this.#queue) { this.#count -= 1; this.#bytes -= bytes.length; }
    this.#queue.length = 0;
  }
  readonly #drained = (): void => { this.#blocked = false; this.#write(); this.#changed?.(); };
  readonly #ended = (): void => { this.gone = true; this.#discardQueued(); this.#changed?.(); };
  #write(): void {
    while (this.#queue.length && !this.#blocked && !this.gone) {
      const reply = this.#queue.shift()!;
      const { bytes } = reply;
      this.#writing.add(reply);
      const written = (error?: Error | null): void => {
        if (!this.#writing.delete(reply)) return;
        this.#count -= 1; this.#bytes -= bytes.length;
        if (error) this.#ended(); else this.sent += 1;
        this.#changed?.();
      };
      try {
        const more = this.#output.write(bytes, written);
        if (!more) this.#blocked = true;
      } catch {
        written(new Error('The output write failed'));
        this.#output.destroy();
      }
    }
  }
}

/**
 * Serves newline-delimited JSON until the input ends or the output breaks. Only protocol messages are
 * written to `output`.
 *
 * A call starts only when its largest possible reply has room, so a client that reads slowly or not at
 * all makes calls wait. It cannot fill memory. While calls wait, messages are still read up to
 * `maxWaiting`, so that a cancellation is seen. A call runs one time, whatever happens to its reply.
 */
export async function serveStdio(connector: Connector, options: StdioOptions): Promise<StdioReport> {
  const { input, output, maxLineBytes = 1024 * 1024, maxBufferedBytes = 8 * 1024 * 1024, maxBufferedReplies = 64, maxWaiting = 64, closeMs = 1000, ...rest } = options;
  // As many as the connector runs by itself. With more it would answer `BUSY` to some.
  const { maxInFlight = DEFAULT_LIMITS.maxConcurrent, maxMessageBytes = MAX_MESSAGE, callMs = CALL_MS } = rest;
  const session = new McpSession(connector, { ...rest, maxInFlight });
  // The line feed belongs to a reply too.
  const largest = maxMessageBytes + 1;
  if (![maxLineBytes, maxBufferedBytes, maxBufferedReplies, maxWaiting, closeMs].every((v) => Number.isSafeInteger(v) && v >= 1) || maxBufferedBytes < largest || closeMs > 600_000) throw new AxalError('MCP_LIMITS_INVALID', 'the limits are whole numbers from 1, closeMs is ten minutes at most, and maxBufferedBytes has room for one message and its line feed');

  type Entry = { size: number; id: Id | null; since: number; timer?: NodeJS.Timeout } & ({ message: unknown } | { refused: string });
  const waiting: Entry[] = [], running = new Set<Id | symbol>();
  let waitingBytes = 0, peakWaiting = 0, asked = 0, ended = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let wake: (() => void) | null = null;
  const full = (): boolean => waiting.length >= maxWaiting || waitingBytes >= maxLineBytes;
  const stopIntake = (): void => {
    ended = true;
    session.close();
    for (const entry of waiting) clearTimeout(entry.timer);
    waiting.length = 0;
    waitingBytes = 0;
    wake?.();
  };
  const inputClosed = (): void => { if (!input.readableEnded) stopIntake(); };
  const start = (entry: Entry): void => {
    waitingBytes -= entry.size; clearTimeout(entry.timer);
    if ('refused' in entry) { replies.push(entry.refused, null); return; }
    const key = entry.id ?? Symbol('no id');
    running.add(key);
    void session.text(entry.message, performance.now() - entry.since).then((text) => {
      running.delete(key);
      if (!ended) { if (text === null) asked -= 1; else replies.push(text, entry.id); }
      changed();
    }, () => {
      running.delete(key);
      if (!ended) replies.push(refusal(entry.id, -32603, 'Internal error'), entry.id);
      changed();
    });
  };
  // One message starts in each turn of the event loop. Otherwise many ready ones would hide a cancellation until all are done.
  let turn: NodeJS.Immediate | null = null;
  const changed = (): void => {
    if (replies.gone && !ended) { stopIntake(); input.destroy(); }
    if (!turn && waiting.length && running.size < maxInFlight && replies.room(running.size)) turn = setImmediate(() => {
      turn = null;
      if (running.size < maxInFlight && replies.room(running.size)) { const next = waiting.shift(); if (next) start(next); }
      changed();
    });
    wake?.();
  };
  const until = async (done: () => boolean): Promise<void> => { while (!done()) await new Promise<void>((resolve) => { wake = resolve; }); wake = null; };
  const replies = new Replies(output, { bytes: maxBufferedBytes, count: maxBufferedReplies, message: largest }, changed);

  /** A call that waited too long gets its answer at once, if there is room for one. Otherwise it gets it when it starts. */
  const expire = (entry: Entry): void => { const at = waiting.indexOf(entry); if (at >= 0 && !ended && replies.room(running.size)) { waiting.splice(at, 1); entry.since = -Infinity; start(entry); } };
  const add = (given: Omit<Entry, 'since' | 'timer'> & ({ message: unknown } | { refused: string })): void => {
    const entry: Entry = { ...given, since: performance.now() };
    if ('message' in entry && entry.id !== null && isObject(entry.message) && TIMED.includes(String(entry.message['method']))) entry.timer = setTimeout(() => expire(entry), callMs);
    asked += 1; waiting.push(entry); waitingBytes += entry.size; peakWaiting = Math.max(peakWaiting, waiting.length); changed();
  };
  const cancel = (id: unknown): void => {
    if (!isId(id)) return;
    const at = waiting.findIndex((e) => 'message' in e && e.id === id);
    if (at >= 0) { waitingBytes -= waiting[at]!.size; clearTimeout(waiting[at]!.timer); waiting.splice(at, 1); asked -= 1; } else if (replies.drop(id)) { asked -= 1; }
    changed();
  };
  const line = (bytes: Buffer): void => {
    const size = bytes.length;
    let message: unknown;
    try {
      const text = decoder.decode(bytes).trim();
      if (text === '') return;
      message = JSON.parse(text);
    } catch { add({ size, id: null, refused: refusal(null, -32700, 'Parse error') }); return; }
    const plain = isObject(message) && message['jsonrpc'] === '2.0';
    // Nothing answers these two, so they need no room and never wait.
    if (plain && isObject(message) && !('id' in message) && typeof message['method'] === 'string') {
      if (message['method'] === 'notifications/cancelled' && isObject(message['params'])) cancel(message['params']['requestId']);
      void session.handle(message); return;
    }
    if (plain && isObject(message) && message['method'] === undefined && ('result' in message || 'error' in message)) return;
    const id = isObject(message) && isId(message['id']) ? message['id'] : null;
    if (id !== null && (running.has(id) || replies.has(id) || waiting.some((e) => 'message' in e && e.id === id))) add({ size, id: null, refused: refusal(id, -32600, 'This request id is in use') });
    else add({ size, id, message });
  };

  let held: Buffer[] = [], size = 0, skipping = false;
  input.on('error', stopIntake).on('close', inputClosed);
  changed();
  try {
    for await (const chunk of input) {
      let left: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      while (!ended) {
        const end = left.indexOf(10);
        const part = end < 0 ? left : left.subarray(0, end);
        if (!skipping) { held.push(part); size += part.length; }
        // Many tiny pieces cost far more than their bytes.
        if (held.length > 4096) held = [Buffer.concat(held)];
        // A line over the limit is dropped as it arrives, so it cannot fill memory.
        if (size > maxLineBytes && !skipping) { skipping = true; held = []; add({ size: 0, id: null, refused: refusal(null, -32600, 'The message is too long') }); }
        if (end < 0) break;
        if (!skipping) line(Buffer.concat(held));
        held = []; size = 0; skipping = false;
        left = left.subarray(end + 1);
        if (full()) await until(() => ended || !full());
      }
    }
    if (!input.readableEnded) stopIntake();
  } catch {
    // A broken input is a disconnect. Only a clean EOF permits queued requests to finish.
    stopIntake();
  } finally {
    input.off('error', stopIntake).off('close', inputClosed);
  }
  // The client closed its side. That can be a script that still reads, so what it sent is finished, within `closeMs`. A
  // client that is gone breaks the output, and then everything has stopped already. The audit is written as always.
  const atMost = async (done: () => boolean): Promise<void> => {
    let late = false;
    const timer = setTimeout(() => { late = true; changed(); }, closeMs);
    await until(() => late || done());
    clearTimeout(timer);
  };
  await atMost(() => running.size === 0 && (ended || (waiting.length === 0 && replies.waiting === 0)));
  ended = true;
  for (const e of waiting) clearTimeout(e.timer);
  waiting.length = 0;
  session.close();
  // A stopped call needs a moment to write its audit.
  await atMost(() => running.size === 0);
  if (turn) clearImmediate(turn);
  replies.release();
  return { replies: replies.sent, undelivered: asked - replies.sent, peakBufferedBytes: replies.peakBytes, peakBufferedReplies: replies.peakCount, peakWaiting };
}

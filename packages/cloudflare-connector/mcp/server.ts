import type { Connector } from '../architecture/types.ts';
import { ERRORS, INTERFACE_VERSION } from '../architecture/types.ts';
import { AxalError } from '../contracts.ts';
import { jsonBytes } from './json-size.ts';
import { ToolLists, type DiscoveryLimits } from './discovery.ts';
import { assertChoice, callTool, changedTools, INSTRUCTIONS, TOO_LARGE, type ToolChoice } from './tools.ts';

/** Versions with a request-level protocol, and older ones that start with `initialize`. */
export const MODERN_VERSIONS = ['2026-07-28'] as const;
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
const META = 'io.modelcontextprotocol/';
const MAX_ID = 1024;
export const MAX_MESSAGE = 1024 * 1024;
/** Below the 60 seconds of the official clients, with room for the way there and back. */
export const CALL_MS = 55_000;
/** What asks for more than an answer from memory. */
export const TIMED: readonly string[] = ['tools/call', 'tools/list'];
/** Room for the longest id and any error of this server. */
export const LEAST_MESSAGE = 4096;
const SERVER = { name: 'axal-cloudflare-connector', title: 'Cloudflare (read-only)', version: INTERFACE_VERSION };

export type Id = string | number;
type Json = Record<string, unknown>;
/** With `pins`, the server does not start if a pinned tool has changed. */
export type McpOptions = ToolChoice & {
  maxInFlight?: number;
  /** Most bytes of the data of one result. It is sent twice, so the message is larger. */
  maxResultBytes?: number;
  /** Most bytes of one whole response as JSON: envelope, `structuredContent`, the same as text, and errors. A larger one becomes an error. */
  maxMessageBytes?: number;
  /**
   * How long a call or a tool list may take, with the time that it waited. Then it is stopped and answered with `TIMEOUT`. The
   * default is below the 60 seconds after which the official clients give up, so the caller learns what happened.
   */
  callMs?: number;
  /** Most bytes of all tool definitions together, which is what the model has to hold. A larger list is an error and is never cut. */
  maxToolBytes?: number;
  /** Splits `tools/list` into pages. */ discovery?: DiscoveryLimits;
};
export const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
/** An id comes back in the response, so a very long one is not valid here. */
export const isId = (v: unknown): v is Id => Number.isSafeInteger(v) || (typeof v === 'string' && v.length <= MAX_ID && Buffer.byteLength(JSON.stringify(v)) <= MAX_ID);
class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}
/** The text of an error for a message that never reaches the session. */
export const refusal = (id: Id | null, code: number, message: string): string => JSON.stringify(failure(id, new RpcError(code, message)));
const response = (id: Id, result: Json): Json => ({ jsonrpc: '2.0', id, result });
const failure = (id: Id | null, error: RpcError): Json => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });

/**
 * One MCP session over any message channel. It has tools only, and only those of the connector. The
 * connector decides about every call, so this file grants nothing.
 */
export class McpSession {
  readonly #connector: Connector;
  readonly #o: { maxInFlight: number; maxResultBytes: number; maxMessageBytes: number; callMs: number };
  readonly #choice: ToolChoice;
  readonly #lists: ToolLists;
  readonly #running = new Map<Id, AbortController>();
  #initialized = false;
  #closed = false;
  constructor(connector: Connector, options: McpOptions = {}) {
    const { maxInFlight = 8, maxResultBytes = 200_000, maxMessageBytes = MAX_MESSAGE, callMs = CALL_MS, maxToolBytes, discovery, ...choice } = options;
    if (![[maxInFlight, 1, 1000], [maxResultBytes, 1, 1 << 28], [maxMessageBytes, LEAST_MESSAGE, 1 << 28], [callMs, 1, 3_600_000], [maxToolBytes ?? 1, 1, 1 << 28]].every(([v, least, most]) => Number.isSafeInteger(v) && v! >= least! && v! <= most!)) throw new AxalError('MCP_LIMITS_INVALID', `the limits are whole numbers, and maxMessageBytes is at least ${LEAST_MESSAGE}`);
    this.#connector = connector; assertChoice(choice);
    this.#o = { maxInFlight, maxResultBytes, maxMessageBytes, callMs }; this.#choice = choice;
    this.#lists = new ToolLists(connector, choice, discovery, maxToolBytes, maxMessageBytes);
    const changed = options.pins ? changedTools(connector, options.pins) : [];
    if (changed.length) throw new AxalError('TOOLS_CHANGED', `these tools differ from their pins: ${changed.join(', ')}`);
    // Found at the start by the person who set the limit, and not later by a client. A grant can still bring more.
    const list = maxToolBytes === undefined ? null : this.#lists.page(undefined, (p) => p);
    if (list && !list.ok && list.reason === 'TOOLS_TOO_LARGE') throw new AxalError(list.reason, `${list.tools} tools take ${list.bytes} bytes and the limit is ${list.maxBytes}: choose fewer tasks or shorter output schemas`);
  }

  /** The response to one message, or null when none may be sent. It never throws. */
  async handle(message: unknown): Promise<Json | null> { return (await this.#answer(message))?.[0] ?? null; }
  /** The same as JSON text, which is at most `maxMessageBytes` long. The time that a message waited before counts for `callMs`. */
  async text(message: unknown, waitedMs = 0): Promise<string | null> { return (await this.#answer(message, waitedMs))?.[1] ?? null; }
  async #answer(message: unknown, waitedMs = 0): Promise<[Json, string] | null> {
    const answer = await this.#respond(message, waitedMs);
    if (!answer) return null;
    const maxBytes = this.#o.maxMessageBytes;
    let bytes: number;
    try {
      bytes = jsonBytes(answer);
      if (bytes <= maxBytes) {
        const text = JSON.stringify(answer);
        bytes = Buffer.byteLength(text);
        if (bytes <= maxBytes) return [answer, text];
      }
    } catch {
      const internal = failure(isId(answer['id']) ? answer['id'] : null, new RpcError(-32603, 'Internal error'));
      return [internal, JSON.stringify(internal)];
    }
    // The work is done and is not done again. Nothing is cut, because half a message or half a list would mislead.
    const { result } = answer, called = isObject(result) && Array.isArray(result['content']);
    const small = called
      ? response(answer['id'] as Id, { ...(result['resultType'] === undefined ? {} : { resultType: result['resultType'], _meta: result['_meta'] }), content: [{ type: 'text', text: JSON.stringify(TOO_LARGE) }], isError: true })
      : failure(isId(answer['id']) ? answer['id'] : null, new RpcError(-32603, 'The response is larger than one message may be. The host has to raise the limit, offer fewer tools or use pages', { code: 'RESPONSE_TOO_LARGE', bytes, maxBytes }));
    return [small, JSON.stringify(small)];
  }
  /** The answer to a call or a list that took too long. The caller may repeat a read, and what was sent stays counted. */
  #late(id: Id, method: string, params: Json): Json {
    if (method !== 'tools/call') return failure(id, new RpcError(-32603, 'The server did not finish in time', { code: 'TIMEOUT' }));
    const error = { code: 'TIMEOUT', message: ERRORS.TIMEOUT, retryable: true, retryAfterMs: null }, meta = params['_meta'], modern = isObject(meta) && `${META}protocolVersion` in meta;
    return response(id, { ...(modern ? { resultType: 'complete', _meta: { [`${META}serverInfo`]: SERVER } } : {}), content: [{ type: 'text', text: JSON.stringify(error) }], isError: true });
  }
  async #respond(message: unknown, waitedMs: number): Promise<Json | null> {
    if (this.#closed) return null;
    if (!isObject(message) || message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') {
      // This server sends no requests, so a response from the client has nothing to answer.
      if (isObject(message) && message['method'] === undefined && ('result' in message || 'error' in message)) return null;
      return failure(isObject(message) && isId(message['id']) ? message['id'] : null, new RpcError(-32600, 'Invalid request'));
    }
    const { method } = message;
    const params = message['params'] ?? {};
    if (!('id' in message)) { if (isObject(params)) this.#notified(method, params); return null; }
    const id = message['id'];
    if (!isId(id)) return failure(null, new RpcError(-32600, 'Invalid request id'));
    if (this.#running.has(id)) return failure(id, new RpcError(-32600, 'This request id is in use'));
    if (!isObject(params)) return failure(id, new RpcError(-32602, 'Invalid params'));
    const timed = TIMED.includes(method), leftMs = this.#o.callMs - waitedMs;
    // After its wait it could hardly finish in time, so nothing is sent for it. A request costs a place also when nobody gets the answer.
    if (timed && waitedMs > 0 && leftMs <= Math.min(1000, this.#o.callMs / 5)) return this.#late(id, method, params);
    if (this.#running.size >= this.#o.maxInFlight) return failure(id, new RpcError(-32603, 'Too many requests are running'));
    const stop = new AbortController();
    this.#running.set(id, stop);
    let timer: NodeJS.Timeout | undefined;
    const cancelled = new Promise<null>((resolve) => {
      stop.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    const late = new Promise<null>((resolve) => { if (timed) timer = setTimeout(() => resolve(null), leftMs); });
    try {
      const work = this.#dispatch(id, method, params, stop.signal);
      work.catch(() => {});
      const result = await Promise.race([work, late, cancelled]);
      if (result === null) {
        const wasCancelled = stop.signal.aborted;
        clearTimeout(timer);
        stop.abort();
        // Give the adapter time to settle its audit without giving up the session to an adapter that ignores abort.
        await Promise.race([work.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 200); })]);
        return wasCancelled || this.#closed ? null : this.#late(id, method, params);
      }
      return stop.signal.aborted ? null : response(id, result);
    } catch (error) {
      if (stop.signal.aborted) return null;
      return failure(id, error instanceof RpcError ? error : new RpcError(-32603, 'Internal error'));
    } finally { clearTimeout(timer); this.#running.delete(id); }
  }
  /** Ends all running calls. Their responses are not sent. */
  close(): void { this.#closed = true; for (const stop of this.#running.values()) stop.abort(); }

  #notified(method: string, params: Json): void {
    if (method === 'notifications/cancelled' && isId(params['requestId'])) this.#running.get(params['requestId'])?.abort();
  }

  async #dispatch(id: Id, method: string, params: Json, signal: AbortSignal): Promise<Json> {
    const meta = params['_meta'];
    // Modern clients name their version in every request. `server/discover` exists only for them.
    if ((isObject(meta) && `${META}protocolVersion` in meta) || method === 'server/discover') {
      const version = isObject(meta) ? meta[`${META}protocolVersion`] : undefined;
      if (typeof version !== 'string' || !isObject(isObject(meta) ? meta[`${META}clientCapabilities`] : undefined)) throw new RpcError(-32602, 'The request needs a protocol version and client capabilities in _meta');
      if (!(MODERN_VERSIONS as readonly string[]).includes(version)) throw new RpcError(-32022, 'Unsupported protocol version', { supported: [...MODERN_VERSIONS], requested: version.slice(0, 40) });
      const complete = (result: Json): Json => ({ resultType: 'complete', ...result, _meta: { ...(isObject(result['_meta']) ? result['_meta'] : {}), [`${META}serverInfo`]: SERVER } });
      // Another grant or profile changes the tools, so nobody else may reuse a list.
      const cache = { ttlMs: 0, cacheScope: 'private' };
      switch (method) {
        case 'server/discover': return complete({ supportedVersions: [...MODERN_VERSIONS], capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...cache });
        case 'tools/list': return this.#list(id, params, signal, (list) => complete({ ...list, ...cache }));
        case 'tools/call': return complete(await this.#call(params, signal));
        default: throw new RpcError(-32601, 'Method not found');
      }
    }
    if (method === 'initialize') {
      const asked = params['protocolVersion'];
      if (typeof asked !== 'string') throw new RpcError(-32602, 'initialize needs a protocol version');
      this.#initialized = true;
      return { protocolVersion: (LEGACY_VERSIONS as readonly string[]).includes(asked) ? asked : LEGACY_VERSIONS[0], capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS };
    }
    if (method === 'ping') return {};
    if (!this.#initialized) throw new RpcError(-32600, 'Send initialize first, or name a protocol version in _meta');
    switch (method) {
      case 'tools/list': return this.#list(id, params, signal, (list) => list);
      case 'tools/call': return this.#call(params, signal);
      default: throw new RpcError(-32601, 'Method not found');
    }
  }
  async #list(id: Id, params: Json, signal: AbortSignal, finish: (list: Json) => Json): Promise<Json> {
    await this.#connector.refresh?.(signal);
    signal.throwIfAborted();
    // The digest covers the whole list, also on a page. So a client can check what it has put together.
    const result = (p: { tools: object[]; digest: string; nextCursor: string | null }): Json => finish({ tools: p.tools, ...(p.nextCursor === null ? {} : { nextCursor: p.nextCursor }), _meta: { 'vc.axal/toolsDigest': p.digest } });
    const page = this.#lists.page(params['cursor'], (p) => response(id, result(p)));
    if (page.ok) return result(page);
    if (page.reason === 'CURSOR_INVALID') throw new RpcError(-32602, 'The cursor is not valid, or the list has changed. Start the list again without a cursor', { code: page.reason });
    if (page.reason === 'TOOLS_TOO_LARGE') throw new RpcError(-32603, 'The tools together are larger than the host allows. The host has to offer fewer tools or raise the limit', { code: page.reason, tools: page.tools, bytes: page.bytes, maxBytes: page.maxBytes });
    throw new RpcError(-32603, 'A tool definition is larger than one page may be. The host has to raise the limit or offer fewer tools', { code: page.reason, tool: page.tool, bytes: page.bytes, maxBytes: page.maxBytes });
  }
  async #call(params: Json, signal: AbortSignal): Promise<Json> {
    const result = await callTool(this.#connector, params['name'], params['arguments'], { signal, ...this.#choice });
    if (!result) throw new RpcError(-32602, 'Unknown tool');
    if (!result.ok) return { content: [{ type: 'text', text: JSON.stringify(result.error) }], isError: true };
    const limit = Math.min(this.#o.maxResultBytes, this.#o.maxMessageBytes);
    if (jsonBytes(result.data, limit) > limit) return { content: [{ type: 'text', text: JSON.stringify(TOO_LARGE) }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify(result.data) }], structuredContent: result.data, isError: false };
  }
}

import type { Readable, Writable } from 'node:stream';
import type { Connector } from '../architecture/types.ts';
import { INTERFACE_VERSION } from '../architecture/types.ts';
import { AxalError } from '../contracts.ts';
import { ToolLists, type DiscoveryLimits } from './discovery.ts';
import { callTool, changedTools, INSTRUCTIONS, type ToolChoice } from './tools.ts';

/** Versions with a request-level protocol, and older ones that start with `initialize`. */
export const MODERN_VERSIONS = ['2026-07-28'] as const;
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
const META = 'io.modelcontextprotocol/';
const SERVER = { name: 'axal-cloudflare-connector', title: 'Cloudflare (read-only)', version: INTERFACE_VERSION };

type Id = string | number;
type Json = Record<string, unknown>;
/** With `pins`, the server does not start if a pinned tool has changed. */
export type McpOptions = ToolChoice & { maxInFlight?: number; maxResultBytes?: number; /** Splits `tools/list` into pages. */ discovery?: DiscoveryLimits };
const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === 'string' || Number.isSafeInteger(v);
class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}
const response = (id: Id, result: Json): Json => ({ jsonrpc: '2.0', id, result });
const failure = (id: Id | null, error: RpcError): Json => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });

/**
 * One MCP session over any message channel. It has tools only, and only those of the connector. The
 * connector decides about every call, so this file grants nothing.
 */
export class McpSession {
  readonly #connector: Connector;
  readonly #o: { maxInFlight: number; maxResultBytes: number };
  readonly #choice: ToolChoice;
  readonly #lists: ToolLists;
  readonly #running = new Map<Id, AbortController>();
  #initialized = false;
  constructor(connector: Connector, options: McpOptions = {}) {
    const { maxInFlight = 8, maxResultBytes = 200_000, discovery, ...choice } = options;
    this.#connector = connector; this.#o = { maxInFlight, maxResultBytes }; this.#choice = choice;
    this.#lists = new ToolLists(connector, choice, discovery);
    const changed = options.pins ? changedTools(connector, options.pins) : [];
    if (changed.length) throw new AxalError('TOOLS_CHANGED', `these tools differ from their pins: ${changed.join(', ')}`);
  }

  /** The response to one message, or null when none may be sent. It never throws. */
  async handle(message: unknown): Promise<Json | null> {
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
    if (this.#running.size >= this.#o.maxInFlight) return failure(id, new RpcError(-32603, 'Too many requests are running'));
    const stop = new AbortController();
    this.#running.set(id, stop);
    try {
      const result = await this.#dispatch(id, method, params, stop.signal);
      return stop.signal.aborted ? null : response(id, result);
    } catch (error) {
      if (stop.signal.aborted) return null;
      return failure(id, error instanceof RpcError ? error : new RpcError(-32603, 'Internal error'));
    } finally { this.#running.delete(id); }
  }
  /** Ends all running calls. Their responses are not sent. */
  close(): void { for (const stop of this.#running.values()) stop.abort(); }

  #notified(method: string, params: Json): void {
    if (method === 'notifications/cancelled' && isId(params['requestId'])) this.#running.get(params['requestId'])?.abort();
  }

  async #dispatch(id: Id, method: string, params: Json, signal: AbortSignal): Promise<Json> {
    const meta = params['_meta'];
    if (method === 'tools/list') await this.#connector.refresh?.(signal);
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
        case 'tools/list': return this.#list(id, params, (list) => complete({ ...list, ...cache }));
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
      case 'tools/list': return this.#list(id, params, (list) => list);
      case 'tools/call': return this.#call(params, signal);
      default: throw new RpcError(-32601, 'Method not found');
    }
  }
  #list(id: Id, params: Json, finish: (list: Json) => Json): Json {
    // The digest covers the whole list, also on a page. So a client can check what it has put together.
    const result = (p: { tools: object[]; digest: string; nextCursor: string | null }): Json => finish({ tools: p.tools, ...(p.nextCursor === null ? {} : { nextCursor: p.nextCursor }), _meta: { 'vc.axal/toolsDigest': p.digest } });
    const page = this.#lists.page(params['cursor'], (p) => response(id, result(p)));
    if (page.ok) return result(page);
    if (page.reason === 'CURSOR_INVALID') throw new RpcError(-32602, 'The cursor is not valid, or the list has changed. Start the list again without a cursor', { code: page.reason });
    throw new RpcError(-32603, 'A tool definition is larger than one page may be. The host has to raise the limit or offer fewer tools', { code: page.reason, tool: page.tool, bytes: page.bytes, maxBytes: page.maxBytes });
  }
  async #call(params: Json, signal: AbortSignal): Promise<Json> {
    const result = await callTool(this.#connector, params['name'], params['arguments'], { signal, maxResultBytes: this.#o.maxResultBytes, ...this.#choice });
    if (!result) throw new RpcError(-32602, 'Unknown tool');
    if (!result.ok) return { content: [{ type: 'text', text: JSON.stringify(result.error) }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify(result.data) }], structuredContent: result.data, isError: false };
  }
}

export type StdioOptions = McpOptions & { input: Readable; output: Writable; maxLineBytes?: number };
/** Serves newline-delimited JSON until the input ends. Only protocol messages are written to `output`. */
export async function serveStdio(connector: Connector, options: StdioOptions): Promise<void> {
  const { input, output, maxLineBytes = 1024 * 1024, ...rest } = options;
  const session = new McpSession(connector, rest);
  const pending = new Set<Promise<void>>();
  let open = true;
  const write = (message: Json | null): void => { if (message && open) output.write(`${JSON.stringify(message)}\n`); };
  output.on('error', () => { open = false; session.close(); });
  const line = (bytes: Buffer): void => {
    const text = bytes.toString('utf8').trim();
    if (text === '') return;
    let message: unknown;
    try { message = JSON.parse(text); } catch { write(failure(null, new RpcError(-32700, 'Parse error'))); return; }
    const job = session.handle(message).then(write);
    pending.add(job);
    void job.finally(() => pending.delete(job));
  };
  let held: Buffer[] = [], size = 0, skipping = false;
  for await (const chunk of input) {
    let rest: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    for (;;) {
      const end = rest.indexOf(10);
      const part = end < 0 ? rest : rest.subarray(0, end);
      if (!skipping) { held.push(part); size += part.length; }
      // A line over the limit is dropped as it arrives, so it cannot fill memory.
      if (size > maxLineBytes && !skipping) { skipping = true; held = []; write(failure(null, new RpcError(-32600, 'The message is too long'))); }
      if (end < 0) break;
      if (!skipping) line(Buffer.concat(held));
      held = []; size = 0; skipping = false;
      rest = rest.subarray(end + 1);
    }
  }
  // The client closed its side. Work that is still running has no reader.
  session.close();
  await Promise.allSettled(pending);
}

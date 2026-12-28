import { Agent, request as httpRequest } from 'node:http';
import { AxalError } from '#shared';

/** A server on this machine: a Unix socket, or a literal loopback address. Names are not resolved. */
export type LocalTarget = { socketPath: string } | { host: '127.0.0.1' | '::1'; port: number };
export type LocalRequest = { method: 'GET' | 'POST'; path: string; body?: unknown; signal: AbortSignal };
/** Yields the body in chunks. Replaced by a fake in tests. */
export type Transport = (request: LocalRequest) => Promise<{ status: number; chunks: AsyncIterable<string> }>;

const MAX_BYTES = 64 * 1024 * 1024;

/** HTTP that cannot leave the machine: no DNS, no proxy, no redirects, and a size limit. */
export function localTransport(target: LocalTarget): Transport {
  if ('socketPath' in target ? !target.socketPath.startsWith('/') : (target.host !== '127.0.0.1' && target.host !== '::1') || !Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
    throw new AxalError('NETWORK_DISABLED', 'a local runtime must listen on a loopback address or a Unix socket');
  }
  // An own agent, because the global one can be configured with a proxy through the environment.
  const agent = new Agent({ keepAlive: false });
  return ({ method, path, body, signal }) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = httpRequest({ ...target, method, path, agent, signal, headers: { accept: 'application/json', host: 'localhost', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } });
    const fail = (): void => reject(signal.aborted ? new AxalError('CANCELLED', 'the request was cancelled') : new AxalError('ADAPTER_UNAVAILABLE', 'the local runtime did not answer', { retryable: true }));
    req.on('error', fail);
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.destroy(); reject(new AxalError('ADAPTER_PROTOCOL', 'the local runtime tried to redirect')); return; }
      resolve({ status, chunks: (async function* () {
        let size = 0;
        try {
          for await (const chunk of res.setEncoding('utf8') as AsyncIterable<string>) {
            size += Buffer.byteLength(chunk);
            if (size > MAX_BYTES) throw new AxalError('ADAPTER_PROTOCOL', 'the local runtime sent too much');
            yield chunk;
          }
        } catch (e) { throw e instanceof AxalError ? e : signal.aborted ? new AxalError('CANCELLED', 'the request was cancelled') : new AxalError('ADAPTER_UNAVAILABLE', 'the local runtime stopped answering', { retryable: true }); }
      })() });
    });
    req.end(data ?? undefined);
  });
}

/** How llama.cpp and Ollama say that a prompt is too long. It is the request that is wrong then, not the runtime. */
const TOO_LONG = /exceed_context_size_error|exceeds the (?:available )?context (?:size|length)|longer than the context length|too large to process/;
function checkStatus(status: number, body = ''): void {
  if (status === 200) return;
  if ((status === 400 || status === 500) && TOO_LONG.test(body)) throw new AxalError('CONTEXT_EXCEEDED', 'the input is longer than the context of the runtime');
  if (status === 501 || status === 404) throw new AxalError('UNSUPPORTED_CAPABILITY', `the runtime does not offer this (${status})`);
  if (status === 503 || status === 429) throw new AxalError('ADAPTER_UNAVAILABLE', `the runtime is busy or still loading (${status})`, { retryable: true });
  // The body can repeat the prompt, so only the status is reported.
  throw new AxalError('ADAPTER_PROTOCOL', `the runtime refused the request (${status})`);
}
export async function json(transport: Transport, request: LocalRequest): Promise<any> {
  const { status, chunks } = await transport(request);
  let text = '';
  for await (const c of chunks) text += c;
  checkStatus(status, text);
  try { return JSON.parse(text); } catch { throw new AxalError('ADAPTER_PROTOCOL', 'the runtime sent invalid JSON'); }
}
/** Yields each JSON message of a stream: NDJSON lines, or the `data:` lines of server-sent events. */
export async function* stream(transport: Transport, request: LocalRequest): AsyncGenerator<any> {
  const { status, chunks } = await transport(request);
  let buffer = '';
  if (status !== 200) { for await (const c of chunks) if (buffer.length < 10_000) buffer += c; checkStatus(status, buffer); }
  const parse = (line: string): any => {
    const body = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (body === '' || body === '[DONE]' || body.startsWith(':') || /^(?:event|id|retry):/.test(body)) return undefined;
    try { return JSON.parse(body); } catch { throw new AxalError('ADAPTER_PROTOCOL', 'the runtime sent invalid JSON'); }
  };
  for await (const c of chunks) {
    buffer += c;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const value = parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (value !== undefined) yield value;
    }
  }
  const last = parse(buffer);
  if (last !== undefined) yield last;
}
/** A token count that the runtime reported, or null. */
export const count = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null);

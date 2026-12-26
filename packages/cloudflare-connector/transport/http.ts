import { AxalError } from '../contracts.ts';
import { JURISDICTIONS, type GraphqlTransport, type ProviderResponse, type RestTransport, type TransportOptions } from '../architecture/types.ts';

export const API_ORIGIN = 'https://api.cloudflare.com';
const BASE = '/client/v4';
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Sends requests to Cloudflare's API and to no other host. The host passes `fetch` in, so nothing here
 * reaches the network by itself. NOT QUALIFIED: it has only been run against a fake `fetch`.
 */
export function createHttpTransport(options: { fetch: FetchLike }): RestTransport & GraphqlTransport {
  async function call(path: string, query: Record<string, string>, body: unknown, { credential, signal, maxBytes }: TransportOptions, jurisdiction?: string): Promise<ProviderResponse> {
    if (!/^(?:\/[A-Za-z0-9_.@%-]+)+$/.test(path)) throw new AxalError('PATH_INVALID', 'the path is not a plain API path');
    if (!/^[\x21-\x7e]{1,4096}$/.test(credential)) throw new AxalError('CREDENTIAL_INVALID', 'the credential cannot be sent');
    if (jurisdiction !== undefined && !(JURISDICTIONS as readonly string[]).includes(jurisdiction)) throw new AxalError('HEADER_INVALID', 'there is no such jurisdiction');
    const url = new URL(`${API_ORIGIN}${BASE}${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    // The parser resolves dots, also encoded ones. Then the path is no longer the one that was asked for.
    if (url.origin !== API_ORIGIN || url.pathname !== `${BASE}${path}`) throw new AxalError('PATH_INVALID', 'the path changed when it was parsed');
    const response = await options.fetch(url.href, {
      method: body === null ? 'GET' : 'POST', redirect: 'error', credentials: 'omit', signal,
      headers: { authorization: `Bearer ${credential}`, accept: 'application/json', ...(jurisdiction === undefined ? {} : { 'cf-r2-jurisdiction': jurisdiction }), ...(body === null ? {} : { 'content-type': 'application/json' }) },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const headers: Record<string, string> = {};
    for (const name of ['retry-after', 'ratelimit', 'ratelimit-policy']) { const value = response.headers.get(name); if (value !== null) headers[name] = value; }
    return { status: response.status, headers, body: await bounded(response, maxBytes) };
  }
  return {
    send: (r, how) => call(r.path, r.query, r.method === 'POST' ? r.body ?? {} : null, how, r.headers?.['cf-r2-jurisdiction']),
    query: (r, how) => call('/graphql', {}, { query: r.document, variables: r.variables }, how),
  };
}

/** Stops reading at the limit instead of trusting a content length. */
async function bounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); throw new AxalError('RESPONSE_TOO_LARGE', 'the answer is larger than the limit'); }
    chunks.push(value);
  }
}

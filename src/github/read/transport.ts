/**
 * The only way this module reaches GitHub: GET, one host, one repository, a
 * closed list of paths. Nothing here can change a label, run or pull request.
 */
import { AxalError } from '#shared';
import type { GapCode } from './contract.ts';

export interface WireResponse { status: number; headers: Record<string, string>; body: AsyncIterable<Uint8Array> }
/** Performs one request and follows no redirect. Tests pass a mock; nothing in this module opens a socket by itself. */
export type Send = (request: { method: 'GET'; url: string; headers: Record<string, string> }) => Promise<WireResponse>;

export const API = 'https://api.github.com';
const SHA = '[0-9a-f]{40}';
const N = '[1-9][0-9]{0,18}';
/** Metadata endpoints only: no logs, comments, artifact downloads, contents or user data. */
const PATHS = [
  'issues', `issues/${N}`, 'pulls', `pulls/${N}`, `pulls/${N}/files`, `commits/${SHA}`, `commits/${SHA}/check-runs`, `commits/${SHA}/status`,
  'rules/branches/[A-Za-z0-9._%-]+', 'actions/runs', `actions/runs/${N}`, `actions/runs/${N}/attempts/${N}`, `actions/runs/${N}/attempts/${N}/jobs`, `actions/runs/${N}/artifacts`,
].map((path) => new RegExp(`^${path}$`));

/** A read that did not succeed. `gap` says what it means for coverage. */
export class ReadError extends AxalError {
  readonly gap: GapCode;
  constructor(gap: GapCode, message: string, retryable = false) { super(`GITHUB_${gap.toUpperCase().replaceAll('-', '_')}`, message, { retryable }); this.gap = gap; }
}

export async function readBounded(body: AsyncIterable<Uint8Array>, limit: number, tooLarge: () => Error): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw tooLarge(); // Leaving the loop closes the stream, so the rest is never read.
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export interface TransportOptions {
  repository: string;
  send: Send;
  /** Called for each API request. The value is sent to api.github.com only and never logged. */
  credential?: () => string;
  /** Waits between attempts. Injected so that tests do not sleep. */
  wait?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  maxBytes?: number;
}

export class ReadOnlyGitHub {
  readonly repository: string;
  private readonly options: TransportOptions;
  requests = 0;
  constructor(options: TransportOptions) {
    if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(options.repository) || /\/\.{1,2}$/.test(options.repository)) throw new AxalError('GITHUB_REPOSITORY_INVALID', 'expected owner/name');
    this.repository = options.repository;
    this.options = options;
  }

  url(path: string, query: Record<string, string | number> = {}): string {
    const search = new URLSearchParams(Object.entries(query).map(([key, value]): [string, string] => [key, String(value)])).toString();
    return `${API}/repos/${this.repository}/${path}${search ? `?${search}` : ''}`;
  }

  /** `method` exists so that asking for anything but GET is an error here, not at GitHub. */
  async request(method: string, path: string, query: Record<string, string | number> = {}): Promise<{ json: unknown; url: string }> {
    if (method !== 'GET') throw new AxalError('GITHUB_MUTATION_REFUSED', 'this adapter only reads');
    if (!PATHS.some((allowed) => allowed.test(path))) throw new AxalError('GITHUB_PATH_REFUSED', 'the path is not on the read list');
    const url = this.url(path, query);
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'axal-model-reader' };
    const credential = this.options.credential?.();
    if (credential) headers['authorization'] = `Bearer ${credential}`;
    const attempts = this.options.maxAttempts ?? 3;
    for (let attempt = 1; ; attempt += 1) {
      this.requests += 1;
      try {
        return { json: await this.once(url, headers), url };
      } catch (error) {
        if (!(error instanceof AxalError) || !error.retryable || attempt >= attempts) throw error;
        await this.options.wait?.(500 * 2 ** (attempt - 1));
      }
    }
  }

  private async once(url: string, headers: Record<string, string>): Promise<unknown> {
    let response: WireResponse;
    // The cause is dropped on purpose: a network error can quote the request headers.
    try { response = await this.options.send({ method: 'GET', url, headers }); } catch { throw new ReadError('transport-error', 'the request did not complete', true); }
    const { status } = response;
    if (status === 403 || status === 429) {
      if (status === 429 || response.headers['x-ratelimit-remaining'] === '0' || response.headers['retry-after'] !== undefined) throw new ReadError('rate-limited', 'GitHub asked us to slow down');
      throw new ReadError('access-lost', 'GitHub refused access (403)');
    }
    if (status === 401) throw new ReadError('access-lost', 'GitHub refused the credential (401)');
    if (status === 404 || status === 410) throw new ReadError('not-found', `GitHub answered ${status}; a repository we may not read also answers 404`);
    if (status === 422) throw new ReadError('cursor-lost', 'GitHub refused the page or filter (422)');
    if (status >= 500) throw new ReadError('server-error', `GitHub answered ${status}`, true);
    if (status !== 200) throw new ReadError('transport-error', `unexpected answer ${status}; redirects are not followed`);
    let bytes: Buffer;
    try { bytes = await readBounded(response.body, this.options.maxBytes ?? 8 * 2 ** 20, () => new ReadError('malformed', 'the answer is too large')); } catch (error) {
      throw error instanceof AxalError ? error : new ReadError('transport-error', 'the answer was cut off', true);
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; } catch { throw new ReadError('malformed', 'the answer is not JSON', true); }
  }
}

/**
 * The only way this module reaches GitHub: GET, one host, one repository, a
 * closed list of paths. Nothing here can change a label, run or pull request.
 */
import { AxalError, type Clock } from '#shared';
import type { GapCode } from './contract.ts';

export interface WireResponse { status: number; headers: Record<string, string>; body: AsyncIterable<Uint8Array> }
/** Performs one request and follows no redirect. Tests pass a mock; nothing in this module opens a socket by itself. */
export type Send = (request: { method: 'GET'; url: string; headers: Record<string, string> }) => Promise<WireResponse>;

export const API = 'https://api.github.com';
const SHA = '[0-9a-f]{40}';
const N = '[1-9][0-9]{0,18}';
/** Repository permissions of a fine-grained token or a GitHub App, all of them `read`. */
export type Permission = 'metadata' | 'issues' | 'pull_requests' | 'contents' | 'checks' | 'statuses' | 'actions';
/** Metadata endpoints only: no logs, comments, artifact downloads, file contents or user data. */
export const ENDPOINTS: readonly { path: string; permission: Permission; why: string }[] = Object.freeze([
  { path: 'issues', permission: 'issues', why: 'issue titles, states and labels' },
  { path: `issues/${N}`, permission: 'issues', why: 'one issue' },
  { path: 'pulls', permission: 'pull_requests', why: 'pull request heads, bases and merge commits' },
  { path: `pulls/${N}`, permission: 'pull_requests', why: 'one pull request' },
  { path: `pulls/${N}/files`, permission: 'pull_requests', why: 'the paths that a pull request changes' },
  { path: 'commits', permission: 'contents', why: 'the history before one commit' },
  { path: `commits/${SHA}`, permission: 'contents', why: 'one commit' },
  { path: `commits/${SHA}/check-runs`, permission: 'checks', why: 'check results of exactly one commit' },
  { path: `commits/${SHA}/status`, permission: 'statuses', why: 'commit statuses of exactly one commit' },
  { path: 'rules/branches/[A-Za-z0-9._%-]+', permission: 'metadata', why: 'the checks that a branch requires' },
  { path: 'actions/runs', permission: 'actions', why: 'workflow runs of exactly one commit' },
  { path: `actions/runs/${N}`, permission: 'actions', why: 'one run' },
  { path: `actions/runs/${N}/attempts/${N}`, permission: 'actions', why: 'one attempt of a run' },
  { path: `actions/runs/${N}/attempts/${N}/jobs`, permission: 'actions', why: 'jobs and steps of one attempt' },
  { path: `actions/runs/${N}/artifacts`, permission: 'actions', why: 'names and digests of artifacts' },
]);
const PATHS = ENDPOINTS.map(({ path }) => new RegExp(`^${path}$`));

/** What a token was given beyond what this reader uses, and what it lacks. Any write permission is refused. */
export function checkPermissions(granted: Readonly<Record<string, string>>): { missing: Permission[]; unused: string[] } {
  const writes = Object.entries(granted).filter(([, level]) => level !== 'read' && level !== 'none').map(([name]) => name).sort();
  if (writes.length) throw new AxalError('GITHUB_PERMISSION_TOO_WIDE', `only read permissions are accepted; not so: ${writes.join(', ')}`);
  const needed = [...new Set(ENDPOINTS.map(({ permission }) => permission))].sort();
  return { missing: needed.filter((name) => granted[name] !== 'read'), unused: Object.keys(granted).filter((name) => granted[name] === 'read' && !(needed as string[]).includes(name)).sort() };
}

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
  /** With a clock, a rate limit stops every later request until the time that GitHub named. Without one, each request asks again. */
  clock?: Clock;
  maxAttempts?: number;
  maxBytes?: number;
}

const number = (text: string | undefined): number => (text !== undefined && /^\d{1,12}$/.test(text) ? Number(text) : NaN);

export class ReadOnlyGitHub {
  readonly repository: string;
  private readonly options: TransportOptions;
  requests = 0;
  /** What GitHub said last about the limit. Null until it said something. */
  limit: { remaining: number; resetAt: string | null } | null = null;
  private pausedUntil = 0;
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
  async request(method: string, path: string, query: Record<string, string | number> = {}): Promise<{ json: unknown; url: string; /** GitHub names a next page. A page can be short and still not be the last. */ next: boolean }> {
    if (method !== 'GET') throw new AxalError('GITHUB_MUTATION_REFUSED', 'this adapter only reads');
    if (!PATHS.some((allowed) => allowed.test(path))) throw new AxalError('GITHUB_PATH_REFUSED', 'the path is not on the read list');
    const now = this.options.clock?.nowMs();
    if (now !== undefined && now < this.pausedUntil) throw new ReadError('rate-limited', `no request before ${new Date(this.pausedUntil).toISOString()}`);
    const url = this.url(path, query);
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'axal-model-reader' };
    const credential = this.options.credential?.();
    if (credential) headers['authorization'] = `Bearer ${credential}`;
    const attempts = this.options.maxAttempts ?? 3;
    for (let attempt = 1; ; attempt += 1) {
      this.requests += 1;
      try {
        return { ...await this.once(url, headers), url };
      } catch (error) {
        if (!(error instanceof AxalError) || !error.retryable || attempt >= attempts) throw error;
        await this.options.wait?.(500 * 2 ** (attempt - 1));
      }
    }
  }

  private async once(url: string, headers: Record<string, string>): Promise<{ json: unknown; next: boolean }> {
    let response: WireResponse;
    // The cause is dropped on purpose: a network error can quote the request headers.
    try { response = await this.options.send({ method: 'GET', url, headers }); } catch { throw new ReadError('transport-error', 'the request did not complete', true); }
    const { status } = response;
    const resetMs = number(response.headers['x-ratelimit-reset']) * 1000;
    const remaining = number(response.headers['x-ratelimit-remaining']);
    if (Number.isFinite(remaining)) this.limit = { remaining, resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null };
    if (status === 403 || status === 429) {
      if (status === 429 || response.headers['x-ratelimit-remaining'] === '0' || response.headers['retry-after'] !== undefined) {
        const now = this.options.clock?.nowMs();
        const seconds = number(response.headers['retry-after']);
        // GitHub asks for at least a minute when it names no time. An unreasonable time is cut to an hour.
        if (now !== undefined) this.pausedUntil = Math.min(now + 3_600_000, Number.isFinite(seconds) ? now + seconds * 1000 : remaining === 0 && resetMs > now ? resetMs : now + 60_000);
        throw new ReadError('rate-limited', 'GitHub asked us to slow down');
      }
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
    const next = /;\s*rel="?next"?/.test(response.headers['link'] ?? '');
    try { return { json: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown, next }; } catch { throw new ReadError('malformed', 'the answer is not JSON', true); }
  }
}

/**
 * What the Cloudflare modules need from the shared connector (Session 04, #32 and #33). This is a
 * consumer port: it holds no transport, credential or registry code. Tests inject a mock.
 */

/** One request, already resolved to a fixed path. The connector adds the origin and the credential. */
export type WireRequest = {
  /** The template that made this request. A connector can match it against its own registry. */
  operation: string;
  /** POST is only used by the two query endpoints, which read and store nothing. */
  method: 'GET' | 'POST';
  path: string;
  query: Readonly<Record<string, string>>;
  body: unknown;
  timeoutMs: number;
  maxBytes: number;
};
export type WireResponse = {
  status: number;
  /** From `Retry-After`, or null when the service did not say. */
  retryAfterMs: number | null;
  /** Parsed JSON, or null when the body was not JSON. */
  body: unknown;
};
/**
 * Sends one request and never retries it. It throws when no complete response arrived. A module that
 * receives this port can only read: there is no method for a change.
 */
export interface ReadPort { exchange(request: WireRequest): Promise<WireResponse> }

export type Environment = 'production' | 'staging' | 'preview' | 'development';
export const RESOURCE_KINDS = ['account', 'zone', 'hostname', 'worker', 'queue', 'd1', 'kv', 'ai_gateway', 'r2', 'workflow'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** One resource the host allows. `tag` is the real identifier: it goes into requests and nowhere else. */
export type Grant = {
  alias: string;
  kind: ResourceKind;
  /** `shared` for something that several environments use, for example an account. */
  environment: Environment | 'shared';
  /** Alias of the account that owns it. An account names itself. */
  account: string;
  tag: string;
  /** Only for a hostname: the alias of its zone. */
  zone?: string;
  /** Only for a Worker: the second identifier that the Builds API uses. */
  buildTag?: string;
};
/**
 * Comes from the authenticated host, never from an agent, a tool argument or a file in a repository.
 * `isCurrent` is asked before every request, so a revoked session stops in the middle of a read.
 */
export interface HostSession { readonly project: string; grants(): readonly Grant[]; isCurrent(): boolean }

import { AxalError, digestOf } from '../contracts.ts';
import { matcher } from '../architecture/schema.ts';
import { ENVIRONMENTS, type Environment } from '../architecture/types.ts';

/** The window over which Cloudflare counts requests. It also blocks a client for this long. */
export const RATE_WINDOW_MS = 5 * 60_000;
/** What Cloudflare allows one user or one account token in a window, over all clients. GraphQL queries count in both. */
const PROVIDER = { requests: 1200, graphql: 300 };
/** Half of what Cloudflare allows, so the dashboard and other clients have room. A policy names its own numbers. */
export const RATE_DEFAULTS = { windowMs: RATE_WINDOW_MS, requestsPerWindow: 600, graphqlPerWindow: 150, requestsPerOperation: 300 } as const;

/**
 * The one place that says how many requests may go out. It holds for every process, connector, retry, page and
 * credential check that touches its accounts. Whoever sets up the host writes it, and no caller can bring a number.
 */
export type RatePolicy = {
  schemaVersion: '1.0.0'; kind: 'CloudflareRatePolicy';
  /** The name of the group of tokens that share a limit at Cloudflare. A manifest names the same one. */
  rateGroup: string;
  /** Grows with each change. */
  revision: number;
  /** Never shorter than the window of Cloudflare. */
  windowMs: number;
  requestsPerWindow: number;
  /** GraphQL queries among them. */
  graphqlPerWindow: number;
  /** Of one operation in one account and environment. */
  requestsPerOperation: number;
  /** Each account and environment belongs to one policy. The tokens of one user may cover several. None retires the group. */
  scopes: { accountId: string; environment: Environment }[];
};
const whole = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const isPolicy = matcher({
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'kind', 'rateGroup', 'revision', 'windowMs', 'requestsPerWindow', 'graphqlPerWindow', 'requestsPerOperation', 'scopes'],
  properties: {
    schemaVersion: { const: '1.0.0' }, kind: { const: 'CloudflareRatePolicy' }, rateGroup: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,63}$' }, revision: whole(1, 1_000_000),
    windowMs: whole(RATE_WINDOW_MS, 60 * 60_000), requestsPerWindow: whole(1, PROVIDER.requests), graphqlPerWindow: whole(1, PROVIDER.graphql), requestsPerOperation: whole(1, PROVIDER.requests),
    scopes: { type: 'array', maxItems: 200, uniqueItems: true, items: { type: 'object', additionalProperties: false, required: ['accountId', 'environment'], properties: { accountId: { type: 'string', pattern: '^[0-9a-f]{32}$' }, environment: { enum: ENVIRONMENTS } } } },
  },
});
const place = (s: { accountId: string; environment: string }): string => `${s.accountId}/${s.environment}`;

/** A checked copy in one fixed form, so equal policies have equal digests. */
export function parseRatePolicy(value: unknown): RatePolicy {
  const bad = (why: string): never => { throw new AxalError('RATE_POLICY_INVALID', why); };
  if (!isPolicy(value)) return bad('the rate policy does not match its schema, or allows more than Cloudflare does');
  const p = structuredClone(value) as RatePolicy;
  if (p.graphqlPerWindow > p.requestsPerWindow || p.requestsPerOperation > p.requestsPerWindow) return bad('a part of the rate is larger than the whole');
  p.scopes.sort((a, b) => (place(a) < place(b) ? -1 : 1));
  return p;
}
export const ratePolicyDigest = (policy: RatePolicy): string => digestOf(parseRatePolicy(policy));

/** The policies of a host. Two that claim one group or one place are a mistake, because each would count for itself. */
export function parseRatePolicies(values: unknown): RatePolicy[] {
  if (!Array.isArray(values) || values.length === 0) throw new AxalError('RATE_POLICY_REQUIRED', 'the host has to say how many requests may go out: give it a rate policy for each account and environment');
  const found = values.map(parseRatePolicy);
  const names = found.map((p) => p.rateGroup), places = found.flatMap((p) => p.scopes.map(place));
  if (new Set(names).size !== names.length || new Set(places).size !== places.length) throw new AxalError('RATE_POLICY_CONFLICT', 'two rate policies have the same group, or cover the same account and environment');
  return found;
}

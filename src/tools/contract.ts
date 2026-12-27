import { AxalError, compileSchema, digestOf } from '#shared';
import type { Attestation, DataClass, SignedRequest } from '../../security/index.ts';

/** The only kinds of tool that can be registered. There is no shell, URL fetch or product write. */
export const FAMILIES = {
  repo: 'tool.repo.read', research: 'revision.read', github: 'github.read', ci: 'ci.read', reference: 'tool.reference.read', advisory: 'tool.advisory.read', test: 'tool.test.request',
} as const;
export type Family = keyof typeof FAMILIES;

export type ToolRegistration = {
  schemaVersion: '1.0.0'; kind: 'ToolRegistration'; id: string; version: number; family: Family; capability: string; dataClass: DataClass; effect: 'read' | 'write';
  /** The person who answers for this tool. They sign the registration, and it ends when they lose their role. */
  sponsorId: string; connectionId: string;
  server: { id: string; origin: string; issuer: string; audience: string; clientId: string; scopes: string[] };
  /** Exactly what the server must announce. A change in any of it, the description included, is drift. */
  tool: { name: string; description: string; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> };
  toolDigest: string;
  limits: { maxInputBytes: number; maxOutputBytes: number; timeoutMs: number; maxAttempts: number; rate: { calls: number; perMs: number } };
  cost: { currency: string; micros: number };
  /** `refuse` for tools whose text should never read like an instruction. Source code and issues can, so they are flagged. */
  instructionText: 'refuse' | 'flag';
  digest: string;
};
export type SignedRegistration = { registration: ToolRegistration; attestation: Attestation };

/** What the token issuer says about the sponsor's token. The token itself is opaque here. */
export type TokenClaims = { issuer: string; subject: string; audience: string | string[]; clientId: string; scopes: string[]; issuedAt: string; expiresAt: string; consentExpiresAt: string };
export type Connection = { id: string; sponsorId: string; serverId: string; origin: string; state: 'connected' | 'disconnected'; claims: TokenClaims };
/** Reads current state on every call. Implementations must not cache. */
export interface ConnectionPort {
  read(connectionId: string): Connection | null;
  /** Hands the credential to `use` and to nothing else. It is never returned, logged or stored by the broker. */
  /** May take a while. The broker checks everything again when the credential arrives. */
  withCredential<T>(connectionId: string, use: (credential: string) => Promise<T>): Promise<T>;
}

export type Exchange = { origin: string; method: 'tools/list' | 'tools/call'; body: string; credential: string; signal: AbortSignal };
export type ExchangeResponse = { status: number; origin: string; contentType: string; body: AsyncIterable<Uint8Array> };
/** One JSON-RPC exchange. An implementation must not follow redirects or retry. None that uses a network is included. */
export interface ToolTransport { exchange(request: Exchange): Promise<ExchangeResponse> }

export type ToolCall = { toolId: string; args: Record<string, unknown>; idempotencyKey: string; signed: SignedRequest };

export const TOOL_REFUSALS = [
  'CALL_INVALID', 'TOOL_UNKNOWN', 'TOOL_REVOKED', 'REGISTRATION_INVALID', 'REGISTRATION_FORGED', 'SPONSOR_NOT_ALLOWED', 'REQUEST_MISMATCH', 'ARGUMENTS_TOO_LARGE', 'ARGUMENTS_INVALID', 'ARGUMENTS_UNSAFE', 'COST_TOO_LOW',
  'CONNECTION_MISSING', 'CONNECTION_REVOKED', 'SPONSOR_MISMATCH', 'TOKEN_ISSUER', 'TOKEN_AUDIENCE', 'TOKEN_CLIENT', 'TOKEN_SUBJECT', 'TOKEN_SCOPE', 'TOKEN_EXPIRED', 'TOKEN_NOT_YET_VALID', 'CONSENT_EXPIRED',
  'IDEMPOTENCY_CONFLICT', 'OPERATION_IN_FLIGHT', 'RECONCILIATION_REQUIRED', 'EFFECT_ALREADY_HAPPENED', 'RATE_LIMITED',
  'SCHEMA_DRIFT', 'REDIRECT_REFUSED', 'ORIGIN_CHANGED', 'CONNECTION_REFUSED', 'SERVER_ERROR', 'TRANSPORT_FAILED', 'TIMEOUT', 'CANCELLED',
  'RESPONSE_TOO_LARGE', 'RESPONSE_MALFORMED', 'SERVER_REQUEST_REFUSED', 'TOOL_REPORTED_ERROR', 'OUTPUT_INVALID', 'OUTPUT_SECRET', 'OUTPUT_INSTRUCTIONS',
] as const;
export type ToolRefusal = (typeof TOOL_REFUSALS)[number];

const COMMON = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs/';
const ref = (name: string) => ({ $ref: `${COMMON}${name}` });
const closed = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const int = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const word = { type: 'string', pattern: '^[a-z][a-z0-9_.-]{1,79}$' };
const https = { type: 'string', pattern: '^https://[a-z0-9.-]+$', maxLength: 200 };
const shape = compileSchema(closed({
  schemaVersion: { const: '1.0.0' }, kind: { const: 'ToolRegistration' }, id: { type: 'string', pattern: '^[a-z][a-z0-9]*\\.[a-z][a-z0-9_]{1,59}$' }, version: int(1, 1_000_000), family: { enum: Object.keys(FAMILIES) }, capability: word,
  dataClass: { enum: ['public_source', 'internal_engineering', 'ci_evidence', 'research_restricted', 'task_state'] }, effect: { enum: ['read', 'write'] }, sponsorId: ref('ActorId'), connectionId: word,
  server: closed({ id: word, origin: https, issuer: https, audience: { type: 'string', pattern: '^https://[a-z0-9./-]+$', maxLength: 300 }, clientId: word, scopes: { type: 'array', minItems: 1, maxItems: 10, uniqueItems: true, items: { type: 'string', pattern: '^[a-z][a-z0-9_]*:read$|^test:request$' } } }),
  tool: closed({ name: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,59}$' }, description: { type: 'string', minLength: 1, maxLength: 500 }, inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }),
  toolDigest: ref('Digest'),
  limits: closed({ maxInputBytes: int(2, 65_536), maxOutputBytes: int(2, 1_048_576), timeoutMs: int(1, 60_000), maxAttempts: int(1, 3), rate: closed({ calls: int(1, 1000), perMs: int(1000, 86_400_000) }) }),
  cost: closed({ currency: ref('Currency'), micros: int(0, 1_000_000_000) }), instructionText: { enum: ['refuse', 'flag'] }, digest: ref('Digest'),
}));

/** Names that turn a narrow tool into a general one. The closed families and schemas are the control; this catches mistakes. */
const GENERAL = /^(?:cmd|command|commands|shell|script|exec|eval|code|url|uri|href|endpoint|host|hostname|headers?|token|authorization|credential|password|secret|api_?key|sql)$/i;

/** Null when every value the schema accepts is closed and bounded. */
export function looseSchema(schema: unknown, forInput: boolean, path = ''): string | null {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return `${path || '/'} is not a schema object`;
  const s = schema as Record<string, unknown>;
  const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'enum', 'const', 'description']);
  for (const key of Object.keys(s)) if (!allowed.has(key)) return `${path || '/'} uses ${key}, which is not supported`;
  if ('enum' in s || 'const' in s) return null;
  switch (s['type']) {
    case 'object': {
      if (s['additionalProperties'] !== false) return `${path || '/'} accepts unknown properties`;
      for (const [name, item] of Object.entries((s['properties'] ?? {}) as Record<string, unknown>)) {
        if (forInput && GENERAL.test(name)) return `${path}/${name} would make this a general tool`;
        const problem = looseSchema(item, forInput, `${path}/${name}`);
        if (problem) return problem;
      }
      return null;
    }
    case 'array': return Number.isSafeInteger(s['maxItems']) ? looseSchema(s['items'], forInput, `${path}/items`) : `${path || '/'} has no maxItems`;
    case 'string': return Number.isSafeInteger(s['maxLength']) ? null : `${path || '/'} has no maxLength`;
    case 'integer': case 'number': case 'boolean': return null;
    default: return `${path || '/'} has no single known type`;
  }
}

const validators = new Map<string, ReturnType<typeof compileSchema>>();
/** Compiling takes milliseconds and the registered schemas rarely change, so each is compiled once. */
export function validatorFor(schema: Record<string, unknown>): ReturnType<typeof compileSchema> {
  const key = digestOf(schema);
  const known = validators.get(key);
  if (known) return known;
  const made = compileSchema(schema);
  if (validators.size >= 500) validators.clear();
  validators.set(key, made);
  return made;
}

export const toolDigest = (tool: ToolRegistration['tool']): string => digestOf(tool);

/** This version reaches synthetic servers only. Both endings are reserved and never resolve on the internet. */
const isSynthetic = (origin: string): boolean => /\.(?:invalid|test)$/.test(new URL(origin).hostname);

export function registrationProblem(value: unknown): string | null {
  const issues = shape(value);
  if (issues.length) return `${issues[0]?.path} ${issues[0]?.message}`;
  const r = value as ToolRegistration;
  if (r.capability !== FAMILIES[r.family]) return 'the capability does not belong to this family';
  if (!r.id.startsWith(`${r.family}.`)) return 'the id does not start with its family';
  if ((r.effect === 'write') !== (r.family === 'test')) return 'only the test family can cause an effect';
  if (r.effect === 'write' && r.limits.maxAttempts !== 1) return 'an effect is never retried';
  if (![r.server.origin, r.server.issuer, r.server.audience].every(isSynthetic)) return 'only synthetic servers can be registered in this version';
  if (r.toolDigest !== toolDigest(r.tool)) return 'the tool digest does not match';
  for (const [name, input] of [['inputSchema', true], ['outputSchema', false]] as const) {
    if (r.tool[name]['type'] !== 'object') return `${name} must describe an object`;
    const loose = looseSchema(r.tool[name], input);
    if (loose) return `${name}: ${loose}`;
    try { validatorFor(r.tool[name]); } catch { return `${name} does not compile`; }
  }
  return null;
}

export const refuseTool = (code: ToolRefusal, message: string): never => { throw new AxalError(code, message); };

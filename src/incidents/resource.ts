/**
 * Shared resource observation (#29, #36, #40): a reading of a queue, a database, a budget or another
 * resource that belongs to no release. It is a contract of its own beside `axal.operational-observation/1`,
 * which stays bound to a release. A commit is never made up to fit one into the other.
 *
 * It is closed metadata like its neighbour. The names are aliases that the owner of the account approved,
 * so no account number, address or customer can be in it. A reader that could not read says `unknown`.
 */
import { AxalError, canonicalize, compileSchema, deriveId, isUtc, scanValue, type Issue } from '#shared';
import type { CommitSha, Digest } from '../mirror/index.ts';
import { GAPS, type ObservationCode, type SignalGap } from './observation.ts';

export const RESOURCE_OBSERVATION_SCHEMA = 'axal.resource-observation/1' as const;
/** `shared` is a resource that several environments use. Neither it nor `development` is a stage of a release. */
export const RESOURCE_ENVIRONMENTS = ['development', 'preview', 'staging', 'production', 'shared'] as const;
export const RESOURCE_KINDS = ['account', 'zone', 'hostname', 'worker', 'd1', 'r2', 'kv', 'queue', 'durable_object', 'vectorize', 'ai_gateway', 'workflow', 'container'] as const;
/** What was measured, with its unit in the name. Higher is worse for every one of them. */
export const SIGNALS = [
  'worker-errors', 'worker-exceeded-resources', 'worker-cpu-us', 'http-server-errors', 'queue-dead-letters', 'queue-backlog', 'queue-oldest-message-age-ms',
  'database-latency-ms', 'database-errors', 'storage-bytes', 'workflow-failures', 'build-failures', 'ai-cost-usd-micros', 'billed-cost-usd-micros',
] as const;
export const COMPARISONS = ['limit', 'baseline', 'share'] as const;
export const RESOURCE_SOURCES = ['cloudflare-metric', 'cloudflare-health', 'cloudflare-billing'] as const;

/** `stale`: the source answered with a window too old to speak of now. The release contract has no such gap and stays as it was. */
export const RESOURCE_GAPS = [...GAPS, 'stale'] as const;
export type ResourceGap = SignalGap | 'stale';

export type ResourceEnvironment = (typeof RESOURCE_ENVIRONMENTS)[number];
export type ResourceKind = (typeof RESOURCE_KINDS)[number];
export type ResourceSignal = (typeof SIGNALS)[number];

/** Proof that one release had all traffic in the window. It is a link and never part of the identity. */
export interface VerifiedRelease { repository: string; releaseSha: CommitSha; evidenceDigest: Digest }

export interface ResourceObservation {
  schemaVersion: typeof RESOURCE_OBSERVATION_SCHEMA;
  /** Aliases that the owner approved. The same alias in two accounts names two resources. */
  project: string;
  account: string;
  resource: string;
  resourceKind: ResourceKind;
  environment: ResourceEnvironment;
  signal: ResourceSignal;
  /** `share`: the value stays a count, and `threshold` is the share of the total worked out as a count. */
  comparison: (typeof COMPARISONS)[number];
  status: 'normal' | 'anomaly' | 'unknown';
  value: number | null;
  /** What was seen of an incomplete value. It can prove that a limit was reached, and never that all is well. */
  lowerBound: number | null;
  /** The limit that applied, after a baseline or a share was worked out. Null when it could not be. */
  threshold: number | null;
  /** Stored rows behind the value. Null when the source does not say. */
  samples: number | null;
  windowFrom: string;
  windowTo: string;
  receivedAt: string;
  /** From this time on, the reading says nothing about the present. */
  staleAt: string;
  /** Digest of the rule or policy version that judged the value. */
  ruleDigest: Digest;
  evidenceDigest: Digest;
  completeness: 'complete' | 'partial';
  gap: ResourceGap | null;
  /** `shared` was measured for a whole account or zone, so no part of it is proven to be this resource's. */
  attribution: 'direct' | 'shared';
  source: (typeof RESOURCE_SOURCES)[number];
  release: VerifiedRelease | null;
}
export type ResourceAdmission = { ok: true; observation: ResourceObservation } | { ok: false; issues: Issue<ObservationCode>[] };

const nullable = (schema: object): object => ({ anyOf: [schema, { type: 'null' }] });
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const alias = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,62}$' };
const time = { type: 'string', maxLength: 24, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$' };
const amount = { type: 'number', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const properties: Record<keyof ResourceObservation, object> = {
  schemaVersion: { const: RESOURCE_OBSERVATION_SCHEMA },
  project: alias, account: alias, resource: alias, resourceKind: { enum: RESOURCE_KINDS }, environment: { enum: RESOURCE_ENVIRONMENTS },
  signal: { enum: SIGNALS }, comparison: { enum: COMPARISONS }, status: { enum: ['normal', 'anomaly', 'unknown'] },
  value: nullable(amount), lowerBound: nullable(amount), threshold: nullable(amount), samples: nullable({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  windowFrom: time, windowTo: time, receivedAt: time, staleAt: time,
  ruleDigest: digest, evidenceDigest: digest,
  completeness: { enum: ['complete', 'partial'] }, gap: nullable({ enum: RESOURCE_GAPS }), attribution: { enum: ['direct', 'shared'] }, source: { enum: RESOURCE_SOURCES },
  release: nullable({
    type: 'object', additionalProperties: false, required: ['repository', 'releaseSha', 'evidenceDigest'],
    properties: { repository: { type: 'string', maxLength: 140, pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' }, releaseSha: { type: 'string', pattern: '^[0-9a-f]{40}$' }, evidenceDigest: digest },
  }),
};
/** JSON Schema 2020-12, for a connector that validates on its own side. */
export const RESOURCE_OBSERVATION_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://axal.vc/model/incidents/resource-observation-1.schema.json',
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
} as const;
const structural = compileSchema(RESOURCE_OBSERVATION_JSON_SCHEMA);

function inconsistencies(o: ResourceObservation): Issue<ObservationCode>[] {
  const issues: Issue<ObservationCode>[] = [];
  const must = (ok: boolean, path: string, message: string, code: ObservationCode = 'OBSERVATION_INCONSISTENT'): void => { if (!ok) issues.push({ code, path, message }); };
  for (const field of ['windowFrom', 'windowTo', 'receivedAt', 'staleAt'] as const) must(isUtc(o[field]), `/${field}`, 'not a real UTC time', 'OBSERVATION_TIME_INVALID');
  must(o.windowFrom < o.windowTo, '/windowFrom', 'the window is empty', 'OBSERVATION_TIME_INVALID');
  must(o.windowTo <= o.receivedAt, '/receivedAt', 'read before its window ended', 'OBSERVATION_TIME_INVALID');
  must(o.windowTo < o.staleAt, '/staleAt', 'stale before its window ended', 'OBSERVATION_TIME_INVALID');
  must((o.completeness === 'partial') === (o.gap !== null), '/gap', 'a partial observation names its gap, and a complete one has none');
  must(o.value === null || o.lowerBound === null, '/lowerBound', 'a known value has no lower bound');
  must(o.value === null || o.completeness === 'complete', '/value', 'an incomplete read has a lower bound, not a value');
  must(o.value === null || o.samples !== 0, '/samples', 'no samples means no value');
  // A missing number is never zero and never well.
  if (o.status === 'normal') must(o.value !== null && o.threshold !== null && o.value <= o.threshold, '/status', 'normal needs a complete value within its limit');
  if (o.status === 'anomaly') must(o.threshold !== null && (o.value ?? o.lowerBound ?? -1) >= o.threshold, '/status', 'an anomaly needs a value or a lower bound that reaches its limit');
  if (o.status === 'unknown') must(o.gap !== null, '/gap', 'an unknown status names its gap');
  return issues;
}

/** Validates an untrusted value. An issue names the rule and the place, never the value or the name of a refused field. */
export function admitResourceObservation(value: unknown): ResourceAdmission {
  const refuse = (code: ObservationCode, message: string): ResourceAdmission => ({ ok: false, issues: [{ code, message, path: '' }] });
  let text: string;
  try { text = canonicalize(value); } catch { return refuse('OBSERVATION_NOT_JSON', 'not a plain JSON value'); }
  if (text.length > 8_192) return refuse('OBSERVATION_FIELD_REFUSED', 'larger than any valid observation');
  const structure = structural(value);
  if (structure.length) return { ok: false, issues: structure.map((issue) => ({ code: 'OBSERVATION_FIELD_REFUSED' as const, path: issue.path, message: issue.message })) };
  if (scanValue(value).length) return refuse('OBSERVATION_SENSITIVE', 'a value looks like a secret or a private reference');
  const observation = JSON.parse(text) as ResourceObservation;
  const issues = inconsistencies(observation);
  return issues.length ? { ok: false, issues } : { ok: true, observation };
}

const EMPTY = { schemaVersion: RESOURCE_OBSERVATION_SCHEMA, value: null, lowerBound: null, threshold: null, samples: null, completeness: 'complete', gap: null, attribution: 'direct', release: null } as const;
type Optional = Exclude<keyof typeof EMPTY, 'schemaVersion'>;
/** Fills the empty fields, then validates. Throws when the result is not a valid observation. */
export function observeResource(fields: Omit<ResourceObservation, 'schemaVersion' | Optional> & Partial<Pick<ResourceObservation, Optional>>): ResourceObservation {
  const result = admitResourceObservation({ ...EMPTY, ...fields });
  if (!result.ok) throw new AxalError(result.issues[0]!.code, 'the resource observation is not valid', { issues: result.issues });
  return result.observation;
}

/** One rule on one window, with one outcome and one proven release. A second read that says the same is the same fact. */
export const resourceObservationId = (o: ResourceObservation): string =>
  deriveId('obs', 'resource', o.project, o.account, o.resourceKind, o.resource, o.environment, o.signal, o.comparison, o.ruleDigest, o.windowFrom, o.windowTo, o.status, o.gap, o.release?.releaseSha ?? null);

/** Joins two copies of one fact, in any order. A bad or missing reading counts from its latest copy, a good one from its earliest. */
export function joinResourceCopies(a: ResourceObservation, b: ResourceObservation): ResourceObservation {
  const text = (o: ResourceObservation): string => canonicalize({ ...o, receivedAt: '', staleAt: '' });
  const base = text(a) <= text(b) ? a : b;
  const pick = (x: string, y: string, last: boolean): string => ((x > y) === last ? x : y);
  const last = a.status !== 'normal';
  return { ...base, receivedAt: pick(a.receivedAt, b.receivedAt, last), staleAt: pick(a.staleAt, b.staleAt, false) };
}

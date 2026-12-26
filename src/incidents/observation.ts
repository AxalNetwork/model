/**
 * Shared operational observation (#29). A connector, such as the Cloudflare
 * connector of #36, emits this record; the incident engine reads nothing else.
 *
 * It is closed metadata: enumerations, identifiers, times and digests. There
 * is no field for a message, a URL, a log line, a person or a customer, and a
 * record with an unknown field is refused before anything is stored. A reader
 * that could not read a signal says `unknown`. It never sends zero or success.
 */
import { AxalError, canonicalize, compileSchema, deriveId, isUtc, scanValue, type Issue } from '#shared';
import type { CommitSha, Digest } from '../mirror/index.ts';
import type { Cause } from '../diagnosis/index.ts';

export const OBSERVATION_SCHEMA = 'axal.operational-observation/1' as const;

export const ENVIRONMENTS = ['ci', 'preview', 'staging', 'production'] as const;
/** The part of a release that was observed. */
export const STAGES = ['build', 'test', 'security', 'admission', 'migration', 'publish', 'version', 'smoke', 'health', 'rollback'] as const;
/** What was measured. Waiting, running, checking the live service and rolling back are different facts. */
export const KINDS = ['queue', 'execution', 'verification', 'rollback'] as const;
export const STATUSES = ['waiting', 'delayed', 'running', 'passed', 'failed', 'timed-out', 'incomplete', 'cancelled', 'skipped', 'unknown'] as const;
export const SOURCES = ['github-check', 'github-run', 'github-job', 'smoke-receipt', 'migration-receipt', 'host-version', 'cloudflare-deployment', 'cloudflare-metric', 'cloudflare-health'] as const;
export const REASONS = ['red-main', 'code-error', 'typecheck-failure', 'build-failure', 'dependency-failure', 'migration-conflict', 'security-check-missing', 'runner-capacity', 'queue-delay', 'flaky-test', 'admission-failure', 'deployment-failure', 'smoke-failure'] as const satisfies readonly Exclude<Cause, 'insufficient-evidence'>[];
/** Why a signal is partial or unknown. */
export const GAPS = ['access-lost', 'rate-limited', 'transport-error', 'malformed', 'partial-read', 'outside-retention', 'not-collected', 'sampled-out', 'result-unusable'] as const;
export const METRICS = ['error-rate', 'p95-latency-ms', 'queue-backlog', 'oldest-message-age-ms'] as const;

export type Environment = (typeof ENVIRONMENTS)[number];
export type ObservedStage = (typeof STAGES)[number];
export type ObservationKind = (typeof KINDS)[number];
export type ObservedStatus = (typeof STATUSES)[number];
export type ObservationSource = (typeof SOURCES)[number];
export type Reason = (typeof REASONS)[number];
export type SignalGap = (typeof GAPS)[number];

/** One bounded reading. Higher is worse for every metric. `samples: 0` means that nothing was measured. */
export interface Measure {
  metric: (typeof METRICS)[number];
  value: number | null;
  /** The limit that decided the status. */
  threshold: number;
  samples: number;
  windowSeconds: number;
}

export interface OperationalObservation {
  schemaVersion: typeof OBSERVATION_SCHEMA;
  repository: string;
  service: string;
  environment: Environment;
  /** Null when the fact belongs to no host, such as a build. */
  host: string | null;
  /** The release that this observation is about. */
  releaseSha: CommitSha;
  /** The commit that the running service reported. Null when it reported none or was not asked. */
  servedSha: CommitSha | null;
  /** Provider id of the deployed version. */
  deploymentVersion: string | null;
  runId: number | null;
  attempt: number | null;
  jobId: number | null;
  /**
   * Digest of the name of the job, check, probe or migration. The same work has the same digest in every run.
   * Null only for a version check, a rollback or a measured metric. Without it, one job's pass could answer for another.
   */
  work: Digest | null;
  stage: ObservedStage;
  kind: ObservationKind;
  status: ObservedStatus;
  reason: Reason | null;
  /** When the work or the probe began. A result without it cannot prove a recovery. */
  startedAt: string | null;
  /** When the source says that the status became true. */
  observedAt: string;
  /** When the connector received it. Used for lag only. */
  receivedAt: string;
  source: ObservationSource;
  /** Digest of the sanitized record that this was made from. */
  evidenceDigest: Digest;
  completeness: 'complete' | 'partial';
  gap: SignalGap | null;
  measure: Measure | null;
}

export type ObservationCode = 'OBSERVATION_NOT_JSON' | 'OBSERVATION_FIELD_REFUSED' | 'OBSERVATION_INCONSISTENT' | 'OBSERVATION_TIME_INVALID' | 'OBSERVATION_SENSITIVE' | 'OBSERVATION_OUT_OF_SCOPE' | 'OBSERVATION_FROM_THE_FUTURE';
export type Admission = { ok: true; observation: OperationalObservation } | { ok: false; issues: Issue<ObservationCode>[] };

const nullable = (schema: object): object => ({ anyOf: [schema, { type: 'null' }] });
const sha = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const time = { type: 'string', maxLength: 24, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$' };
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const amount = { type: 'number', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

const properties: Record<keyof OperationalObservation, object> = {
  schemaVersion: { const: OBSERVATION_SCHEMA },
  repository: { type: 'string', maxLength: 140, pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' },
  service: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
  environment: { enum: ENVIRONMENTS },
  host: nullable({ type: 'string', maxLength: 253, pattern: '^[a-z0-9-]{1,63}(\\.[a-z0-9-]{1,63})+$' }),
  releaseSha: sha,
  servedSha: nullable(sha),
  deploymentVersion: nullable({ type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }),
  runId: nullable(positive), attempt: nullable(positive), jobId: nullable(positive),
  work: nullable(digest),
  stage: { enum: STAGES }, kind: { enum: KINDS }, status: { enum: STATUSES },
  reason: nullable({ enum: REASONS }),
  startedAt: nullable(time), observedAt: time, receivedAt: time,
  source: { enum: SOURCES },
  evidenceDigest: digest,
  completeness: { enum: ['complete', 'partial'] },
  gap: nullable({ enum: GAPS }),
  measure: nullable({
    type: 'object', additionalProperties: false, required: ['metric', 'value', 'threshold', 'samples', 'windowSeconds'],
    properties: { metric: { enum: METRICS }, value: nullable(amount), threshold: amount, samples: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, windowSeconds: { type: 'integer', minimum: 1, maximum: 604_800 } },
  }),
};
/** JSON Schema 2020-12, for a connector that validates on its own side. */
export const OBSERVATION_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://axal.vc/model/incidents/operational-observation-1.schema.json',
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
} as const;
const structural = compileSchema(OBSERVATION_JSON_SCHEMA);

const ALLOWED: Record<ObservationKind, { stages: readonly ObservedStage[]; statuses: readonly ObservedStatus[] }> = {
  queue: { stages: STAGES, statuses: ['waiting', 'delayed', 'passed', 'cancelled', 'unknown'] },
  execution: { stages: ['build', 'test', 'security', 'admission', 'migration', 'publish'], statuses: ['running', 'passed', 'failed', 'timed-out', 'incomplete', 'cancelled', 'skipped', 'unknown'] },
  verification: { stages: ['version', 'smoke', 'health'], statuses: ['running', 'passed', 'failed', 'timed-out', 'cancelled', 'skipped', 'unknown'] },
  rollback: { stages: ['rollback'], statuses: ['running', 'passed', 'failed', 'timed-out', 'incomplete', 'cancelled', 'skipped', 'unknown'] },
};
export const isProblem = (status: ObservedStatus): boolean => status === 'failed' || status === 'timed-out' || status === 'incomplete' || status === 'delayed';
const isTerminal = (status: ObservedStatus): boolean => isProblem(status) || status === 'passed' || status === 'cancelled' || status === 'skipped';

function inconsistencies(o: OperationalObservation): Issue<ObservationCode>[] {
  const issues: Issue<ObservationCode>[] = [];
  const must = (ok: boolean, path: string, message: string, code: ObservationCode = 'OBSERVATION_INCONSISTENT'): void => { if (!ok) issues.push({ code, path, message }); };
  for (const field of ['startedAt', 'observedAt', 'receivedAt'] as const) must(o[field] === null || isUtc(o[field]), `/${field}`, 'not a real UTC time', 'OBSERVATION_TIME_INVALID');
  must(o.startedAt === null || o.startedAt <= o.observedAt, '/startedAt', 'started after it was observed', 'OBSERVATION_TIME_INVALID');
  must(ALLOWED[o.kind].stages.includes(o.stage), '/stage', 'this kind does not exist for this stage');
  must(ALLOWED[o.kind].statuses.includes(o.status), '/status', 'this status does not exist for this kind');
  must((o.runId === null) === (o.attempt === null), '/attempt', 'give both the run and the attempt, or neither');
  must(o.jobId === null || o.runId !== null, '/jobId', 'a job needs its run');
  must(o.work !== null || o.measure !== null || (o.kind !== 'queue' && (o.stage === 'version' || o.stage === 'rollback')), '/work', 'name the work, so that one job cannot answer for another');
  must((o.completeness === 'partial') === (o.gap !== null), '/gap', 'a partial observation names its gap, and a complete one has none');
  must(o.status !== 'unknown' || o.gap !== null, '/gap', 'an unknown status names its gap');
  must(o.reason === null || isProblem(o.status), '/reason', 'only a problem has a reason');
  must(o.kind !== 'verification' || o.host !== null, '/host', 'a check of the live service names its host');
  must(o.kind === 'verification' || o.kind === 'rollback' || o.servedSha === null, '/servedSha', 'only a check of the live service or a rollback knows what is served');
  if (o.stage === 'version' && o.kind === 'verification') {
    must(o.status !== 'passed' || o.servedSha === o.releaseSha, '/servedSha', 'a version check passes only when the host serves this release');
    must(o.status !== 'failed' || o.servedSha !== o.releaseSha, '/servedSha', 'a version check cannot fail when the host serves this release');
  }
  must(o.kind !== 'rollback' || o.status !== 'passed' || (o.servedSha !== null && o.servedSha !== o.releaseSha), '/servedSha', 'a finished rollback names the older release that it restored');
  if (o.measure) {
    const { value, samples, threshold } = o.measure;
    must(o.kind === 'verification' && o.stage === 'health', '/measure', 'a measure belongs to a health check');
    must(value !== null || o.status === 'unknown', '/measure/value', 'a missing value is unknown');
    must((samples === 0) === (value === null), '/measure/samples', 'no samples means no value');
    must(value === null || o.status !== 'passed' || value <= threshold, '/measure/value', 'the value is over its threshold');
    must(value === null || o.status !== 'failed' || value > threshold, '/measure/value', 'the value is within its threshold');
  }
  return issues;
}

/** Validates an untrusted value. An issue names the rule and the place, never the value or the name of a refused field. */
export function admitObservation(value: unknown): Admission {
  let text: string;
  try { text = canonicalize(value); } catch { return refuse('OBSERVATION_NOT_JSON', 'not a plain JSON value'); }
  if (text.length > 8_192) return refuse('OBSERVATION_FIELD_REFUSED', 'larger than any valid observation');
  const structure = structural(value);
  if (structure.length) {
    return { ok: false, issues: structure.map((issue) => ({ code: 'OBSERVATION_FIELD_REFUSED' as const, path: issue.path, message: issue.message })) };
  }
  if (scanValue(value).length) return refuse('OBSERVATION_SENSITIVE', 'a value looks like a secret or a private reference');
  const observation = JSON.parse(text) as OperationalObservation;
  const issues = inconsistencies(observation);
  return issues.length ? { ok: false, issues } : { ok: true, observation };
}
const refuse = (code: ObservationCode, message: string): Admission => ({ ok: false, issues: [{ code, message, path: '' }] });

const EMPTY = {
  schemaVersion: OBSERVATION_SCHEMA, host: null, servedSha: null, deploymentVersion: null, runId: null, attempt: null, jobId: null, work: null,
  reason: null, startedAt: null, completeness: 'complete', gap: null, measure: null,
} as const;
type Optional = Exclude<keyof typeof EMPTY, 'schemaVersion'>;
/** Fills the empty fields, then validates. Throws when the result is not a valid observation. */
export function observe(fields: Omit<OperationalObservation, 'schemaVersion' | Optional> & Partial<Pick<OperationalObservation, Optional>>): OperationalObservation {
  const result = admitObservation({ ...EMPTY, ...fields });
  if (!result.ok) throw new AxalError(result.issues[0]!.code, 'the observation is not valid', { issues: result.issues });
  return result.observation;
}

/**
 * Identity of the fact, not of the message that carried it. A webhook and a later read of the same finished attempt
 * may differ in time, source and reason, and still are one fact. A probe outside any run is told apart by its time.
 */
export function observationId(o: OperationalObservation): string {
  const once = o.runId !== null && isTerminal(o.status);
  return deriveId('obs', o.repository, o.service, o.environment, o.host, o.releaseSha, o.servedSha, o.runId, o.attempt, o.work, o.measure?.metric ?? null, o.stage, o.kind, o.status, o.gap, once ? null : o.observedAt);
}

const later = (a: string, b: string): string => (a > b ? a : b);
const least = <T extends string>(a: T | null, b: T | null): T | null => (a === null ? b : b === null ? a : a < b ? a : b);
/** Joins two copies of one fact. The order and the number of copies never change the result. */
export function joinCopies(a: OperationalObservation, b: OperationalObservation): OperationalObservation {
  const rest = (o: OperationalObservation): string => canonicalize([o.source, o.evidenceDigest, o.jobId, o.deploymentVersion, o.measure]);
  const base = rest(a) <= rest(b) ? a : b;
  // The latest sight of a problem or a doubt counts, so that a recovery must begin after all of them. A pass counts from its earliest.
  const observedAt = a.status === 'passed' ? least(a.observedAt, b.observedAt)! : later(a.observedAt, b.observedAt);
  const startedAt = least(a.startedAt, b.startedAt);
  // A start that contradicts the finish is dropped. Without a start, a result proves no recovery.
  return { ...base, observedAt, receivedAt: least(a.receivedAt, b.receivedAt)!, startedAt: startedAt !== null && startedAt > observedAt ? null : startedAt, reason: least(a.reason, b.reason) };
}

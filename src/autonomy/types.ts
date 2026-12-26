/** Records of the autonomy register (#30). Each is validated at the boundary and named by its digest. */
import { AxalError, compileSchema, digestOf, deriveId, isUtc, type Issue, type Sha256Digest } from '#shared';

/**
 * Every effect that a class may ever have. Both replace one local folder that can be put back. Deployments, merges,
 * credentials, billing, customer writes and migrations are not here, so no class can ask for them.
 */
export const EFFECTS = ['index.rebuild', 'report.refresh'] as const;
export type Effect = (typeof EFFECTS)[number];
/** Fixed by #30. A class cannot lower them. */
export const REQUIRED = { cases: 50, drills: 20 } as const;
/** Where evidence comes from. An engine counts only evidence of its own kind. */
export type Environment = 'synthetic' | 'local';

/** One exact way of doing one kind of work. Any change makes a new digest, which has no evidence yet. */
export type TaskClass = {
  schemaVersion: 'axal.autonomy-class/1'; id: string; version: number; effect: Effect;
  /** The folder, with a final slash, that targets must lie in. */
  scope: string;
  /** The only principal that may do this work. */
  actorId: string;
  tool: { id: string; digest: Sha256Digest };
  model: { id: string; digest: Sha256Digest } | null;
  risk: 'low';
  maxCostMicros: number; maxWallMs: number; maxFiles: number; maxBytes: number;
  /** Agreed with the owner of the target. Null until then, which keeps the class off. */
  recoveryTargetMs: number | null;
  compensation: 'restore_previous';
  /** Who is asked when the engine cannot put things back. */
  escalation: string;
  /** The rules by which shadow cases are graded. */
  suiteDigest: Sha256Digest;
};
/** One exact piece of work. An approval covers this digest and nothing else. */
export type Operation = {
  schemaVersion: 'axal.autonomy-operation/1'; classDigest: Sha256Digest; project: string; taskId: string; sourceSha: string; policyVersion: string;
  target: string; inputs: Record<string, Sha256Digest>;
};
/** What a person switches on, for how long and how often, on which evidence. */
export type Activation = {
  schemaVersion: 'axal.autonomy-activation/1'; project: string; classDigest: Sha256Digest; evidenceDigest: Sha256Digest; maxUses: number; notBefore: string; expiresAt: string;
};
/** What a person would have done, written down without seeing the prediction. Null means: nothing. */
export type Grade = {
  schemaVersion: 'axal.autonomy-grade/1'; project: string; caseId: string; suiteDigest: Sha256Digest; graderId: string; action: { target: string; inputs: Record<string, Sha256Digest> } | null;
};
/** One rehearsed rollback, signed by the principal that ran it. */
export type RollbackDrill = {
  schemaVersion: 'axal.autonomy-drill/1'; project: string; classDigest: Sha256Digest; trial: string; interruption: 'stop' | 'kill'; restored: boolean; recoveryMs: number; operatorId: string;
};

const obj = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const int = (minimum: number, maximum: number): object => ({ type: 'integer', minimum, maximum });
const orNull = (schema: object): object => ({ anyOf: [schema, { type: 'null' }] });
const D = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs';
const digest = { $ref: `${D}/Digest` };
const time = { $ref: `${D}/Timestamp` };
const name = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,79}$' };
const actor = (type: string): object => ({ type: 'string', pattern: `^${type}:[a-z0-9][a-z0-9._-]{0,79}$` });
const folder = '[a-z0-9][a-z0-9_-]{0,63}';
const target = { type: 'string', maxLength: 300, pattern: `^${folder}(?:/${folder})+$` };
const inputs = { type: 'object', minProperties: 1, maxProperties: 50, propertyNames: name, additionalProperties: digest };
const tool = obj({ id: name, digest });
const version = (v: string): object => ({ const: v });
const project = { $ref: `${D}/Project` };
const SCHEMAS = {
  TaskClass: obj({
    schemaVersion: version('axal.autonomy-class/1'), id: name, version: int(1, 1_000_000), effect: { enum: [...EFFECTS] }, scope: { type: 'string', maxLength: 200, pattern: `^(?:${folder}/)+$` }, actorId: actor('agent'), tool, model: orNull(tool),
    risk: { const: 'low' }, maxCostMicros: int(0, 10_000_000), maxWallMs: int(1, 3_600_000), maxFiles: int(1, 10_000), maxBytes: int(1, 1 << 30), recoveryTargetMs: orNull(int(1, 3_600_000)), compensation: { const: 'restore_previous' }, escalation: actor('human'), suiteDigest: digest,
  }),
  Operation: obj({ schemaVersion: version('axal.autonomy-operation/1'), classDigest: digest, project, taskId: { $ref: `${D}/TaskId` }, sourceSha: { $ref: `${D}/SourceSha` }, policyVersion: { $ref: `${D}/PolicyVersion` }, target, inputs }),
  Activation: obj({ schemaVersion: version('axal.autonomy-activation/1'), project, classDigest: digest, evidenceDigest: digest, maxUses: int(1, 1000), notBefore: time, expiresAt: time }),
  Grade: obj({ schemaVersion: version('axal.autonomy-grade/1'), project, caseId: { $ref: `${D}/RecordId` }, suiteDigest: digest, graderId: { $ref: `${D}/ActorId` }, action: orNull(obj({ target, inputs })) }),
  RollbackDrill: obj({ schemaVersion: version('axal.autonomy-drill/1'), project, classDigest: digest, trial: name, interruption: { enum: ['stop', 'kill'] }, restored: { type: 'boolean' }, recoveryMs: int(0, 86_400_000), operatorId: { $ref: `${D}/ActorId` } }),
} as const;
type Kinds = { TaskClass: TaskClass; Operation: Operation; Activation: Activation; Grade: Grade; RollbackDrill: RollbackDrill };
const checks = Object.fromEntries(Object.entries(SCHEMAS).map(([k, s]) => [k, compileSchema(s)])) as Record<keyof Kinds, (value: unknown) => Issue[]>;

/** Returns a private copy, or throws with the first problem. */
export function parse<K extends keyof Kinds>(kind: K, value: unknown): Kinds[K] {
  const issues = checks[kind](value);
  if (issues.length) throw new AxalError('RECORD_INVALID', `${kind}: ${issues[0]!.path} ${issues[0]!.message}`, { issues });
  const copy = structuredClone(value) as Kinds[K];
  if (kind === 'Activation') {
    const a = copy as Activation;
    if (!isUtc(a.notBefore) || !isUtc(a.expiresAt) || a.expiresAt <= a.notBefore) throw new AxalError('RECORD_INVALID', 'an activation must end after it starts');
  }
  return copy;
}

/** The subject that a signed decision names. */
export const subjectOf = (record: Operation | Activation): { kind: 'Artifact'; id: string; digest: Sha256Digest } => {
  const digest = digestOf(record);
  return { kind: 'Artifact', id: deriveId('art', digest), digest };
};

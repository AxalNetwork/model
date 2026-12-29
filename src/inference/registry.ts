import { AxalError, compileSchema, digestOf, isUtc, type Sha256Digest } from '#shared';
import { SPECIALTIES, type Specialty } from './specialty.ts';
import { CAPABILITIES, TASK_CLASSES, type Capability, type RuntimeName, type TaskClass } from './contract.ts';

/** One exact combination of weights, conversion, runtime and settings. Changing any field makes a new model. */
export type ModelEntry = {
  id: string;
  locality: 'local' | 'synthetic' | 'hosted';
  source: { repository: string; revision: string; baseRepository: string; baseRevision: string } | null;
  weightsDigest: Sha256Digest;
  quantization: string;
  templateDigest: Sha256Digest | null;
  /** Tokenizer, architecture settings and every other file next to the weights. Needed when the runtime reports one. */
  configDigest?: Sha256Digest;
  runtime: { name: RuntimeName; version: string };
  license: { spdx: string; evidenceDigest: Sha256Digest | null; commercialUse: 'permitted' | 'restricted' | 'unknown'; decisionId: string | null; expiresAt: string | null };
  capabilities: Capability[];
  /** The context this entry is served with. Not the published maximum. */
  contextTokens: number;
  maxOutputTokens: number;
  parallel: number;
  /** Whole process at full context and full parallelism. */
  memory: { peakBytes: number; basis: 'measured' | 'projected' };
  /** Whole machine during generation. `rated_maximum` overstates energy, which is safe for a budget. */
  power: { milliwatts: number; basis: 'measured' | 'rated_maximum' };
  embeddingDimensions: number | null;
  rateCard: { id: string; version: number };
};
/** The result of one evaluation of one model on one machine for one class of task. */
export type Qualification = {
  id: string; modelId: string; modelDigest: Sha256Digest; taskClass: TaskClass; hardwareProfile: string;
  /** Measured on this kind of work only. Absent: measured on a general suite, which counts for no specialty. */
  specialty?: Specialty;
  /** Synthetic evidence can never qualify a real model. */
  origin: 'measured' | 'synthetic';
  verdict: 'qualified' | 'rejected';
  suiteDigest: Sha256Digest; reportDigest: Sha256Digest; reviewId: string | null;
  sampleSize: number; acceptedPpm: number; latencyP95Ms: number | null;
  measuredAt: string; expiresAt: string;
};

const D = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs';
const obj = (properties: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties: { ...properties, ...optional } });
const int = (minimum: number, maximum = Number.MAX_SAFE_INTEGER): object => ({ type: 'integer', minimum, maximum });
const orNull = (schema: object): object => ({ anyOf: [schema, { type: 'null' }] });
const digest = { $ref: `${D}/Digest` };
const time = { $ref: `${D}/Timestamp` };
const id = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' };
const text = { type: 'string', minLength: 1, maxLength: 200 };
const sha = { type: 'string', pattern: '^[0-9a-f]{40}$' };
export const MODEL_ENTRY_SCHEMA = obj({
  id, locality: { enum: ['local', 'synthetic', 'hosted'] }, source: orNull(obj({ repository: text, revision: sha, baseRepository: text, baseRevision: sha })),
  weightsDigest: digest, quantization: text, templateDigest: orNull(digest), runtime: obj({ name: { enum: ['mlx-lm', 'llama.cpp', 'ollama', 'synthetic', 'hosted'] }, version: text }),
  license: obj({ spdx: text, evidenceDigest: orNull(digest), commercialUse: { enum: ['permitted', 'restricted', 'unknown'] }, decisionId: orNull({ $ref: `${D}/RecordId` }), expiresAt: orNull(time) }),
  capabilities: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: [...CAPABILITIES] } },
  contextTokens: int(1), maxOutputTokens: int(0), parallel: int(1, 64), memory: obj({ peakBytes: int(0), basis: { enum: ['measured', 'projected'] } }), power: obj({ milliwatts: int(0), basis: { enum: ['measured', 'rated_maximum'] } }),
  embeddingDimensions: orNull(int(1)), rateCard: obj({ id: text, version: int(1) }),
}, { configDigest: digest });
const entryIssues = compileSchema(MODEL_ENTRY_SCHEMA);
const qualificationIssues = compileSchema(obj({
  id, modelId: id, modelDigest: digest, taskClass: { enum: [...TASK_CLASSES] }, hardwareProfile: id, origin: { enum: ['measured', 'synthetic'] }, verdict: { enum: ['qualified', 'rejected'] },
  suiteDigest: digest, reportDigest: digest, reviewId: orNull({ $ref: `${D}/RecordId` }), sampleSize: int(0), acceptedPpm: int(0, 1_000_000), latencyP95Ms: orNull(int(0)), measuredAt: time, expiresAt: time,
}, { specialty: { enum: [...SPECIALTIES] } }));

export function assertModelEntry(value: unknown): ModelEntry {
  const issues = entryIssues(value);
  if (issues.length) throw new AxalError('MODEL_INVALID', `model entry: ${issues[0]!.path} ${issues[0]!.message}`, { issues });
  const e = value as ModelEntry;
  // An unpinned revision is refused here, so an unknown revision can never be routed to.
  if (e.locality === 'local' && e.source === null) throw new AxalError('MODEL_INVALID', 'a local model needs an exact source revision');
  if ((e.locality === 'hosted') !== (e.runtime.name === 'hosted') || (e.locality === 'synthetic') !== (e.runtime.name === 'synthetic')) throw new AxalError('MODEL_INVALID', 'the runtime does not match the locality');
  if (e.capabilities.includes('embed') !== (e.embeddingDimensions !== null)) throw new AxalError('MODEL_INVALID', 'only an embedding model has dimensions, and it must state them');
  return e;
}

export class ModelRegistry {
  readonly #models = new Map<string, { entry: ModelEntry; digest: Sha256Digest }>();
  readonly #qualifications = new Map<string, Qualification>();

  register(value: unknown): Sha256Digest {
    const entry = structuredClone(assertModelEntry(value));
    const digest = digestOf(entry);
    const existing = this.#models.get(entry.id);
    if (existing && existing.digest !== digest) throw new AxalError('MODEL_CONFLICT', `${entry.id} is already registered with other settings`);
    this.#models.set(entry.id, { entry, digest });
    return digest;
  }
  /** Admitting a qualification is not a promotion: routing still checks its age, machine, origin and rights. */
  qualify(value: unknown): void {
    const issues = qualificationIssues(value);
    if (issues.length) throw new AxalError('QUALIFICATION_INVALID', `qualification: ${issues[0]!.path} ${issues[0]!.message}`, { issues });
    const q = structuredClone(value as Qualification);
    const model = this.#models.get(q.modelId);
    if (!model) throw new AxalError('QUALIFICATION_INVALID', 'the model is not registered');
    if (!isUtc(q.measuredAt) || !isUtc(q.expiresAt) || q.expiresAt <= q.measuredAt) throw new AxalError('QUALIFICATION_INVALID', 'a qualification must expire after it was measured');
    if (q.verdict === 'qualified' && q.sampleSize < 1) throw new AxalError('QUALIFICATION_INVALID', 'nothing was measured');
    if (q.origin === 'measured' && q.verdict === 'qualified' && q.reviewId === null) throw new AxalError('QUALIFICATION_INVALID', 'a measured qualification needs an independent review');
    if ((q.origin === 'synthetic') !== (model.entry.locality === 'synthetic')) throw new AxalError('QUALIFICATION_INVALID', 'synthetic evidence qualifies synthetic models only');
    const existing = this.#qualifications.get(q.id);
    if (existing && digestOf(existing) !== digestOf(q)) throw new AxalError('MODEL_CONFLICT', `${q.id} already exists with other results`);
    this.#qualifications.set(q.id, q);
  }
  get(modelId: string): { entry: ModelEntry; digest: Sha256Digest } | undefined { return this.#models.get(modelId); }
  /** Sorted by id, so the registration order cannot change a route. */
  models(): { entry: ModelEntry; digest: Sha256Digest }[] { return [...this.#models.values()].sort((a, b) => (a.entry.id < b.entry.id ? -1 : 1)); }
  /** The newest result for exactly this task, machine and specialty. A newer rejection therefore replaces an older pass. */
  latest(modelId: string, taskClass: TaskClass, hardwareProfile: string, specialty?: Specialty): Qualification | undefined {
    return [...this.#qualifications.values()].filter((q) => q.modelId === modelId && q.taskClass === taskClass && q.hardwareProfile === hardwareProfile && q.specialty === specialty)
      .sort((a, b) => (a.measuredAt === b.measuredAt ? (a.verdict === b.verdict ? (a.id < b.id ? 1 : -1) : a.verdict === 'rejected' ? -1 : 1) : a.measuredAt < b.measuredAt ? 1 : -1))[0];
  }
}

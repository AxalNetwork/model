import { AxalError, compileSchema, digestOf, isUtc, type Sha256Digest } from '#shared';

/** One exact configuration. If any field changes, it is another system and needs its own runs. */
export type SystemPin = {
  systemId: string; models: { modelId: string; modelDigest: Sha256Digest }[]; quantization: string; runtime: string;
  promptDigest: Sha256Digest; toolsDigest: Sha256Digest; retrievalDigest: Sha256Digest; graphDigest: Sha256Digest; policyVersion: string; hardwareProfile: string;
  /** One rights decision for each model. */
  rights: { modelDigest: Sha256Digest; decisionId: string; expiresAt: string | null }[];
};
/** Fixed before the first run. `freeze` seals it, and a changed manifest is another comparison. */
export type Manifest = {
  schemaVersion: 'axal.comparison/1'; id: string; frozenAt: string;
  /** Synthetic comparisons test this module. They can never change a deployment. */
  origin: 'measured' | 'synthetic';
  incumbent: SystemPin; challenger: SystemPin;
  /** Which of the two runs today. When it is the challenger, the comparison watches it and can roll it back. */
  deployed: 'incumbent' | 'challenger';
  split: 'development' | 'qualification'; packCommitment: Sha256Digest; graderDigest: Sha256Digest; gatesRevision: number;
  /** In the order of the evaluation pack. */
  cases: { caseId: string; stratum: string }[]; plannedRepeats: number; seed: string; currency: string;
  /** Rate for measured review time. The cost of a trial does not include it. */
  reviewMicrosPerHour: number;
  rules: {
    minimumCases: number;
    /** The largest loss in pass rate that still counts as "not worse", in parts per million. */
    marginPpm: number;
    /** The smallest saving that is worth a change, in parts per million of the cost per accepted task. */
    minimumSavingPpm: number;
  };
  digest: Sha256Digest;
};

const obj = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: object, minItems = 1): object => ({ type: 'array', minItems, items });
const text = { type: 'string', minLength: 1, maxLength: 200 };
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const id = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{1,79}$' };
const ppm = { type: 'integer', minimum: 0, maximum: 1_000_000 };
const system = obj({
  systemId: id, models: list(obj({ modelId: text, modelDigest: digest })), quantization: text, runtime: text, promptDigest: digest, toolsDigest: digest, retrievalDigest: digest, graphDigest: digest, policyVersion: text, hardwareProfile: text,
  rights: list(obj({ modelDigest: digest, decisionId: { type: 'string', pattern: '^dec_[A-Za-z0-9]{8,}$' }, expiresAt: { anyOf: [text, { type: 'null' }] } }), 0),
});
const issuesOf = compileSchema(obj({
  schemaVersion: { const: 'axal.comparison/1' }, id, frozenAt: text, origin: { enum: ['measured', 'synthetic'] }, incumbent: system, challenger: system, deployed: { enum: ['incumbent', 'challenger'] }, split: { enum: ['development', 'qualification'] },
  packCommitment: digest, graderDigest: digest, gatesRevision: { type: 'integer', minimum: 1 }, cases: list(obj({ caseId: text, stratum: text })), plannedRepeats: { type: 'integer', minimum: 1, maximum: 100 }, seed: text, currency: { type: 'string', pattern: '^[A-Z]{3}$' }, reviewMicrosPerHour: { type: 'integer', minimum: 0, maximum: 1e12 },
  rules: obj({ minimumCases: { type: 'integer', minimum: 1, maximum: 100_000 }, marginPpm: ppm, minimumSavingPpm: ppm }), digest,
}));

export function freeze(body: Omit<Manifest, 'digest'>): Manifest { return assertManifest({ ...body, digest: digestOf(body) }); }
export function assertManifest(value: unknown): Manifest {
  const bad = (why: string): never => { throw new AxalError('MANIFEST_INVALID', why); };
  const issues = issuesOf(value);
  if (issues.length) bad(`${issues[0]!.path} ${issues[0]!.message}`);
  const m = value as Manifest;
  const { digest: d, ...body } = m;
  if (digestOf(body) !== d) bad('the manifest changed after it was frozen');
  if (!isUtc(m.frozenAt) || [...m.incumbent.rights, ...m.challenger.rights].some((r) => r.expiresAt !== null && !isUtc(r.expiresAt))) bad('times must be UTC with milliseconds');
  if (m.incumbent.systemId === m.challenger.systemId) bad('a system cannot be compared with itself');
  if (new Set(m.cases.map((c) => c.caseId)).size !== m.cases.length) bad('a case is listed twice');
  return m;
}

export type Slot = { position: number; caseId: string; repeat: number; systemId: string };
/**
 * Both systems run each case directly after each other, in random order. Slow drift, such as heat or a
 * background task, then hits both. The seed is in the manifest, so anybody can check the order.
 */
export function schedule(m: Manifest): Slot[] {
  const key = (...parts: unknown[]): string => digestOf([m.seed, ...parts]);
  const pairs = m.cases.flatMap((c) => Array.from({ length: m.plannedRepeats }, (_, i) => ({ caseId: c.caseId, repeat: i + 1, k: key('case', c.caseId, i + 1) }))).sort((a, b) => a.repeat - b.repeat || (a.k < b.k ? -1 : 1));
  return pairs.flatMap((p) => {
    const systems = [m.incumbent.systemId, m.challenger.systemId];
    if (Number.parseInt(key('first', p.caseId, p.repeat).slice(-1), 16) % 2) systems.reverse();
    return systems.map((systemId) => ({ caseId: p.caseId, repeat: p.repeat, systemId }));
  }).map((s, i) => ({ position: i + 1, ...s }));
}

/** Test identities, and invented measurements for model admission (#139). Nothing here was ever measured or decided. */
import { digestOf, toUtc, type Database, type Decision, type Sha256Digest } from '#shared';
import { resultDigest, statementDigest, type QualificationDecision, type ReadinessInput, type ResultRef, type ResultReview } from '../../bench/qualification/index.ts';
import type { Attestation } from '../../security/index.ts';
import { POLICY, PROJECT, World, type SyntheticPrincipal } from '../../security/testing.ts';
import type { ModelEntry } from '../../src/inference/index.ts';
import { ModelAdmission, ModelPins, pinSubject, type AdmissionOptions, type ModelPin } from '../../src/operations/index.ts';

export const TIER = 'm5-pro-64';
const DAY = 86_400_000;
const D = (label: string): Sha256Digest => digestOf(`synthetic ${label}`);
export const PACK = D('sealed pack');

export const localEntry = (over: Partial<ModelEntry> = {}): ModelEntry => ({
  id: 'rehearsal-small', locality: 'local', source: { repository: 'synthetic/rehearsal-small', revision: 'a'.repeat(40), baseRepository: 'synthetic/base', baseRevision: 'b'.repeat(40) },
  weightsDigest: D('weights'), quantization: 'q4', templateDigest: D('template'), runtime: { name: 'mlx-lm', version: '1.0.0' },
  license: { spdx: 'Apache-2.0', evidenceDigest: D('license'), commercialUse: 'permitted', decisionId: 'dec_rights01', expiresAt: null },
  capabilities: ['generate', 'reason'], contextTokens: 8192, maxOutputTokens: 1024, parallel: 1, memory: { peakBytes: 10, basis: 'measured' }, power: { milliwatts: 30_000, basis: 'rated_maximum' }, embeddingDimensions: null, rateCard: { id: 'cheap', version: 1 }, ...over,
});

/** A complete, consistent story: a pinned model, a passed run, an independent review and a decision of a person. Change one thing to break it. */
export class AdmissionWorld {
  readonly w: World;
  readonly entry: ModelEntry;
  readonly pins: ModelPins;
  readonly signatures = new Map<string, Attestation>();
  readonly evidence: ReadinessInput;
  /** What is on the disk of the host. By default, whatever was pinned. */
  disk: string | null | undefined = undefined;
  constructor(options: { db?: Database; entry?: ModelEntry; w?: World } = {}) {
    this.w = options.w ?? new World(options.db ? { db: options.db } : {});
    this.entry = options.entry ?? localEntry();
    this.pins = new ModelPins(this.w.db, { clock: this.w.clock, project: PROJECT, policyVersion: POLICY, deciders: this.w.engine.plannerAuthority(), measure: (pin) => (this.disk === undefined ? pin.manifestDigest : this.disk) });
    this.evidence = { schemaVersion: 'axal.readiness-input/1', asOf: this.w.now(), context: 'draft', gatesRevision: 1, models: [], packs: [], results: [], reviews: [], decisions: [], withdrawals: [] };
  }
  get pin(): ModelPin { return { modelId: this.entry.id, revision: this.entry.source!.revision, manifestDigest: this.entry.weightsDigest }; }
  pinDecision(pin = this.pin): Decision {
    const { id, digest } = pinSubject(pin, PROJECT);
    const { decision, attestation } = this.w.decide({ kind: 'Artifact', id, digest }, { decisionType: 'adoption', actions: ['model.pin'], expiresAt: this.w.now(60 * DAY) });
    const admitted = this.w.engine.admitDecision(decision, attestation);
    if (!admitted.ok) throw new Error(admitted.code);
    return decision;
  }
  usePin(pin = this.pin): Decision { const d = this.pinDecision(pin); this.pins.pin(pin, d); return d; }

  result(over: Partial<ResultRef> = {}): ResultRef {
    const n = this.evidence.results.length + 1;
    const r: ResultRef = {
      resultId: `run-${n}`, modelId: this.entry.id, modelDigest: digestOf(this.entry), runtime: { ...this.entry.runtime }, hardwareTier: TIER, specialty: 'codebase_reasoning', split: 'qualification', packDigest: PACK, gatesRevision: 1,
      cardDigest: D(`card ${n}`), reportDigest: D(`report ${n}`), trialsDigest: D(`trials ${n}`), origin: 'measured', cases: 20, accepted: 19, gatesPassed: true, contaminatedTrials: 0, costPerAcceptedMicros: 1,
      measuredAt: this.w.now(-2 * 3_600_000), expiresAt: this.w.now(30 * DAY), producedBy: 'agent:writer-1', controller: 'org:engineering', rights: { decisionId: 'dec_rights01', expiresAt: null }, ...over,
    };
    this.evidence.results.push(r);
    return r;
  }
  review(r: ResultRef, over: Partial<ResultReview> = {}, signer?: SyntheticPrincipal): ResultReview {
    const x: ResultReview = { reviewId: `rev_synthetic${this.evidence.reviews.length + 1}`, subject: resultDigest(r), by: 'agent:reviewer-1', controller: 'org:independent', verdict: 'accepted', at: this.w.now(), ...over };
    this.evidence.reviews.push(x);
    if (x.verdict === 'accepted') this.signatures.set(statementDigest(x), this.w.sign(signer ?? x.by, 'review', statementDigest(x)));
    return x;
  }
  decision(r: ResultRef, over: Partial<QualificationDecision> = {}, signer?: SyntheticPrincipal): QualificationDecision {
    const x: QualificationDecision = { decisionId: `dec_use${this.evidence.decisions.length + 1}`, subject: resultDigest(r), modelDigest: r.modelDigest, specialty: r.specialty, hardwareTier: r.hardwareTier, by: 'human:approver-1', controller: 'org:owner', at: this.w.now(), expiresAt: this.w.now(20 * DAY), ...over };
    this.evidence.decisions.push(x);
    this.signatures.set(statementDigest(x), this.w.sign(signer ?? x.by, 'decision', statementDigest(x)));
    return x;
  }
  /** Everything that an admission needs. */
  complete(over: { result?: Partial<ResultRef>; review?: Partial<ResultReview>; decision?: Partial<QualificationDecision> } = {}): this {
    const r = this.result(over.result);
    this.review(r, over.review);
    this.decision(r, over.decision);
    return this;
  }
  admission(over: Partial<AdmissionOptions> = {}): ModelAdmission {
    return new ModelAdmission(this.w.db, { clock: this.w.clock, engine: this.w.engine, pins: this.pins, entry: this.entry, hardwareTier: TIER, gatesRevision: 1, acceptedPacks: [PACK], enabled: true, ...over });
  }
  later(ms: number): string { this.w.clock.advance(ms); return toUtc(this.w.clock.nowMs()); }
}

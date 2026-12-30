import { AxalError, digestOf, nowUtc, type Clock, type Database, type Sha256Digest } from '#shared';
import {
  authorityRefusal, gateRefusal, parseReadiness, readiness, resultDigest, statementDigest,
  type QualificationDecision, type ReadinessInput, type ResultRef, type ResultReview, type SignedStatements, type SignedGates,
} from '../../bench/qualification/index.ts';
import { loadProfiles, profileDigest } from '../../eval/spec/index.ts';
import type { PolicyEngine } from '../../security/index.ts';
import { assertModelEntry, ModelRegistry, SPECIALTY_RULES, type ModelEntry, type Qualification, type Specialty, type TaskClass } from '../inference/index.ts';
import type { ModelPins } from './models.ts';
import { RefusalLedger, type Refusal } from './refusals.ts';

/** What the host knows by itself. The evidence file cannot say any of it. */
export type AdmissionOptions = {
  clock: Clock;
  engine: Pick<PolicyEngine, 'project' | 'signatureRefusal' | 'isRevoked' | 'directory'>;
  pins: Pick<ModelPins, 'current'>;
  /** The one model that this host wants to serve, with its runtime and settings. */
  entry: ModelEntry;
  /** A class from `bench/hardware/tiers.json`. It is also the `hardwareProfile` of the gateway. */
  hardwareTier: string;
  gatesRevision: number;
  /** Signed profile approvals supplied by the host; the result cannot approve its own gates. */
  signedGates?: readonly SignedGates[];
  /** Digests of the sealed sets that somebody independent accepted. */
  acceptedPacks: readonly Sha256Digest[];
  /** Without `true` nothing is admitted, whatever the evidence says. */
  enabled?: boolean;
};
export type ModelEvidence = { readiness: unknown; signatures: SignedStatements };
export type AdmissionRow = { resultId: string; specialty: Specialty; hardwareTier: string; admitted: boolean; reasons: string[] };
/** Why something may or may not run now. It grants nothing, and making it changes nothing. */
export type AdmissionReport = { asOf: string; modelId: string; modelDigest: Sha256Digest; enabled: boolean; /** Null: this exact model is pinned now. */ model: string | null; results: AdmissionRow[]; admitted: number; digest: Sha256Digest };

type Assessment = { at: string; model: string | null; rows: AdmissionRow[]; qualifications: Qualification[] };
const useOf = (r: { modelDigest: string; specialty: string; hardwareTier: string }): string => digestOf([r.modelDigest, r.specialty, r.hardwareTier]);

/** Everything in the evidence that speaks against a model. None of it has to prove itself. */
const refusalsIn = (v: ReadinessInput, now: string): Refusal[] => [
  ...v.withdrawals.map((w): Refusal => ({ kind: 'withdrawal', target: w.target, source: w.at, pack: '', at: w.at })),
  ...v.reviews.filter((r) => r.verdict === 'rejected').map((r): Refusal => ({ kind: 'rejection', target: r.subject, source: r.reviewId, pack: '', at: r.at })),
  // A failure cannot be dated into the future to stand in the way of later runs.
  ...v.results.filter((r) => !r.gatesPassed).map((r): Refusal => ({ kind: 'failure', target: useOf(r), source: resultDigest(r), pack: r.packDigest, at: r.measuredAt < now ? r.measuredAt : now })),
];

/**
 * The only way from evidence to a model that may be routed to (#139). A model is admitted for one kind of work on one class of machine
 * while all of this holds together: the operator pinned exactly these files, an independent person reviewed exactly this result, a
 * person allowed exactly this use, and nothing speaks against it. An id of a review proves nothing.
 *
 * Nothing positive is stored or cached. Every read of `registry` works it out again, so a stop, a revocation, a rollback or an expiry
 * counts at once, in every process. After a restart nothing is admitted until the evidence is given again.
 */
export class ModelAdmission {
  readonly #o: AdmissionOptions;
  readonly #entry: { entry: ModelEntry; digest: Sha256Digest };
  readonly #ledger: RefusalLedger;
  #evidence: { input: ReadinessInput; signatures: SignedStatements; results: ReadonlyMap<string, ResultRef> } | null = null;
  /** For the gateway. Nobody can register or qualify a model through it. */
  readonly registry: ModelRegistry;

  constructor(db: Database, options: AdmissionOptions) {
    const entry = structuredClone(assertModelEntry(options.entry));
    if (entry.locality !== 'local') throw new AxalError('MODEL_NOT_LOCAL', 'only a local model can be admitted');
    this.#o = { ...options, acceptedPacks: [...options.acceptedPacks], signedGates: structuredClone(options.signedGates ?? []) };
    this.#entry = { entry, digest: digestOf(entry) };
    this.#ledger = new RefusalLedger(db);
    this.registry = new AdmittedModels(this.#entry, () => this.#modelRefusal() === null, (specialty) => this.#assess(specialty).qualifications);
  }

  /** Takes a new copy of the evidence. What speaks against a model is kept for good, and invalid evidence leaves no model admitted. */
  update(evidence: ModelEvidence): AdmissionReport {
    this.#evidence = null;
    const input = structuredClone(parseReadiness(evidence.readiness));
    if (input.context === 'test') throw new AxalError('TEST_EVIDENCE', 'evidence of a test admits no model');
    this.#ledger.record(refusalsIn(input, nowUtc(this.#o.clock)));
    this.#evidence = { input, signatures: new Map(structuredClone([...evidence.signatures])), results: new Map(input.results.map((r) => [resultDigest(r), r])) };
    return this.report();
  }
  /** Withdraws a result, a review, a decision or a model digest for good. It only takes away, so it needs no permission. */
  withdraw(target: string): void { const at = nowUtc(this.#o.clock); this.#ledger.record([{ kind: 'withdrawal', target, source: at, pack: '', at }]); }

  report(): AdmissionReport {
    const a = this.#assess();
    const body = { asOf: a.at, modelId: this.#entry.entry.id, modelDigest: this.#entry.digest, enabled: this.#o.enabled === true, model: a.model, results: a.rows, admitted: a.qualifications.length };
    return { ...body, digest: digestOf(body) };
  }

  #modelRefusal(): string | null {
    if (this.#o.enabled !== true) return 'ADMISSION_DISABLED';
    const { entry } = this.#entry;
    let pin;
    try { pin = this.#o.pins.current(); } catch (e) { return e instanceof AxalError ? e.code : 'PIN_UNREADABLE'; }
    return pin.modelId === entry.id && pin.revision === entry.source?.revision && pin.manifestDigest === entry.weightsDigest ? null : 'PIN_OF_ANOTHER_MODEL';
  }

  /** With `only`, signatures about other work, models and machines are not checked, so a read stays short however much evidence there is. */
  #assess(only?: Specialty): Assessment {
    const { engine, clock, hardwareTier } = this.#o;
    const at = nowUtc(clock), model = this.#modelRefusal();
    if (!this.#evidence) return { at, model, rows: [], qualifications: [] };
    if (only && model !== null) return { at, model, rows: [], qualifications: [] };
    const { signatures, results } = this.#evidence;
    const said = this.#evidence.input;
    const spent = new Set(said.packs.filter((p) => p.state === 'spent').map((p) => p.digest));
    // The time, the model, the gates and the accepted sets are facts of this host. What the file claims about them does not count.
    const input: ReadinessInput = {
      ...said, asOf: at, gatesRevision: this.#o.gatesRevision, models: [{ modelId: this.#entry.entry.id, digest: this.#entry.digest }],
      packs: [...new Set([...this.#o.acceptedPacks, ...spent])].map((digest) => ({ digest, state: spent.has(digest) ? 'spent' as const : 'accepted' as const })),
    };
    const refusals = this.#ledger.all();
    const restored = refusals.filter((r) => r.kind === 'restore').map((r) => r.at).sort().at(-1);
    const gone = (target: string): boolean => refusals.some((r) => r.kind === 'withdrawal' && r.target === target && r.at <= at);
    const tooOld = (d: QualificationDecision): boolean => restored !== undefined && (signatures.get(statementDigest(d))?.signedAt ?? '') <= restored;
    const wanted = (r: ResultRef): boolean => only === undefined || (r.specialty === only && r.hardwareTier === hardwareTier && r.modelDigest === this.#entry.digest);
    const isSigned = (kind: 'review' | 'decision', x: ResultReview | QualificationDecision): boolean => { const r = results.get(x.subject); return r !== undefined && wanted(r) && authorityRefusal(kind, x, { ...input, results: [r] }, signatures, engine) === null; };
    const holds = (kind: 'review' | 'decision', x: ResultReview | QualificationDecision): boolean =>
      isSigned(kind, x) && !gone(kind === 'review' ? (x as ResultReview).reviewId : (x as QualificationDecision).decisionId) && (kind === 'review' || !tooOld(x as QualificationDecision));
    const profiles = loadProfiles();
    const gatesApproved = (r: ResultRef): boolean => {
      if (!r.gateProfile) return false;
      const profile = [...profiles.values()].find((p) => p.specialty === r.specialty &&
        p.mode.split === 'qualification' && profileDigest(p) === r.gateProfile!.digest);
      return profile !== undefined && (this.#o.signedGates ?? []).some((signed) =>
        gateRefusal(profile, signed, { builder: r.producedBy, startedAt: r.gateProfile!.startedAt }, { engine, clock }) === null);
    };
    const report = readiness(input, { isAuthentic: holds, gatesApproved });

    const qualifications: Qualification[] = [];
    const byId = new Map([...results].map(([subject, r]) => [r.resultId, { subject, r }]));
    const rows = report.results.filter((row) => wanted(byId.get(row.resultId)!.r)).map((row): AdmissionRow => {
      const { subject, r } = byId.get(row.resultId)!, { entry } = this.#entry;
      const reasons = new Set(row.state === 'qualified' ? [] : row.reasons);
      const when = (bad: boolean, reason: string): void => { if (bad) reasons.add(reason); };
      when(model !== null, 'MODEL_NOT_PINNED');
      when(r.hardwareTier !== hardwareTier, 'OTHER_HARDWARE');
      when(r.runtime.name !== entry.runtime.name || r.runtime.version !== entry.runtime.version, 'OTHER_RUNTIME');
      when(r.rights?.decisionId !== entry.license.decisionId, 'OTHER_RIGHTS');
      when(gone(r.resultId) || gone(r.modelDigest), 'WITHDRAWN');
      when(refusals.some((x) => x.kind === 'rejection' && x.target === subject), 'REVIEW_REJECTED');
      when(refusals.some((x) => x.kind === 'failure' && x.target === useOf(r) && (x.at >= r.measuredAt || x.pack === r.packDigest)), 'FAILED_ON_THIS_USE');
      const mine = input.decisions.filter((d) => d.subject === subject);
      when(mine.length > 0 && mine.every(tooOld), 'REAUTHORIZATION_REQUIRED');
      const until = mine.filter((d) => d.modelDigest === r.modelDigest && d.specialty === r.specialty && d.hardwareTier === r.hardwareTier && holds('decision', d)).map((d) => d.expiresAt).sort().at(-1);
      const review = input.reviews.find((x) => x.subject === subject && x.verdict === 'accepted' && x.at >= r.measuredAt && holds('review', x));
      if (reasons.size === 0 && until && review) qualifications.push(toQualification(r, review.reviewId, [until, r.expiresAt, r.rights?.expiresAt ?? until].sort()[0]!));
      return { resultId: r.resultId, specialty: r.specialty, hardwareTier: r.hardwareTier, admitted: reasons.size === 0 && until !== undefined && review !== undefined, reasons: [...reasons].sort() };
    });
    return { at, model, rows, qualifications };
  }
}

const toQualification = (r: ResultRef, reviewId: string, expiresAt: string): Qualification => ({
  id: r.resultId, modelId: r.modelId, modelDigest: r.modelDigest, taskClass: SPECIALTY_RULES[r.specialty].taskClass, hardwareProfile: r.hardwareTier, specialty: r.specialty, origin: 'measured', verdict: 'qualified',
  suiteDigest: r.packDigest, reportDigest: r.reportDigest, reviewId, sampleSize: r.cases, acceptedPpm: Math.floor((r.accepted * 1_000_000) / r.cases), latencyP95Ms: null, measuredAt: r.measuredAt, expiresAt,
});

/** The view of the gateway. It holds no state, and an error on the way counts as "not admitted". */
class AdmittedModels extends ModelRegistry {
  readonly #entry: { entry: ModelEntry; digest: Sha256Digest };
  readonly #isPinned: () => boolean;
  readonly #admitted: (specialty: Specialty) => Qualification[];
  constructor(entry: { entry: ModelEntry; digest: Sha256Digest }, isPinned: () => boolean, admitted: (specialty: Specialty) => Qualification[]) {
    super();
    this.#entry = entry;
    this.#isPinned = isPinned;
    this.#admitted = admitted;
  }
  override register(): never { throw new AxalError('ADMISSION_ONLY', 'only the operator names the model of this host'); }
  override qualify(): never { throw new AxalError('ADMISSION_ONLY', 'only signed evidence qualifies a model here'); }
  override get(modelId: string): { entry: ModelEntry; digest: Sha256Digest } | undefined { return this.models().find((m) => m.entry.id === modelId); }
  override models(): { entry: ModelEntry; digest: Sha256Digest }[] { try { return this.#isPinned() ? [structuredClone(this.#entry)] : []; } catch { return []; } }
  override latest(modelId: string, taskClass: TaskClass, hardwareProfile: string, specialty?: Specialty): Qualification | undefined {
    if (specialty === undefined) return undefined;
    const scratch = new ModelRegistry();
    scratch.register(this.#entry.entry);
    // The checks of the registry still apply, so evidence of a wrong form is refused here too.
    try { for (const q of this.#admitted(specialty)) scratch.qualify(q); } catch { return undefined; }
    return scratch.latest(modelId, taskClass, hardwareProfile, specialty);
  }
}

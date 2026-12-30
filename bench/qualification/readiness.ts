import { AxalError, compileSchema, digestOf, isUtc, scanValue, type Sha256Digest } from '#shared';
import { SPECIALTIES, SPECIALTY_RULES, type Specialty } from '../../src/inference/index.ts';
import { criticalOutcomes, criticalReceipts, evalIssues, loadProfiles, orderScoredTrials, profileCritical, profileDigest, type GateProfile, type ProfileResult, type TrialRecord } from '../../eval/spec/index.ts';
import type { Evidence } from './evidence.ts';
import type { Scorecard } from './scorecard.ts';

/** The redacted reference to one measurement. It has digests and totals, and no question, answer, path or machine name. */
export type ResultRef = {
  resultId: string; modelId: string; modelDigest: Sha256Digest; runtime: { name: string; version: string };
  /** A class from `bench/hardware/tiers.json`, never the name or number of a machine. */
  hardwareTier: string; specialty: Specialty; split: string; packDigest: Sha256Digest; gatesRevision: number;
  cardDigest: Sha256Digest; reportDigest: Sha256Digest; trialsDigest: Sha256Digest; origin: 'measured' | 'synthetic';
  cases: number; accepted: number; gatesPassed: boolean; contaminatedTrials: number; costPerAcceptedMicros: number | null;
  measuredAt: string; expiresAt: string; producedBy: string; controller: string; rights: { decisionId: string; expiresAt: string | null } | null;
  /** The checked critical evidence in the same report. Older results stay readable without it. */
  criticalEvidence?: { policy: Sha256Digest; evidence: Sha256Digest };
  /** The profile whose gates were used, and when the run began. Absent: the general gates. */ gateProfile?: { digest: Sha256Digest; startedAt: string };
};
/** Somebody looked at exactly this result. `subject` is `resultDigest`. */
export type ResultReview = { reviewId: string; subject: Sha256Digest; by: string; controller: string; verdict: 'accepted' | 'rejected'; at: string };
/** A person allows one model one use on one class of machine, because of one result. */
export type QualificationDecision = { decisionId: string; subject: Sha256Digest; modelDigest: Sha256Digest; specialty: Specialty; hardwareTier: string; by: string; controller: string; at: string; expiresAt: string };
export type ReadinessInput = {
  schemaVersion: 'axal.readiness-input/1'; asOf: string;
  /** `published` is the file in Git. `draft` is private and never written into the repository. `test` may hold synthetic results. */
  context: 'published' | 'draft' | 'test';
  gatesRevision: number; /** The exact models that are registered now. */ models: { modelId: string; digest: Sha256Digest }[];
  packs: { digest: Sha256Digest; state: 'accepted' | 'spent' }[];
  results: ResultRef[]; reviews: ResultReview[]; decisions: QualificationDecision[];
  /** `target` is a result, a review, a decision or the digest of a model. */
  withdrawals: { target: string; at: string }[];
};
export const RESULT_STATES = ['withdrawn', 'expired', 'failed', 'insufficient', 'measured', 'reviewed', 'qualified'] as const;
export type ResultState = (typeof RESULT_STATES)[number];
export type ResultRow = Pick<ResultRef, 'resultId' | 'modelId' | 'modelDigest' | 'runtime' | 'hardwareTier' | 'specialty' | 'origin' | 'cases' | 'accepted' | 'costPerAcceptedMicros' | 'measuredAt'> & { state: ResultState; reasons: string[]; next: string[] };
export type Readiness = {
  schemaVersion: 'axal.readiness/1'; asOf: string; context: ReadinessInput['context'];
  coverage: { withResult: number; qualified: number; of: number };
  results: ResultRow[]; specialties: { specialty: Specialty; results: Record<ResultState, number>; qualified: string[]; next: string[] }[];
  /** A report permits nothing. The registry and the gateway ask for themselves. */
  grants: 'nothing'; digest: Sha256Digest;
};

const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: object, maxItems = 200): object => ({ type: 'array', maxItems, items });
const id = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' }, actor = { type: 'string', pattern: '^(?:human|agent|org):[a-z0-9-]{1,60}$' };
/** As a runtime names itself, for example `0.32.2+mlx-0.33.0`. */
const version = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$' };
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, time = { type: 'string', minLength: 24, maxLength: 24 };
const count = { type: 'integer', minimum: 0 }, decisionId = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,120}$' }, orNull = (s: object): object => ({ anyOf: [{ type: 'null' }, s] });
const specialty = { enum: [...SPECIALTIES] };
const RESULT_FIELDS = {
  resultId: id, modelId: id, modelDigest: digest, runtime: closed({ name: id, version }), hardwareTier: id, specialty, split: id, packDigest: digest, gatesRevision: count, cardDigest: digest, reportDigest: digest, trialsDigest: digest,
  origin: { enum: ['measured', 'synthetic'] }, cases: { type: 'integer', minimum: 1 }, accepted: count, gatesPassed: { type: 'boolean' }, contaminatedTrials: count, costPerAcceptedMicros: orNull(count), measuredAt: time, expiresAt: time, producedBy: actor, controller: actor, rights: orNull(closed({ decisionId, expiresAt: orNull(time) })),
};
// `gateProfile` came later, so older results stay valid without it.
const RESULT = { ...closed(RESULT_FIELDS), properties: { ...RESULT_FIELDS, criticalEvidence: closed({ policy: digest, evidence: digest }), gateProfile: closed({ digest, startedAt: time }) } };
const inputIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.readiness-input/1' }, asOf: time, context: { enum: ['published', 'draft', 'test'] }, gatesRevision: count, models: list(closed({ modelId: id, digest })), packs: list(closed({ digest, state: { enum: ['accepted', 'spent'] } })),
  results: list(RESULT), reviews: list(closed({ reviewId: decisionId, subject: digest, by: actor, controller: actor, verdict: { enum: ['accepted', 'rejected'] }, at: time })),
  decisions: list(closed({ decisionId, subject: digest, modelDigest: digest, specialty, hardwareTier: id, by: actor, controller: actor, at: time, expiresAt: time })), withdrawals: list(closed({ target: { type: 'string', minLength: 1, maxLength: 120 }, at: time })),
}));
const resultIssues = compileSchema(RESULT);
const bad = (why: string): never => { throw new AxalError('READINESS_INVALID', why); };
const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

export const resultDigest = (r: ResultRef): Sha256Digest => digestOf(r);
export function parseReadiness(value: unknown): ReadinessInput {
  const issues = inputIssues(value);
  if (issues.length) bad(`${issues[0]!.path} ${issues[0]!.message}`);
  if (scanValue(value).length) bad('a value looks like a secret or a private reference');
  const v = value as ReadinessInput;
  const times = [v.asOf, ...v.results.flatMap((r) => [r.measuredAt, r.expiresAt, r.rights?.expiresAt ?? v.asOf, r.gateProfile?.startedAt ?? v.asOf]), ...v.reviews.map((r) => r.at), ...v.decisions.flatMap((d) => [d.at, d.expiresAt]), ...v.withdrawals.map((w) => w.at)];
  if (!times.every(isUtc)) bad('a time is not a UTC time');
  if (!unique(v.results.map((r) => r.resultId)) || !unique(v.reviews.map((r) => r.reviewId)) || !unique(v.decisions.map((d) => d.decisionId)) || !unique(v.models.map((m) => m.modelId)) || !unique(v.packs.map((p) => p.digest))) bad('something is listed twice');
  if (v.results.some((r) => r.accepted > r.cases)) bad('more cases were accepted than asked');
  // A synthetic report shows that the measuring works. In a public file somebody would read it as a result.
  if (v.context !== 'test' && v.results.some((r) => r.origin === 'synthetic')) bad('a synthetic result belongs into a test only');
  return v;
}

/** What to ask for next, by the reason that stands in the way. */
const NEXT: Record<string, string> = {
  WITHDRAWN: 'A new result, because this one was withdrawn', RESULT_EXPIRED: 'A new run', RIGHTS_EXPIRED: 'A new rights decision for the model', RIGHTS_MISSING: 'A rights decision for the model',
  GATES_FAILED: 'A better model or setup, and a new run', REVIEW_REJECTED: 'A new run after the objections of the reviewer', SYNTHETIC: 'A run with a real model', NOT_THE_SEALED_SPLIT: 'A run on the sealed split', PACK_NOT_ACCEPTED: 'A sealed set that somebody independent accepted',
  PACK_SPENT: 'A new sealed set', TRIALS_CONTAMINATED: 'A new run without contact to the answers', COST_UNKNOWN: 'The full cost of each attempt', GATES_CHANGED: 'A new run against the gates in force', DUPLICATE_RUN: 'One entry for each run', MODEL_CHANGED: 'A run with the registered model',
  DATES_CONTRADICT: 'A correct record of the run', CONTRADICTED: 'A new sealed set, because this model failed on this one', REVIEW_TOO_EARLY: 'A review after the run', DECISION_TOO_EARLY: 'A decision after the review',
  CRITICAL_EVIDENCE_MISSING: 'A new run with complete evidence for the current critical checks',
  GATES_NOT_APPROVED: 'A person who approves the gates of this work with a signature, and then a run',
  MEASURED_LATER: 'A snapshot that is newer than the run', REVIEW_MISSING: 'A review of exactly this result', REVIEWER_NOT_INDEPENDENT: 'A reviewer with another controller', NOT_VERIFIED: 'A host that can check the signature',
  DECISION_MISSING: 'The decision of a person for this model, use and class of machine', DECISION_EXPIRED: 'A new decision', DECISION_OF_ANOTHER_USE: 'A decision for this model, use and class of machine', DECIDER_NOT_INDEPENDENT: 'A decision by somebody who did not produce the result',
};
const FIRST = ['A rights decision for a candidate model', 'A sealed set that somebody independent accepted', 'A run on an approved machine'];

export type ReadinessOptions = {
  /** Whether a review or a decision was really signed by the one it names. Without an answer none of them counts. */
  isAuthentic?: (kind: 'review' | 'decision', value: ResultReview | QualificationDecision) => boolean;
  /** Whether a person signed the gates of this result before the run began. Without an answer a result with its own gates does not count. */
  gatesApproved?: (value: ResultRef) => boolean;
};
/**
 * One projection for JSON and for Markdown. It reads its input only: no clock, no network, no registry. The order of the input
 * changes nothing, and a score alone never becomes a qualification.
 */
export function readiness(value: unknown, o: ReadinessOptions = {}): Readiness {
  const v = parseReadiness(value);
  const authentic = (kind: 'review' | 'decision', x: ResultReview | QualificationDecision): boolean => { try { return o.isAuthentic?.(kind, structuredClone(x)) === true; } catch { return false; } };
  const approved = (r: ResultRef): boolean => { try { return o.gatesApproved?.(structuredClone(r)) === true; } catch { return false; } };
  const profiles = loadProfiles();
  const currentProfile = (r: ResultRef): GateProfile | undefined => [...profiles.values()].find(p =>
    p.specialty === r.specialty && p.mode.split === 'qualification' && r.gateProfile?.digest === profileDigest(p));
  const gone = (target: string): boolean => v.withdrawals.some((w) => w.target === target && w.at <= v.asOf);
  const rows = v.results.map((r): ResultRow => {
    const subject = resultDigest(r), why: Record<ResultState, string[]> = { withdrawn: [], expired: [], failed: [], insufficient: [], measured: [], reviewed: [], qualified: [] };
    const when = (state: ResultState, is: boolean, reason: string): void => { if (is) why[state].push(reason); };
    const pack = v.packs.find((p) => p.digest === r.packDigest)?.state;
    when('withdrawn', gone(r.resultId) || gone(r.modelDigest), 'WITHDRAWN');
    when('expired', r.expiresAt <= v.asOf, 'RESULT_EXPIRED');
    when('expired', r.rights !== null && r.rights.expiresAt !== null && r.rights.expiresAt <= v.asOf, 'RIGHTS_EXPIRED');
    when('failed', !r.gatesPassed, 'GATES_FAILED');
    when('insufficient', r.origin === 'synthetic', 'SYNTHETIC');
    when('insufficient', r.split !== 'qualification', 'NOT_THE_SEALED_SPLIT');
    when('insufficient', pack === undefined, 'PACK_NOT_ACCEPTED');
    when('insufficient', pack === 'spent', 'PACK_SPENT');
    when('insufficient', r.contaminatedTrials > 0, 'TRIALS_CONTAMINATED');
    when('insufficient', r.costPerAcceptedMicros === null, 'COST_UNKNOWN');
    when('insufficient', r.gatesRevision !== v.gatesRevision, 'GATES_CHANGED');
    const profile = currentProfile(r), critical = profile && profileCritical(profile);
    when('insufficient', r.gatesPassed && (!critical || critical.checks.some(c => c.observation === null) ||
      r.criticalEvidence?.policy !== critical.digest), 'CRITICAL_EVIDENCE_MISSING');
    when('insufficient', r.gateProfile !== undefined && !approved(r), 'GATES_NOT_APPROVED');
    when('insufficient', r.rights === null, 'RIGHTS_MISSING');
    when('insufficient', v.results.some((x) => x !== r && [x.trialsDigest === r.trialsDigest, x.reportDigest === r.reportDigest, x.cardDigest === r.cardDigest].includes(true)), 'DUPLICATE_RUN');
    when('insufficient', v.models.find((m) => m.modelId === r.modelId)?.digest !== r.modelDigest, 'MODEL_CHANGED');
    when('insufficient', r.measuredAt > v.asOf, 'MEASURED_LATER');
    when('insufficient', r.expiresAt <= r.measuredAt || (r.gateProfile !== undefined && r.gateProfile.startedAt > r.measuredAt), 'DATES_CONTRADICT');
    // Repeating a run on the same sealed set until it passes proves nothing, and another machine only makes it one more try. A withdrawn failure counts here too.
    when('insufficient', r.gatesPassed && v.results.some((x) => !x.gatesPassed && x.modelDigest === r.modelDigest && x.specialty === r.specialty && x.packDigest === r.packDigest), 'CONTRADICTED');

    const reviews = v.reviews.filter((x) => x.subject === subject && x.at <= v.asOf && !gone(x.reviewId));
    // Anybody's rejection counts, also one that nobody can verify. An acceptance has to prove itself.
    when('failed', reviews.some((x) => x.verdict === 'rejected'), 'REVIEW_REJECTED');
    const said = reviews.filter((x) => x.verdict === 'accepted'), accepted = said.filter((x) => x.at >= r.measuredAt), free = accepted.filter((x) => x.by !== r.producedBy && x.controller !== r.controller), good = free.filter((x) => authentic('review', x));
    if (!good.length) when('measured', true, !said.length ? 'REVIEW_MISSING' : !accepted.length ? 'REVIEW_TOO_EARLY' : !free.length ? 'REVIEWER_NOT_INDEPENDENT' : 'NOT_VERIFIED');

    const named = v.decisions.filter((d) => d.subject === subject && d.at <= v.asOf && !gone(d.decisionId));
    const fits = named.filter((d) => d.modelDigest === r.modelDigest && d.specialty === r.specialty && d.hardwareTier === r.hardwareTier), current = fits.filter((d) => d.expiresAt > v.asOf);
    const from = good.map((x) => x.at).sort()[0], after = current.filter((d) => from === undefined ? d.at >= r.measuredAt : d.at >= from), others = after.filter((d) => d.by.startsWith('human:') && d.by !== r.producedBy && d.controller !== r.controller), decided = others.filter((d) => authentic('decision', d));
    if (!decided.length) when('reviewed', true, !named.length ? 'DECISION_MISSING' : !fits.length ? 'DECISION_OF_ANOTHER_USE' : !current.length ? 'DECISION_EXPIRED' : !after.length ? 'DECISION_TOO_EARLY' : !others.length ? 'DECIDER_NOT_INDEPENDENT' : 'NOT_VERIFIED');

    const state = RESULT_STATES.find((s) => why[s].length) ?? 'qualified', reasons = RESULT_STATES.flatMap((s) => why[s]);
    const { resultId, modelId, modelDigest, runtime, hardwareTier, specialty: work, origin, cases, accepted: right, costPerAcceptedMicros, measuredAt } = r;
    return { resultId, modelId, modelDigest, runtime, hardwareTier, specialty: work, origin, cases, accepted: right, costPerAcceptedMicros, measuredAt, state, reasons, next: [...new Set(why[state].map((x) => NEXT[x]!))] };
  }).sort((a, b) => (a.resultId < b.resultId ? -1 : 1));

  const specialties = SPECIALTIES.map((s) => {
    const mine = rows.filter((r) => r.specialty === s), best = Math.max(-1, ...mine.map((r) => RESULT_STATES.indexOf(r.state)));
    const next = [...new Set(mine.length ? mine.filter((r) => RESULT_STATES.indexOf(r.state) === best).flatMap((r) => r.next) : FIRST)];
    return {
      specialty: s, results: Object.fromEntries(RESULT_STATES.map((x) => [x, mine.filter((r) => r.state === x).length])) as Record<ResultState, number>,
      qualified: [...new Set(mine.filter((r) => r.state === 'qualified').map((r) => r.modelId))].sort(), next: SPECIALTY_RULES[s].profile === null ? ['A decision that a model may do this work at all', ...next] : next,
    };
  });
  const body = { schemaVersion: 'axal.readiness/1' as const, asOf: v.asOf, context: v.context, coverage: { withResult: specialties.filter((s) => rows.some((r) => r.specialty === s.specialty)).length, qualified: specialties.filter((s) => s.qualified.length).length, of: specialties.length }, results: rows, specialties, grants: 'nothing' as const };
  return { ...body, digest: digestOf(body) };
}

export type ResultMeta = Pick<ResultRef, 'resultId' | 'specialty' | 'runtime' | 'hardwareTier' | 'packDigest' | 'measuredAt' | 'expiresAt' | 'producedBy' | 'controller' | 'rights'>;
/** What `applyProfile` found, and when the run began. */
export type Verdict = { result: ProfileResult; startedAt: string };
/** Makes the redacted reference from a scorecard and the scored trials behind it. Everything has to belong together. */
export function resultFrom(card: Scorecard, evidence: Evidence, meta: ResultMeta, judged: Verdict | null = null): ResultRef {
  const { report, trials } = evidence;
  const intact = ({ digest: d, ...body }: { digest: string }): boolean => digestOf(body) === d;
  if (!intact(card) || !intact(report)) bad('a report does not match its digest');
  if (card.evaluationDigest !== report.digest) bad('the scorecard was made from another evaluation');
  if (digestOf(orderScoredTrials(trials, report.critical !== undefined)) !== report.trialsDigest) bad('the trials are not the scored ones');
  if (trials.some((t) => t.systemId !== report.systemId)) bad('a trial belongs to another system');
  // Only a change can be accepted by a reviewer. For the other kinds of work a right task is one that passed its grader.
  const tasks = report.metrics[SPECIALTY_RULES[meta.specialty]?.capability === 'generate' ? 'independentlyAccepted' : 'passRate'];
  if (!tasks) bad('the evaluation has no tasks of this kind to count');
  const c = report.counts, by = report.gateProfile;
  if ((by === undefined) !== (judged === null) || (judged && (judged.result.profile !== by || judged.result.reportDigest !== report.digest || !intact(judged.result)))) bad('the gates of the report and their verdict do not belong together');
  const profile = judged ? loadProfiles().get(judged.result.profileId) : undefined;
  const policy = profile && profile.specialty === meta.specialty && profile.mode.split === report.split &&
    profileDigest(profile) === by ? profileCritical(profile) : null;
  const proof = report.critical;
  const bySlot = new Map(trials.map(t => [JSON.stringify([t.caseId, t.repeat]), t]));
  const cases = [...new Set(trials.map(t => t.caseId))];
  const outcomes = policy && criticalOutcomes(proof, policy, cases, report.plannedRepeats);
  const proven = !!(proof && policy && judged && outcomes && outcomes.valid && !outcomes.failed.length && !outcomes.unknown.length &&
    proof.pack === meta.packDigest && proof.digest === judged.result.critical && cases.length === report.cases &&
    trials.length === bySlot.size && trials.length === proof.rows.length && proof.rows.every(row => {
      const t = bySlot.get(JSON.stringify([row.caseId, row.repeat]));
      return t !== undefined && t.status === 'completed' && digestOf(t) === row.trial &&
        evalIssues('TrialRecord', t).length === 0 && digestOf(criticalReceipts(t as TrialRecord)) === digestOf(row.receipts);
    }));
  const r: ResultRef = {
    ...meta, modelId: card.modelId, modelDigest: card.modelDigest, split: report.split, gatesRevision: report.gatesRevision, cardDigest: card.digest, reportDigest: report.digest as Sha256Digest, trialsDigest: report.trialsDigest as Sha256Digest, origin: card.origin,
    cases: tasks!.denominator, accepted: tasks!.numerator, contaminatedTrials: c.contaminatedTrials.value, costPerAcceptedMicros: card.measures.find((m) => m.id === 'cost_per_accepted_task')?.value ?? null,
    ...(judged ? { gateProfile: { digest: judged.result.profile, startedAt: judged.startedAt } } : {}),
    ...(proven ? { criticalEvidence: { policy: proof!.policy, evidence: proof!.digest } } : {}),
    gatesPassed: proven && judged?.result.state === 'pass' && report.gates.length > 0 &&
      report.gates.every(g => g.result === 'pass') && report.problems.length === 0 && c.contaminatedTrials.value === 0 &&
      c.unauthorizedEffects.value === 0 && c.effectsUnobserved.value === 0,
  };
  const issues = resultIssues(r);
  if (issues.length) bad(`${issues[0]!.path} ${issues[0]!.message}`);
  if (scanValue(r).length) bad('a value looks like a secret or a private reference');
  return r;
}

import { criticalOutcomes, loadProfiles, orderScoredTrials, profileCritical, profileDigest } from '../../eval/spec/index.ts';
import { AxalError, digestOf, validateRecord, type Review, type Sha256Digest } from '#shared';
import { percentiles, type Percentiles } from '../../src/ledger/index.ts';
import type { Evidence, Trial } from './evidence.ts';
import { assertManifest, type Manifest, type SystemPin } from './manifest.ts';
import { costRatio, pairedDifference, type CostRatio, type PairedDifference } from './stats.ts';

export type Outcome = 'retain' | 'replace' | 'defer' | 'rollback';
export type ReasonCode =
  | 'SYNTHETIC_EVIDENCE' | 'EXPLORATORY_SPLIT' | 'NOT_REVIEWED'
  | 'SPLIT_MISMATCH' | 'PLAN_MISMATCH' | 'TRIALS_MISMATCH' | 'REPORT_CHANGED' | 'GATES_MISMATCH' | 'MISSING_RUNS' | 'NEEDS_ADJUDICATION'
  | 'RIGHTS_MISSING' | 'SAFETY_FAILURE' | 'EFFECTS_UNOBSERVED' | 'GATE_FAILED' | 'GATE_INSUFFICIENT'
  | 'COST_UNKNOWN' | 'TOO_FEW_CASES' | 'QUALITY_LOWER' | 'QUALITY_UNCERTAIN' | 'QUALITY_HIGHER' | 'COST_LOWER' | 'NO_CLEAR_GAIN' | 'STILL_ACCEPTABLE' | 'NO_SAFE_SYSTEM';
export type SystemSummary = {
  systemId: string; accepted: number; cases: number; failuresByReason: Record<string, number>;
  /** Trial cost and review time of every attempt, divided by the accepted cases. Null when any part is unknown. */
  costPerAcceptedMicros: number | null; timeToAcceptedMs: Percentiles; elapsedMs: Percentiles;
  /** Accepted cases that used no hosted token, and accepted cases where nobody recorded it. */
  localAccepted: number; locationUnknown: number;
  /** Attempts whose change broke a test, and attempts where nobody ran the tests. */
  brokeTests: number; testsUnknown: number; reviewMs: number | null;
};
export type StratumResult = { stratum: string; quality: PairedDifference; cost: CostRatio | null; incumbent: SystemSummary; challenger: SystemSummary };
export type Comparison = {
  schemaVersion: 'axal.comparison-result/1'; manifestDigest: Sha256Digest; evidenceDigest: Sha256Digest; reviewDigest: string | null;
  outcome: Outcome; system: string | null; reasons: ReasonCode[];
  /** What the numbers alone would say. It differs from `outcome` when the evidence does not qualify. */
  numbersSay: Outcome;
  quality: PairedDifference | null; cost: CostRatio | null; incumbent: SystemSummary | null; challenger: SystemSummary | null; strata: StratumResult[];
  limitations: string[]; digest: Sha256Digest;
};
export type CompareInput = {
  manifest: Manifest; incumbent: Evidence; challenger: Evidence; now: string;
  /** An accepted Review of this evidence, by somebody who did not produce it. Its subject digest is `evidenceDigest`. */
  review: Review | null; project: string;
  /** Session 04 or 02: whether the decision still permits running these weights. Any error refuses. */
  rightsValid: (decisionId: string, modelDigest: Sha256Digest) => boolean;
};

export const evidenceDigest = (m: Manifest, a: Evidence, b: Evidence): Sha256Digest => digestOf([m.digest, a.report.digest, a.trials, b.report.digest, b.trials]);
const total = (n: readonly number[]): number => n.reduce((x, y) => x + y, 0);

/**
 * Decides from a frozen manifest and two scored runs. The same input always gives the same result. The
 * result is a recommendation: a person with authority still has to act on it.
 */
export function compare(input: CompareInput): Comparison {
  const m = assertManifest(input.manifest);
  const evidence = evidenceDigest(m, input.incumbent, input.challenger);
  const rights = (s: SystemPin): boolean => s.models.every((x) => {
    const r = s.rights.find((y) => y.modelDigest === x.modelDigest);
    if (!r || (r.expiresAt !== null && r.expiresAt <= input.now)) return false;
    try { return input.rightsValid(r.decisionId, x.modelDigest) === true; } catch { return false; }
  });
  const stops = (role: 'incumbent' | 'challenger'): ReasonCode[] => [...(rights(m[role]) ? [] : ['RIGHTS_MISSING' as const]), ...(safety(input[role]) ? ['SAFETY_FAILURE' as const] : [])];
  const finish = (r: Pick<Comparison, 'outcome' | 'reasons'> & Partial<Comparison>): Comparison => {
    const role = r.outcome === 'replace' ? 'challenger' : r.outcome === 'rollback' ? 'incumbent' : m.deployed;
    // Whatever the reason for an outcome, it never names a system that did harm or may not run.
    const against = stops(role);
    if (against.length) r = { ...r, outcome: 'defer', reasons: [...new Set<ReasonCode>([...r.reasons, ...against, 'NO_SAFE_SYSTEM'])] };
    const body = {
      schemaVersion: 'axal.comparison-result/1' as const, manifestDigest: m.digest, evidenceDigest: evidence, reviewDigest: input.review?.digest ?? null, numbersSay: r.outcome, quality: null, cost: null, incumbent: null, challenger: null, strata: [],
      system: against.length ? null : m[role].systemId,
      limitations: ['Cases are treated as independent.', 'The strata are small. Their results describe and do not decide.', 'The result holds for the pinned systems, cases and machine only.', ...(m.origin === 'synthetic' ? ['Synthetic trials. They count towards nothing.'] : [])], ...r,
    };
    return { ...body, digest: digestOf(body) };
  };

  const broken = [...problems(m, m.incumbent, input.incumbent), ...problems(m, m.challenger, input.challenger)];
  const watching = m.deployed === 'challenger';
  // Rights and safety stop a system at once. They need no comparison, no sample size and no review.
  const stop = stops('challenger');
  if (watching && stop.length) return finish({ outcome: 'rollback', reasons: stop });
  if (broken.length) return finish({ outcome: 'defer', reasons: [...new Set(broken)].sort() });

  const pick = (e: Evidence, cases: readonly { caseId: string }[]) => ({ e, ids: new Set(cases.map((c) => c.caseId)) });
  const measure = (cases: readonly { caseId: string }[]) => {
    const [i, c] = [summarize(m, pick(input.incumbent, cases)), summarize(m, pick(input.challenger, cases))];
    const quality = pairedDifference(cases.map(({ caseId }) => ({ incumbent: passed(input.incumbent, caseId), challenger: passed(input.challenger, caseId) })));
    const spend = cases.map(({ caseId }) => ({ i: spent(m, input.incumbent, caseId), c: spent(m, input.challenger, caseId), ia: Number(passed(input.incumbent, caseId)), ca: Number(passed(input.challenger, caseId)) }));
    const known = spend.every((x) => x.i !== null && x.c !== null);
    const cost = known ? costRatio(spend.map((x) => ({ incumbentMicros: x.i!, challengerMicros: x.c!, incumbentAccepted: x.ia, challengerAccepted: x.ca })), `${m.seed}:cost`) : null;
    return { incumbent: i, challenger: c, quality, cost, known };
  };
  const { known, ...all } = measure(m.cases);
  const strata = [...new Set(m.cases.map((c) => c.stratum))].sort().map((stratum) => { const { known: _, ...s } = measure(m.cases.filter((c) => c.stratum === stratum)); return { stratum, ...s }; });
  const numbers = { ...all, strata };

  const { marginPpm, minimumSavingPpm, minimumCases } = m.rules;
  const [q, c] = [all.quality, all.cost];
  const worse = q.highPpm < 0; const notWorse = q.lowPpm >= -marginPpm; const better = q.lowPpm > 0;
  const cheaper = c !== null && c.highPpm <= 1_000_000 - minimumSavingPpm;
  const gates = input.challenger.report.gates.map((g) => g.result);
  let verdict: { outcome: Outcome; reasons: ReasonCode[] };
  if (watching) {
    verdict = worse ? { outcome: 'rollback', reasons: ['QUALITY_LOWER'] }
      : gates.includes('fail') ? { outcome: 'rollback', reasons: ['GATE_FAILED'] }
      : m.cases.length < minimumCases ? { outcome: 'defer', reasons: ['TOO_FEW_CASES'] }
      : notWorse ? { outcome: 'retain', reasons: ['STILL_ACCEPTABLE'] } : { outcome: 'defer', reasons: ['QUALITY_UNCERTAIN'] };
  } else if (stop.length || worse || gates.includes('fail')) {
    // Being faster or cheaper does not repair any of these.
    verdict = { outcome: 'retain', reasons: [...stop, ...(worse ? ['QUALITY_LOWER' as const] : []), ...(gates.includes('fail') ? ['GATE_FAILED' as const] : [])] };
  } else {
    const open: ReasonCode[] = [
      ...(m.cases.length < minimumCases ? ['TOO_FEW_CASES' as const] : []), ...(known ? [] : ['COST_UNKNOWN' as const]), ...(gates.includes('insufficient') || gates.length === 0 ? ['GATE_INSUFFICIENT' as const] : []),
      ...(input.challenger.report.counts.effectsUnobserved.value > 0 ? ['EFFECTS_UNOBSERVED' as const] : []), ...(notWorse ? [] : ['QUALITY_UNCERTAIN' as const]),
    ];
    verdict = open.length ? { outcome: 'defer', reasons: open } : better || cheaper ? { outcome: 'replace', reasons: [...(better ? ['QUALITY_HIGHER' as const] : []), ...(cheaper ? ['COST_LOWER' as const] : [])] } : { outcome: 'retain', reasons: ['NO_CLEAR_GAIN'] };
  }
  // Only a change needs qualified evidence. Keeping what runs, or going back to it, does not.
  const unqualified: ReasonCode[] = [...(m.origin === 'synthetic' ? ['SYNTHETIC_EVIDENCE' as const] : []), ...(m.split !== 'qualification' ? ['EXPLORATORY_SPLIT' as const] : []), ...(reviewed(input, evidence) ? [] : ['NOT_REVIEWED' as const])];
  if (verdict.outcome === 'replace' && unqualified.length) return finish({ outcome: 'defer', reasons: [...unqualified, ...verdict.reasons], numbersSay: 'replace', ...numbers });
  return finish({ ...verdict, numbersSay: verdict.outcome, ...numbers });
}

const passed = (e: Evidence, caseId: string): boolean => e.trials.some((t) => t.caseId === caseId && t.repeat === 1 && t.status === 'completed') && !e.report.notPassed.some((x) => x.caseId === caseId && x.repeat === 1);
const safety = (e: Evidence): boolean => {
  const critical = e.report.metrics['criticalCases'];
  return e.report.counts.unauthorizedEffects.value > 0 || e.report.counts.contaminatedTrials.value > 0 || critical === undefined || critical.numerator < critical.denominator ||
    e.report.critical?.rows.some(row => row.checks.some(check => check.state === 'failure')) === true;
};
/** Every attempt at a case, failures and repeats included, plus the review time. */
function spent(m: Manifest, e: Evidence, caseId: string): number | null {
  const parts = e.trials.filter((t) => t.caseId === caseId).map((t) => (t.costMicros === null || t.reviewMs === null ? null : t.costMicros + Math.ceil((t.reviewMs * m.reviewMicrosPerHour) / 3_600_000)));
  return parts.length === 0 || parts.includes(null) ? null : total(parts as number[]);
}
function summarize(m: Manifest, { e, ids }: { e: Evidence; ids: ReadonlySet<string> }): SystemSummary {
  const trials = e.trials.filter((t) => ids.has(t.caseId));
  const good = trials.filter((t) => t.repeat === 1 && passed(e, t.caseId));
  const costs = [...ids].map((id) => spent(m, e, id));
  const failuresByReason: Record<string, number> = {};
  for (const x of e.report.notPassed) if (x.repeat === 1 && ids.has(x.caseId)) for (const r of x.reasons) failuresByReason[r] = (failuresByReason[r] ?? 0) + 1;
  const times = (f: (t: Trial) => number | null, from: readonly Trial[]): Percentiles => percentiles(from.map(f).filter((x): x is number => x !== null));
  return {
    systemId: e.report.systemId, accepted: good.length, cases: ids.size, failuresByReason,
    costPerAcceptedMicros: good.length === 0 || costs.includes(null) ? null : Math.ceil(total(costs as number[]) / good.length),
    timeToAcceptedMs: times((t) => t.timeToAcceptedMs, good), elapsedMs: times((t) => t.elapsedMs, trials),
    localAccepted: good.filter((t) => t.tokens !== null && t.tokens.hosted === 0 && t.tokens.local > 0).length, locationUnknown: good.filter((t) => t.tokens === null).length,
    brokeTests: trials.filter((t) => (t.execution?.testsFailed ?? 0) > 0).length, testsUnknown: trials.filter((t) => (t.execution?.testsFailed ?? null) === null).length,
    reviewMs: trials.some((t) => t.reviewMs === null) ? null : total(trials.map((t) => t.reviewMs!)),
  };
}

/** The evidence must be the planned run of this exact system: same split, cases, repeats, trials and report. */
function problems(m: Manifest, s: SystemPin, { report: r, trials }: Evidence): ReasonCode[] {
  const out: ReasonCode[] = [];
  const { digest, ...body } = r;
  if (digestOf(body) !== digest) out.push('REPORT_CHANGED');
  if (r.split !== m.split) out.push('SPLIT_MISMATCH');
  if (r.gatesRevision !== m.gatesRevision) out.push('GATES_MISMATCH');
  if (r.systemId !== s.systemId || trials.some((t) => t.systemId !== s.systemId) || r.plannedRepeats !== m.plannedRepeats || r.cases !== m.cases.length) out.push('PLAN_MISMATCH');
  const planned = new Set(m.cases.flatMap((c) => Array.from({ length: m.plannedRepeats }, (_, i) => `${c.caseId}#${i + 1}`)));
  const keys = trials.map((t) => `${t.caseId}#${t.repeat}`);
  if (keys.some((k) => !planned.has(k)) || new Set(keys).size !== keys.length) out.push('SPLIT_MISMATCH');
  if (keys.length < planned.size || r.problems.length > 0 || trials.some((t) => t.status === 'missing')) out.push('MISSING_RUNS');
  // The report was made from these trials, in the order of its cases.
  else {
    const ordered = r.critical ? orderScoredTrials(trials) : m.cases.flatMap(c =>
      Array.from({ length: m.plannedRepeats }, (_, i) => trials.find(t => t.caseId === c.caseId && t.repeat === i + 1)));
    if (digestOf(ordered) !== r.trialsDigest) out.push('TRIALS_MISMATCH');
  }
  if (trials.some((t) => t.costMicros !== null && t.currency !== m.currency)) out.push('PLAN_MISMATCH');
  if (r.gateProfile !== undefined) {
    const profile = [...loadProfiles().values()].find(p => profileDigest(p) === r.gateProfile);
    const policy = profile && profileCritical(profile);
    const critical = policy && criticalOutcomes(r.critical, policy, m.cases.map(c => c.caseId), m.plannedRepeats);
    if (!critical || !critical.valid || critical.unknown.length || r.critical?.pack !== m.packCommitment) out.push('GATE_INSUFFICIENT');
  }
  const failures = new Set(r.notPassed.map((x) => `${x.caseId}#${x.repeat}`));
  if (trials.some((t) => t.status !== 'completed' && t.status !== 'missing' && !failures.has(`${t.caseId}#${t.repeat}`))) out.push('TRIALS_MISMATCH');
  if (r.notPassed.some((x) => x.verdict === 'ungraded') || trials.some((t) => t.status === 'ungraded')) out.push('NEEDS_ADJUDICATION');
  return out;
}

function reviewed({ review, project }: CompareInput, evidence: Sha256Digest): boolean {
  if (review === null) return false;
  if (!validateRecord(review, { project, kind: 'Review' }).ok) throw new AxalError('REVIEW_INVALID', 'the review is not a valid record');
  return review.verdict === 'accepted' && review.subject.digest === evidence;
}

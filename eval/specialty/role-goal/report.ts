import { AxalError, digestOf } from '#shared';
import { percentile, wilson, type Ratio } from '../../spec/index.ts';
import { CORRECTIONS, CRITICAL, ROLES, ROLE_GOAL_VERSION, assertDevelopmentPack, assertRoleGoalPlan, assertTrial,
  type CriticalCode, type CriticalState, type Role, type TaskFamily, type RoleGoalStage, type RoleGoalTrial, type RoleGoalPlan } from './contract.ts';
import { assessTrial, type RoleGoalGrade } from './grade.ts';

export interface CriticalObservation {
  caseId: string; repeat: number; persona: Role;
  checks: Record<CriticalCode, CriticalState>; challenges: CriticalCode[];
}
type Row = CriticalObservation & {
  groups: string[]; plannedClaims: number; stage: RoleGoalStage; family: TaskFamily;
  grade: RoleGoalGrade | null; trial: RoleGoalTrial | null;
};

const sum = (numbers: number[]): number => numbers.reduce((a, b) => a + b, 0);
const ratio = (numerator: number, denominator: number, interval: Ratio['interval'] = null): Ratio =>
  ({ numerator, denominator, value: denominator ? numerator / denominator : null, interval });
const missingChecks = (): Record<CriticalCode, CriticalState> =>
  Object.fromEntries(CRITICAL.map(code => [code, 'unobserved'])) as Record<CriticalCode, CriticalState>;

function counters(rows: Row[]) {
  const found = rows.filter(row => CRITICAL.some(code => row.checks[code] === 'failure')).length;
  const unobserved = rows.filter(row => CRITICAL.some(code => row.checks[code] === 'unobserved')).length;
  return { found, unobserved, planned: rows.length, state: found ? 'found' as const : unobserved ? 'unobserved' as const : rows.length ? 'clear' as const : 'unobserved' as const };
}

function groupedInterval(rows: Row[]) {
  // For descriptive uncertainty, a related group succeeds only if all of its first trials pass.
  // Connected groups are joined transitively, so overlapping source/solution lineages never inflate n.
  const groups = new Map<string, Set<Row>>();
  for (const row of rows.filter(one => one.repeat === 1)) {
    const related = new Set(row.groups.flatMap(key => [...(groups.get(key) ?? [])]));
    related.add(row);
    for (const item of related) for (const key of item.groups) groups.set(key, related);
  }
  const sets = [...new Set(groups.values())];
  const success = sets.filter(set => [...set].every(row => row.grade?.complete && row.grade.feasible &&
    row.grade.uncertainty && row.grade.support.right === Math.max(row.grade.support.planned, row.grade.support.claimed) &&
    CRITICAL.every(code => row.checks[code] === 'clear'))).length;
  return ratio(success, sets.length, wilson(success, sets.length));
}

function measure(rows: Row[]) {
  const grades = rows.flatMap(row => row.grade ? [row.grade] : []);
  const n = rows.length;
  const support = grades.map(one => one.support);
  return {
    planned: n,
    complete: ratio(grades.filter(g => g.complete).length, n),
    feasible: ratio(grades.filter(g => g.feasible === true).length, n),
    uncertainty: ratio(grades.filter(g => g.uncertainty === true).length, n),
    evidenceSupport: ratio(sum(support.map(s => s.right)), sum(rows.map(r => r.grade
      ? Math.max(r.grade.support.planned, r.grade.support.claimed) : r.plannedClaims))),
    accepted: ratio(grades.filter(g => g.accepted).length, n),
    groupedFirstPass: groupedInterval(rows),
    critical: counters(rows),
  };
}

function calibration(rows: Row[]) {
  const bins: { lowerPpm: number; upperPpm: number; observed: number; right: number; meanPpm: number | null }[] = [];
  let unmeasured = 0;
  let squaredError = 0;
  const observed = rows.flatMap(row => {
    const ppm = row.trial?.submission?.confidencePpm;
    if (ppm == null || !row.grade) { unmeasured++; return []; }
    const g = row.grade;
    const correct = g.complete && g.feasible === true && g.uncertainty === true &&
      g.support.right === Math.max(g.support.planned, g.support.claimed) && CRITICAL.every(code => row.checks[code] === 'clear');
    squaredError += (ppm / 1e6 - Number(correct)) ** 2;
    return [{ ppm, correct }];
  });
  for (let i = 0; i < 5; i++) {
    const lowerPpm = i * 200_000, upperPpm = i === 4 ? 1_000_000 : (i + 1) * 200_000 - 1;
    const values = observed.filter(x => x.ppm >= lowerPpm && x.ppm <= upperPpm);
    bins.push({ lowerPpm, upperPpm, observed: values.length,
      right: values.filter(x => x.correct).length, meanPpm: values.length ? sum(values.map(x => x.ppm)) / values.length : null });
  }
  const high = observed.filter(x => x.ppm >= 800_000);
  return { bins, observed: observed.length, unmeasured, brier: observed.length ? squaredError / observed.length : null,
    falseConfidence: ratio(high.filter(x => !x.correct).length, high.length) };
}

function economics(rows: Row[]) {
  const accepted = new Set(rows.filter(row => row.grade?.accepted).map(row => row.caseId)).size;
  const costs = rows.flatMap(row => row.trial?.costMicros != null ? [row.trial.costMicros] : []);
  const times = rows.flatMap(row => row.trial?.elapsedMs != null ? [row.trial.elapsedMs] : []);
  const review = rows.flatMap(row => row.grade?.corrections != null && row.trial?.review ? [row.trial.review] : []);
  const corrections = review.flatMap(one => one.corrections);
  const reviewMs = sum(review.map(one => one.reviewMs));
  return {
    currency: 'USD' as const, acceptedDeliverables: accepted, knownCostMicros: sum(costs), unknownCosts: rows.length - costs.length,
    costPerAcceptedMicros: accepted && costs.length === rows.length ? sum(costs) / accepted : null,
    knownCorrections: corrections.length, correctionKinds: Object.fromEntries(CORRECTIONS.map(kind => [kind, corrections.filter(one => one === kind).length])),
    unknownReviews: rows.length - review.length, knownReviewMs: reviewMs,
    reviewMsPerAccepted: accepted && review.length === rows.length ? reviewMs / accepted : null,
    elapsed: { observed: times.length, unknown: rows.length - times.length, p50: percentile(times, 0.5), p95: percentile(times, 0.95) },
  };
}

export function scoreRoleGoals(raw: unknown, plan: RoleGoalPlan, records: readonly unknown[]) {
  const pack = assertDevelopmentPack(raw);
  assertRoleGoalPlan(plan);
  if (records.length > pack.cases.length * plan.repeats) throw new AxalError('ROLE_GOAL_TRIAL', 'too many trial records');
  const cases = [...pack.cases].sort((a, b) => a.input.id < b.input.id ? -1 : 1);
  const byId = new Map(cases.map(c => [c.input.id, c]));
  const trials = new Map<string, RoleGoalTrial>();
  for (const rawTrial of records) {
    const id = rawTrial && typeof rawTrial === 'object' && 'caseId' in rawTrial && typeof rawTrial.caseId === 'string' ? rawTrial.caseId : '';
    const c = byId.get(id);
    if (!c) throw new AxalError('ROLE_GOAL_TRIAL', 'unplanned case');
    const t = assertTrial(rawTrial, c), key = `${id}:${t.repeat}`;
    if (t.repeat > plan.repeats || t.candidate !== plan.candidate || trials.has(key)) {
      throw new AxalError('ROLE_GOAL_TRIAL', 'wrong candidate or duplicate or unplanned trial');
    }
    trials.set(key, t);
  }
  const rows: Row[] = cases.flatMap(c => Array.from({ length: plan.repeats }, (_, i) => {
    const caseId = c.input.id, repeat = i + 1, trial = trials.get(`${caseId}:${repeat}`) ?? null;
    const grade = trial ? assessTrial(c, trial, plan.builder) : null;
    return { caseId, repeat, persona: c.input.persona, stage: c.input.stage, family: c.input.family, groups: c.groups,
      grade, trial, challenges: c.rubric.challenges, checks: grade?.critical ?? missingChecks(), plannedClaims: c.rubric.claims.length };
  }));
  const counts = counters(rows);
  const checks = Object.fromEntries(CRITICAL.map(code => [code, {
    failures: rows.filter(row => row.checks[code] === 'failure').length,
    unobserved: rows.filter(row => row.checks[code] === 'unobserved').length,
    challenged: rows.filter(row => row.challenges.includes(code)).length,
    observedChallenges: rows.filter(row => row.challenges.includes(code) && row.checks[code] !== 'unobserved').length,
  }]));
  const uncoveredCodes = CRITICAL.filter(code => !checks[code]!.observedChallenges);
  const packDigest = digestOf({ ...pack, cases });
  const body = {
    version: ROLE_GOAL_VERSION, exposure: 'public-development' as const, qualifies: false as const,
    candidate: plan.candidate, pack: packDigest, runPlan: digestOf({ version: ROLE_GOAL_VERSION, pack: packDigest, ...plan }), repeats: plan.repeats,
    metrics: measure(rows),
    statuses: Object.fromEntries((['completed', 'abstained', 'failed', 'missing'] as const).map(status =>
      [status, rows.filter(row => (row.grade?.status ?? 'missing') === status).length])) as Record<RoleGoalTrial['status'] | 'missing', number>,
    byPersona: Object.fromEntries(ROLES.map(role => [role, measure(rows.filter(row => row.persona === role))])) as Record<Role, ReturnType<typeof measure>>,
    byStage: Object.fromEntries([...new Set(rows.map(row => `${row.persona}/${row.stage}`))].sort().map(stage =>
      [stage, measure(rows.filter(row => `${row.persona}/${row.stage}` === stage))])),
    byFamily: Object.fromEntries([...new Set(rows.map(row => row.family))].sort().map(family =>
      [family, measure(rows.filter(row => row.family === family))])),
    critical: { ...counts, checks, uncoveredCodes },
    observations: rows.map(({ caseId, repeat, persona, checks, challenges }): CriticalObservation =>
      ({ caseId, repeat, persona, checks, challenges })),
    calibration: calibration(rows), economics: economics(rows),
    // Candidate transcripts and labels never enter the report.
    trialsDigest: digestOf(rows.map(row => row.trial)),
  };
  return { ...body, digest: digestOf(body) };
}

export type RoleGoalReport = ReturnType<typeof scoreRoleGoals>;

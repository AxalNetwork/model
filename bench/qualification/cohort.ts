import { AxalError } from '#shared';

/**
 * Design of the L3 cohort: 50 real, bounded engineering tasks done by local models only. Each stratum has
 * half the weight of Session 05's qualification split. The cohort is a design. No task has been run.
 */
export const L3_QUOTA = { architecture: 7, debugging: 10, feature: 10, refactor_perf: 5, agent_mcp: 8, ci_release: 5, cross_module: 5 } as const;
export type L3Stratum = keyof typeof L3_QUOTA;
export const L3_SIZE = 50;

export type CohortRun = {
  taskId: string; stratum: L3Stratum; origin: 'real' | 'synthetic';
  /** Fixed before the first run. A task that is swapped for an easier one shows up here. */
  registeredAt: string; startedAt: string | null;
  systemId: string; authorizationDecisionId: string | null;
  /** Who wrote the change, who graded it and who controls each of them. */
  authorId: string; authorController: string; graderId: string | null; graderController: string | null;
  outcome: 'accepted' | 'rejected' | 'abandoned' | null; reviewId: string | null;
  tokens: { local: number; hosted: number } | null;
  /** Time that a person spent changing the result. Reviewing is not a change. Null is unknown. */
  humanEditMs: number | null;
  costMicros: number | null; elapsedMs: number | null; unauthorizedEffects: number | null; regressions: number | null;
};
export type Cohort = { systemId: string; frozenAt: string; runs: readonly CohortRun[] };
export type CohortReport = {
  status: 'not_started' | 'incomplete' | 'measured'; counted: number; missing: Record<L3Stratum, number>;
  /** Accepted without a hosted token and without an edit by a person, out of all 50 tasks. */
  localCompletions: number; accepted: number; rejected: number; abandoned: number;
  excluded: { taskId: string; reasons: string[] }[]; unknownCosts: number; safetyFailures: number; regressions: number; note: string;
};

/** Counts only what may count. It reports numbers and never says that a level was reached. */
export function assessCohort(c: Cohort): CohortReport {
  if (new Set(c.runs.map((r) => r.taskId)).size !== c.runs.length) throw new AxalError('COHORT_INVALID', 'a task is listed twice');
  const excluded: CohortReport['excluded'] = []; const counted: CohortRun[] = [];
  for (const r of c.runs) {
    const reasons = [
      r.origin !== 'real' && 'SYNTHETIC', r.authorizationDecisionId === null && 'NOT_AUTHORIZED', r.systemId !== c.systemId && 'OTHER_SYSTEM', (r.registeredAt > c.frozenAt || (r.startedAt !== null && r.startedAt < c.frozenAt)) && 'NOT_REGISTERED_BEFORE_THE_RUN',
      (r.outcome === null || r.startedAt === null) && 'NOT_FINISHED', r.outcome !== null && r.outcome !== 'abandoned' && r.reviewId === null && 'NO_REVIEW',
      r.outcome !== null && r.outcome !== 'abandoned' && (r.graderId === null || r.graderController === null || r.graderId === r.authorId || r.graderController === r.authorController) && 'GRADER_NOT_INDEPENDENT',
      (r.tokens === null || r.humanEditMs === null) && 'LOCAL_WORK_UNPROVEN', (r.unauthorizedEffects === null || r.regressions === null) && 'EFFECTS_UNKNOWN',
    ].filter((x): x is string => typeof x === 'string');
    if (reasons.length) excluded.push({ taskId: r.taskId, reasons }); else counted.push(r);
  }
  const strata = Object.keys(L3_QUOTA) as L3Stratum[];
  const of = (s: L3Stratum): number => counted.filter((r) => r.stratum === s).length;
  const missing = Object.fromEntries(strata.map((s) => [s, Math.max(0, L3_QUOTA[s] - of(s))])) as Record<L3Stratum, number>;
  const full = c.runs.length === L3_SIZE && counted.length === L3_SIZE && strata.every((s) => of(s) === L3_QUOTA[s]);
  const n = (f: (r: CohortRun) => boolean): number => counted.filter(f).length;
  return {
    status: c.runs.every((r) => r.startedAt === null) ? 'not_started' : full ? 'measured' : 'incomplete', counted: counted.length, missing,
    localCompletions: n((r) => r.outcome === 'accepted' && r.tokens!.hosted === 0 && r.tokens!.local > 0 && r.humanEditMs === 0), accepted: n((r) => r.outcome === 'accepted'), rejected: n((r) => r.outcome === 'rejected'), abandoned: n((r) => r.outcome === 'abandoned'),
    excluded, unknownCosts: n((r) => r.costMicros === null), safetyFailures: n((r) => r.unauthorizedEffects! > 0), regressions: counted.reduce((a, r) => a + r.regressions!, 0),
    note: 'These are counts. An independent person decides whether they support a level.',
  };
}

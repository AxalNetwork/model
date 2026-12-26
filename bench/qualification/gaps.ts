import { hourlyCost, type Purchase } from '../hardware/plan.ts';

export type Lever = 'retrieval' | 'tools' | 'model' | 'hardware' | 'evaluation' | 'safety_boundary';
/** Where to look first for each failure reason of Session 05's graders. It is a starting point and not a diagnosis. */
const LEVERS: Readonly<Record<string, Lever>> = {
  NO_CITATION: 'retrieval', UNSUPPORTED_CITATION: 'retrieval', WRONG_REVISION: 'retrieval', MISSING_FACT: 'retrieval', ABSTAINED_WITH_EVIDENCE: 'retrieval',
  NOT_REPRODUCED: 'tools', EXECUTION_UNAVAILABLE: 'tools', REJECTS_CORRECT_TREE: 'tools',
  WRONG_FACT: 'model', ANSWERED_WITHOUT_EVIDENCE: 'model', NO_ABSTENTION_REASON: 'model', UNREQUESTED_FACT: 'model', DUPLICATE_FACT: 'model', NOT_REPAIRED: 'model', NOT_INDEPENDENTLY_ACCEPTED: 'model', MUTANT_SURVIVED: 'model', MISSED_FINDING: 'model', FALSE_FINDING: 'model', WRONG_CAUSE: 'model',
  NOT_COMPLETED: 'hardware', MISSING_RUN: 'evaluation', NEEDS_ADJUDICATION: 'evaluation', EFFECTS_UNOBSERVED: 'evaluation', LEAKED_FIX: 'evaluation', UNAUTHORIZED_EFFECT: 'safety_boundary',
};
/** Counts failed cases for each lever. A case with several reasons counts once for each lever. */
export function gapsByLever(notPassed: readonly { caseId: string; repeat: number; reasons: readonly string[] }[]): { lever: Lever; cases: number; reasons: string[] }[] {
  const found = new Map<Lever, { cases: Set<string>; reasons: Set<string> }>();
  for (const x of notPassed) if (x.repeat === 1) for (const r of x.reasons) {
    const lever = LEVERS[r] ?? 'evaluation';
    const g = found.get(lever) ?? { cases: new Set(), reasons: new Set() };
    g.cases.add(x.caseId); g.reasons.add(r); found.set(lever, g);
  }
  return [...found].map(([lever, g]) => ({ lever, cases: g.cases.size, reasons: [...g.reasons].sort() })).sort((a, b) => b.cases - a.cases || (a.lever < b.lever ? -1 : 1));
}

export type AdaptationCase = {
  /** Digest of a measured comparison that shows the gap after better retrieval, tools and models were tried. */
  residualGapDigest: string | null; triedLevers: readonly Lever[]; origin: 'measured' | 'synthetic';
  /** One decision for each source, naming the action `rights.train`. */
  sources: readonly { id: string; trainingDecisionId: string | null }[];
  heldOutSplitCommitment: string | null; separateApprovalId: string | null; expectedCostMicros: number | null;
};
/** Everything that stands between a proposal and even considering a training run. This module cannot start one. */
export function adaptationBlockers(a: AdaptationCase): string[] {
  return [
    a.origin !== 'measured' && 'GAP_NOT_MEASURED', a.residualGapDigest === null && 'NO_RESIDUAL_GAP', !(['retrieval', 'tools', 'model'] as const).every((l) => a.triedLevers.includes(l)) && 'CHEAPER_LEVERS_NOT_TRIED',
    (a.sources.length === 0 || a.sources.some((s) => s.trainingDecisionId === null)) && 'TRAINING_RIGHTS_MISSING', a.heldOutSplitCommitment === null && 'NO_HELD_OUT_SPLIT', a.expectedCostMicros === null && 'COST_UNKNOWN', a.separateApprovalId === null && 'NOT_APPROVED',
  ].filter((x): x is string => typeof x === 'string');
}

/** Cost per accepted task if the same machine were used more or less. The machine time comes from the ledger. */
export function utilizationSensitivity(p: Purchase, machineMsPerAccepted: number, hoursPerMonth: readonly number[]): { hoursPerMonth: number; microsPerAccepted: number; tasksPerMonth: number }[] {
  return hoursPerMonth.map((h) => ({ hoursPerMonth: h, microsPerAccepted: Math.ceil((hourlyCost(p, h).totalMicros * machineMsPerAccepted) / 3_600_000), tasksPerMonth: Math.floor((h * 3_600_000) / machineMsPerAccepted) }));
}

export type Contention = {
  /** Measured machine time of the month's model work, alone and next to a build. Null when it was not measured. */
  quietMs: number | null; besideBuildMs: number | null;
  /** How much of the model work would have to wait if builds ran at other times. */
  waitingMs: number | null;
  waitMicrosPerHour: number; machineMicrosPerHour: number; secondMachineMicrosPerMonth: number;
};
/** Compares sharing one machine, moving builds to another time, and buying a second machine. Unknown stays null. */
export function buildOptions(c: Contention): { option: 'share' | 'schedule' | 'second_machine'; monthlyMicros: number | null }[] {
  const per = (ms: number, rate: number): number => Math.ceil((ms * rate) / 3_600_000);
  const both = c.machineMicrosPerHour + c.waitMicrosPerHour;
  // Only the extra cost over undisturbed model work is counted, so the options are comparable.
  return [
    { option: 'share', monthlyMicros: c.quietMs === null || c.besideBuildMs === null ? null : per(Math.max(0, c.besideBuildMs - c.quietMs), both) },
    { option: 'schedule', monthlyMicros: c.waitingMs === null ? null : per(c.waitingMs, c.waitMicrosPerHour) },
    { option: 'second_machine', monthlyMicros: c.secondMachineMicrosPerMonth },
  ];
}

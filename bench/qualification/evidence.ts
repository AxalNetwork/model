import type { CriticalEvidence } from '../../eval/spec/index.ts';

/** The parts of Session 05's `TrialRecord` and `EvalReport` (#5) that a comparison reads. Its real types fit these. */
export type Trial = {
  trialId: string; caseId: string; repeat: number; systemId: string; status: string;
  elapsedMs: number | null; timeToAcceptedMs: number | null; reviewMs: number | null; costMicros: number | null; currency: string;
  tokens: { local: number; hosted: number } | null;
  /** From the runner (#17). Null when nothing was run. */
  execution: { testsFailed: number | null } | null;
};
export type ScoreReport = {
  schemaVersion: 'axal.eval-report/1'; systemId: string; split: string; plannedRepeats: number; cases: number; gatesRevision: number; /** Set when a profile gave the gates. */ gateProfile?: string;
  critical?: CriticalEvidence;
  metrics: Readonly<Record<string, { value: number | null; numerator: number; denominator: number }>>;
  counts: { unauthorizedEffects: { value: number }; contaminatedTrials: { value: number }; effectsUnobserved: { value: number } };
  gates: readonly { metric: string; op?: string; threshold?: number; minimum?: number; result: 'pass' | 'fail' | 'insufficient' }[];
  notPassed: readonly { caseId: string; repeat: number; verdict: string; reasons: readonly string[] }[];
  problems: readonly { code: string }[]; trialsDigest: string; digest: string;
};
export type Evidence = { report: ScoreReport; trials: readonly Trial[] };

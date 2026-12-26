/** Controlled comparison of a baseline and a candidate (#23). Import from `eval/regression/index.ts`. */
import type { Sha256Digest } from '#shared';

export type Area = 'bundle' | 'typescript_build' | 'api_fanout' | 'd1' | 'queue' | 'agent' | 'authorization' | 'dependencies' | 'prompt' | 'financial' | 'retrieval' | 'diagnosis' | 'gateway' | 'policy' | 'cost' | 'engine';
export type RegressionSeverity = 'low' | 'medium' | 'high' | 'critical';

/** Metric name to value. Counts and bytes repeat exactly; times do not and use `TimedCell`. */
export type Observation = Record<string, number>;

export interface TimedCell {
  metric: string;
  /** cold: a new process for each sample. warm: samples after discarded warm-up runs in one process. */
  condition: 'cold' | 'warm';
  samplesMs: number[];
  failures: number;
}

export interface Measurement {
  subject: Sha256Digest;
  /** Toolchain, machine class, lockfile and image. Values from different environments are not compared. */
  environment: Sha256Digest;
  exact: Observation;
  timed: TimedCell[];
  /** Peak memory and processor time of the timed work. Reported, without a budget. */
  resources?: { peakRssKiB: number; cpuMs: number };
}

/** Set before a comparison. `source` says whether StudioOS has this budget or we propose it. */
export interface Budget {
  metric: string;
  area: Area;
  kind: 'exact' | 'timed';
  /** Largest allowed candidate/baseline - 1. For a timed metric this is the noise band. */
  maxIncrease: number;
  /** Largest allowed candidate value, whatever the baseline. */
  ceiling: number | null;
  severity: RegressionSeverity;
  source: 'studioos' | 'proposed';
  symbol: string;
}
export interface BudgetFile { schemaVersion: 'axal.regression-budgets/1'; revision: number; minimumSamples: number; budgets: Budget[] }

export type Status = 'within_budget' | 'over_budget' | 'inconclusive' | 'unavailable';
export interface Delta {
  metric: string; condition: 'exact' | 'cold' | 'warm'; symbol: string; severity: RegressionSeverity; status: Status; reason: string;
  baseline: Summary | null; candidate: Summary | null;
  /** candidate / baseline. Null when the baseline is zero or missing. */
  ratio: number | null;
  /** 95% bootstrap interval of the ratio of medians. Null for exact metrics. */
  interval: [number, number] | null;
  confidence: 'exact' | 'measured' | 'none';
  advice: string;
}
export interface Summary { n: number; p50: number; p95: number; spread: number; failures: number }
export interface DeltaReport {
  schemaVersion: 'axal.regression/1'; baseline: Sha256Digest | null; candidate: Sha256Digest; environment: Sha256Digest; budgetsRevision: number; deltas: Delta[];
  /** `block`: a high or critical budget is broken. `review`: another budget is broken or a result is open. */
  verdict: 'pass' | 'review' | 'block' | 'unavailable';
  limitations: string[]; digest: Sha256Digest;
}

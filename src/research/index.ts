/** Everything other modules may use from research. */
export { benchmark, quotingReader, type BenchOptions, type BenchQuestion, type BenchResult, type BenchTask, type MeasurementRequest, type Pins, type VerifiedMeasurement } from './bench.ts';
export { compare, quantile, signTest, type Arm, type Comparison, type Gate, type Pair } from './compare.ts';
export { runResearch, type Outcome, type ReaderContext, type ReaderFn, type ResearchResult, type RunOptions, type Timer } from './coordinate.ts';
export { RESEARCH_CODES, type ResearchCode } from './error.ts';
export { merge, type Contradiction, type Finding, type Merged, type Report } from './merge.ts';
export { Meter, type Use } from './meter.ts';
export { FACETS, planResearch, READ, READER_PROFILES, separable, type Assignment, type Facet, type Plan, type Question } from './plan.ts';
export * as venture from './venture/index.ts';
export { CorrectionQueue, INITIAL_CORRECTION_HEAD, citationDependency, correctionDigest, type CorrectionHead, type CorrectionNotice, type CorrectionTrust, type Deliverable, type Dependency } from './corrections.ts';
export { HOLDINGS, withdrawalReceipt, type HoldingCheck, type WithdrawalReceipt } from './retention.ts';

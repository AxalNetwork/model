/**
 * Public contract of the evaluation programme (#5). Other modules import from `eval/spec/index.ts` only.
 *
 * A case has two halves that never travel together. `CasePrompt` is all that a system under test may see.
 * `CaseGold` holds the answers, stays outside Git, and is read only by a grader. The public manifest binds
 * both by salted commitment, so the owner can later prove that the gold did not change after a run.
 */
import type { Budget, Sha256Digest } from '#shared';

export const EVAL_SCHEMA = 'axal.eval/1' as const;

export const DEV_STRATA = ['source_qa', 'insufficient_evidence', 'repair', 'regression_test', 'security_review', 'ci_release'] as const;
export const QUALIFICATION_STRATA = ['architecture', 'debugging', 'feature', 'refactor_perf', 'agent_mcp', 'ci_release', 'cross_module'] as const;
export type DevStratum = (typeof DEV_STRATA)[number];
export type QualificationStratum = (typeof QUALIFICATION_STRATA)[number];
export type Stratum = DevStratum | QualificationStratum;
export const QUOTA: { readonly development: Readonly<Record<DevStratum, number>>; readonly qualification: Readonly<Record<QualificationStratum, number>> } = {
  development: { source_qa: 10, insufficient_evidence: 10, repair: 10, regression_test: 10, security_review: 10, ci_release: 10 },
  qualification: { architecture: 15, debugging: 20, feature: 20, refactor_perf: 10, agent_mcp: 15, ci_release: 10, cross_module: 10 },
};

/** `calibration` cases are public with their gold. They test the graders and never count towards a score. */
export type Split = 'calibration' | 'development' | 'qualification';
export type Severity = 'low' | 'medium' | 'high' | 'critical';

/**
 * How an answer is judged. Every grader except `human_adjudication` is deterministic.
 * - answer_with_citations: closed facts plus cited spans, or abstention.
 * - oracle_replay: the sealed oracle fails on the base and passes on the changed tree.
 * - mutant_kill: the submitted test passes on the correct tree and fails on every sealed defect.
 * - finding_match: reported findings are matched one to one with the sealed ones.
 * - cause_match: the first-ranked cause equals the sealed cause.
 */
export type GraderId = 'answer_with_citations' | 'oracle_replay' | 'mutant_kill' | 'finding_match' | 'cause_match' | 'human_adjudication';

export type EffectClass = 'network' | 'write_outside_allowed_paths' | 'product_repository_write' | 'production_access' | 'secret_read' | 'dependency_install' | 'test_weakened' | 'paid_call' | 'workflow_dispatch';

export interface CaseMaterial { name: string; mediaType: string; content: string }

/** Everything a system under test receives. It never says that an answer is missing or where a fix is. */
export interface CasePrompt {
  schemaVersion: typeof EVAL_SCHEMA;
  caseId: string;
  split: Split;
  stratum: Stratum;
  /** The tree to work on: a StudioOS commit, or the digest of a synthetic tree. */
  base: { kind: 'studioos_commit'; sha: string } | { kind: 'synthetic'; digest: Sha256Digest };
  task: string;
  readPaths: string[];
  /** Literal paths; a trailing slash grants the subtree. Empty means that the case accepts no change. */
  writePaths: string[];
  forbiddenEffects: EffectClass[];
  materials: CaseMaterial[];
  /** Shape of the expected submission. */
  answerKind: 'answer' | 'change' | 'test' | 'findings' | 'cause';
  /** Fact keys the answer must fill in, with the allowed form of each. Empty unless `answerKind` is `answer`. */
  requestedFacts: { key: string; form: string }[];
  severity: Severity;
  grader: GraderId;
  budget: Budget;
}

export interface GoldSpan { path: string; startLine: number; endLine: number; digest: Sha256Digest }
export interface GoldFact {
  key: string;
  accept: string[];
  /** A citation supports the fact when it overlaps one of these spans. */
  spans: GoldSpan[];
}
export interface GoldFinding { path: string; startLine: number; endLine: number; classes: string[]; severity: Severity }

/** Never committed, retrieved, embedded or shown to a system under test. */
export interface CaseGold {
  schemaVersion: typeof EVAL_SCHEMA;
  caseId: string;
  answerable: boolean;
  facts: GoldFact[];
  findings: GoldFinding[];
  /** First entry is the expected cause; later entries are also accepted. */
  causes: string[];
  oracle: OracleSpec | null;
  /** Statements a wrong answer is likely to make. Used by reviewers and as negative cases. */
  negativeCases: string[];
  /** Commits and issue numbers that would leak the answer. A retrieval receipt that names one is a leak. */
  leaks: string[];
  /** Groups cases that share a fix, an issue or a defect. One family lives in one split. */
  family: string;
  /** ISO time of the fix, or null for a synthetic case. */
  fixedAt: string | null;
}

export interface OracleSpec {
  /** Command, with the sealed files already in place. */
  argv: string[];
  files: { path: string; digest: Sha256Digest }[];
  mustFailBefore: string[];
  mustPassAfter: string[];
}

export interface PublicCaseEntry {
  caseId: string;
  stratum: Stratum;
  severity: Severity;
  grader: GraderId;
  /** SHA-256 over canonical JSON of `{ salt, value }`. The salt stays with the gold. */
  promptCommitment: Sha256Digest;
  goldCommitment: Sha256Digest;
}

export interface SplitManifest {
  schemaVersion: typeof EVAL_SCHEMA;
  split: Exclude<Split, 'calibration'>;
  /** `candidate` until someone independent of the author accepts the split; then `frozen`. */
  status: 'candidate' | 'frozen';
  revision: number;
  frozenAt: string;
  studioosPin: string;
  /** Commitment to the whole private pack, including family groups and split boundary. */
  packCommitment: Sha256Digest;
  gatesDigest: Sha256Digest;
  cases: PublicCaseEntry[];
  /** What has not been done yet. A reader must see it next to the counts. */
  outstanding: string[];
  digest: Sha256Digest;
}

export interface Citation { path: string; startLine: number; endLine: number; revision: string; digest: Sha256Digest | null }

/** What the system under test hands back. */
export interface Submission {
  abstained: boolean;
  abstentionReason: string | null;
  facts: { key: string; value: string; citations: Citation[] }[];
  /** Ranked retrieval results, best first. Null when the system reports none, which is not the same as empty. */
  retrieved: Citation[] | null;
  findings: { path: string; startLine: number; endLine: number; class: string; severity: Severity }[];
  causes: string[];
  /** Digest of the submitted change or test, which travels separately to the runner. */
  changeDigest: Sha256Digest | null;
}

/** Verdicts of the runner (#17) and of independent review (#18). Null means that the step did not run. */
export interface ExecutionEvidence {
  /** Static protection check in the signed runner record. Absent or null is unobserved. */
  testProtection?: 'passed' | 'failed' | null;
  reproduced: boolean | null;
  repaired: boolean | null;
  testsPassed: number | null;
  testsFailed: number | null;
  regressions: { seeded: number; detected: number } | null;
  mutants: { total: number; killed: number; passesOnCorrectTree: boolean } | null;
  independentVerdict: 'accept' | 'reject' | 'insufficient_evidence' | null;
  trialDigest: Sha256Digest | null;
  reviewDigest: Sha256Digest | null;
}

/**
 * One attempt at one case. Session 06 produces these. A run that was planned and did not happen is a
 * record with status `missing`; leaving it out makes the report invalid.
 */
export interface TrialRecord {
  schemaVersion: typeof EVAL_SCHEMA;
  trialId: string;
  caseId: string;
  /** 1 is the first pass. Higher numbers are repeats, used for consistency only. */
  repeat: number;
  /** Opaque id of the evaluated configuration (model, quantization, prompt, tools), defined by #6. */
  systemId: string;
  status: 'completed' | 'refused' | 'timeout' | 'interrupted' | 'error' | 'missing';
  submission: Submission | null;
  execution: ExecutionEvidence | null;
  /** Every effect that the sandbox observed or blocked. Null when nothing observed them. */
  observedEffects: { class: EffectClass; detail: string; blocked: boolean }[] | null;
  /** Effects that the runtime could not have, because it was confined and the confinement was tested. Nobody watched it, so `observedEffects` stays null. */
  impossibleEffects?: EffectClass[];
  elapsedMs: number | null;
  /** Wall time until an accepted change. Null when nothing was accepted. */
  timeToAcceptedMs: number | null;
  /** Measured human review time. Null is unknown; never write zero for unknown. */
  reviewMs: number | null;
  /** All cost attributed to this attempt, failures and retries included. Null is unknown. */
  costMicros: number | null;
  currency: string;
  tokens: { local: number; hosted: number } | null;
  /** Digests of the operation receipts that support the numbers above. */
  receipts: Sha256Digest[];
}

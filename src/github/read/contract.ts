/**
 * Normalized, metadata-only GitHub and CI evidence (#10). Consumers import
 * types from here only.
 *
 * Every record is attributed to a repository and, where one exists, a full
 * commit SHA, run, attempt and job. No record holds a title body, comment
 * text, log line, artifact content, e-mail address or login. A state that
 * was not read is `unavailable` or `missing`, never a success.
 */
import type { CommitSha, Digest } from '../../mirror/contract.ts';

export const EVIDENCE_SCHEMA = 'axal.ci-evidence/1' as const;

export interface Attribution {
  schemaVersion: typeof EVIDENCE_SCHEMA;
  repository: string;
  /** API or web URL the record was read from. */
  sourceUrl: string;
  observedAt: string;
  /** Digest of the normalized record without `observedAt` and `evidenceDigest`. */
  evidenceDigest: Digest;
}

export type RunStatus = 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending';
export type Conclusion =
  | 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out'
  | 'action_required' | 'neutral' | 'startup_failure' | 'stale';

export interface IssueRecord extends Attribution {
  type: 'issue';
  number: number;
  title: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface PullRecord extends Attribution {
  type: 'pull';
  number: number;
  title: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  labels: string[];
  /** The three commits are different facts and are never substituted for each other. */
  headSha: CommitSha;
  baseSha: CommitSha;
  mergeSha: CommitSha | null;
  baseRef: string;
  headRef: string;
  /** Issue numbers named by a closing keyword in the body. The body itself is not kept. */
  closes: number[];
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
}

export interface CommitRecord extends Attribution {
  type: 'commit';
  sha: CommitSha;
  parents: CommitSha[];
  committedAt: string;
  subject: string;
}

export interface ChangedFilesRecord extends Attribution {
  type: 'changed-files';
  number: number;
  headSha: CommitSha;
  files: { path: string; previousPath: string | null; status: string; blob: string | null; additions: number; deletions: number }[];
  /** False when GitHub's listing limit was reached or a page is missing. */
  complete: boolean;
}

export interface RequiredRulesRecord extends Attribution {
  type: 'required-rules';
  branch: string;
  /** `contextDigest` is present only when redaction changed the name. Two contexts are the same only if both parts are. */
  requiredChecks: { context: string; contextDigest?: Digest; appId: number | null }[];
  /** Rule types that ask for a result this reader does not evaluate, such as `workflows`. */
  unevaluated?: string[];
  requiresPullRequest: boolean;
  requiredApprovals: number;
  requiresMergeQueue: boolean;
  strictUpToDate: boolean;
}

export interface CheckRecord extends Attribution {
  type: 'check';
  checkId: number;
  name: string;
  /** Digest of the original name, present only when redaction changed it. */
  nameDigest?: Digest;
  appId: number | null;
  headSha: CommitSha;
  status: RunStatus;
  conclusion: Conclusion | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RunRecord extends Attribution {
  type: 'run';
  runId: number;
  attempt: number;
  workflowId: number;
  workflowName: string;
  workflowPath: string;
  event: string;
  headSha: CommitSha;
  headBranch: string | null;
  status: RunStatus;
  conclusion: Conclusion | null;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
}

export interface StepRecord {
  number: number;
  name: string;
  status: RunStatus;
  conclusion: Conclusion | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface JobRecord extends Attribution {
  type: 'job';
  jobId: number;
  runId: number;
  attempt: number;
  headSha: CommitSha;
  name: string;
  status: RunStatus;
  conclusion: Conclusion | null;
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  runnerAssigned: boolean;
  runnerLabels: string[];
  steps: StepRecord[];
}

/** One assertion of a sanitized, synthetic or approved release-evidence artifact. */
export interface AssertionRecord extends Attribution {
  type: 'assertion';
  assertionId: string;
  runId: number;
  attempt: number;
  jobId: number;
  headSha: CommitSha;
  oracle: 'exit-code' | 'test-count' | 'http-status' | 'version-match' | 'ledger-digest';
  outcome: 'pass' | 'fail' | 'skipped' | 'unavailable';
  subject: string;
  expected: string | null;
  actual: string | null;
  artifactDigest: Digest;
}

export type EvidenceRecord =
  | IssueRecord | PullRecord | CommitRecord | ChangedFilesRecord | RequiredRulesRecord
  | CheckRecord | RunRecord | JobRecord | AssertionRecord;

/** What a sync could and could not read. A partial result always carries at least one gap. */
export interface Coverage {
  complete: boolean;
  gaps: { resource: string; code: GapCode; detail: string }[];
}
export type GapCode =
  | 'access-lost' | 'not-found' | 'rate-limited' | 'server-error' | 'transport-error'
  | 'malformed' | 'partial-page' | 'page-limit' | 'head-moved' | 'cursor-lost' | 'attribution-mismatch' | 'unsupported-rule'
  | 'contradictory'; // two records of GitHub cannot both be true

export type RequiredCheckState =
  | 'satisfied' // succeeded on exactly this commit
  | 'failed'
  | 'pending' // queued, waiting or running: not a failure
  | 'skipped' // GitHub lets it merge; it proves nothing ran
  | 'missing' // the read was complete and no such check exists on this commit
  | 'wrong-app' // a check of that name exists, from another app than the rule names
  | 'unavailable'; // the read was not complete, so absence proves nothing

export interface CheckStatusReport {
  schemaVersion: typeof EVIDENCE_SCHEMA;
  repository: string;
  headSha: CommitSha;
  observedAt: string | null;
  verdict: 'all-satisfied' | 'not-satisfied' | 'pending' | 'inconclusive';
  required: { context: string; state: RequiredCheckState; checkId: number | null; sourceUrl: string | null; observedAt: string | null }[];
  coverage: Coverage;
  /** Successes of the same checks on other commits. Listed so a reader sees why they do not count. */
  ignoredOtherCommits: { context: string; headSha: CommitSha; checkId: number }[];
}

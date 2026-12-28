/**
 * Public contract of CI and release diagnosis (#20). Consumers import types
 * from here only.
 *
 * A diagnosis reads evidence about one commit and returns ranked hypotheses
 * or says the evidence is insufficient. It never proposes a re-run, a merge,
 * a deploy or any other write: every next step is a read.
 */
import type { CommitSha, Digest } from '../mirror/contract.ts';
import type {
  AssertionRecord, CheckRecord, Conclusion, Coverage, JobRecord, RequiredRulesRecord, RunRecord,
} from '../github/read/contract.ts';

export const DIAGNOSIS_SCHEMA = 'axal.diagnosis/1' as const;

export type Cause =
  | 'red-main' // the same failure is on the base commit this change was tested against
  | 'code-error' // a deterministic test or assertion failure owned by the commit
  | 'typecheck-failure'
  | 'build-failure'
  | 'dependency-failure' // install, registry or audit
  | 'migration-conflict' // shared identity, edited applied file, ledger mismatch
  | 'security-check-missing' // a required security check is absent or was skipped
  | 'runner-capacity' // no runner took the job, or the runner was lost
  | 'queue-delay' // waiting inside normal limits; nothing has failed
  | 'flaky-test' // different outcomes for the same commit and the same test
  | 'admission-failure' // release admission or policy refused the candidate
  | 'deployment-failure' // the publish or migrate step of a release failed
  | 'smoke-failure' // published, and a check of the running service failed
  | 'insufficient-evidence';

/** A sanitized failure line. Collected as a closed code plus a short subject, never as raw log. */
export interface FailureSignature {
  jobId: number;
  step: string | null;
  code:
    | 'ts-error' | 'assertion' | 'module-not-found' | 'bundle-error' | 'install-error'
    | 'registry-unreachable' | 'audit-finding' | 'migration-identity' | 'migration-edited'
    | 'migration-apply' | 'secret-finding' | 'runner-lost' | 'no-space' | 'out-of-memory' | 'timeout'
    | 'admission-refused' | 'publish-refused' | 'http-mismatch' | 'version-mismatch' | 'exit-nonzero';
  /** Normalized subject, e.g. a test file, `TS2345 src/a.ts` or a migration file name. */
  subject: string;
  /** Line of the failing test in its file. */
  line?: number;
  /** Files in the stack of the error, innermost first. */
  frames?: string[];
  /** The table or column that SQLite did not know. */
  missing?: string;
}

/** Results of the same workflow on the commit the head was tested against. */
export interface BaselineEvidence {
  commit: CommitSha;
  runs: RunRecord[];
  jobs: JobRecord[];
  signatures: FailureSignature[];
  coverage: Coverage;
}

export interface MigrationEvidence {
  /** Files the candidate would apply, in order. Names and digests only. */
  plan: { file: string; digest: Digest }[];
  candidateDigest: Digest | null;
  ledgerDigest: Digest | null;
  /** Whether the previous Worker version can run against the new schema. */
  oldReaderCompatible: 'yes' | 'no' | 'unknown';
  outcome: 'applied' | 'failed' | 'not-started' | 'unknown';
}

export interface HostVersion { host: string; commit: CommitSha | null; observedAt: string }

export interface RelatedIssue { number: number; title: string; state: 'open' | 'closed'; signature: string | null }

export interface DiagnosisInput {
  schemaVersion: typeof DIAGNOSIS_SCHEMA;
  repository: string;
  headSha: CommitSha;
  /** The commit this head was tested against: PR base or merge-queue base. */
  baseSha: CommitSha | null;
  subject: 'pull-request' | 'merge-queue' | 'main' | 'release';
  /** "Now" for queue-delay arithmetic. Supplied so that a replay is deterministic. */
  asOf: string;
  runs: RunRecord[];
  jobs: JobRecord[];
  checks: CheckRecord[];
  signatures: FailureSignature[];
  assertions: AssertionRecord[];
  rules: RequiredRulesRecord | null;
  baseline: BaselineEvidence | null;
  migration: MigrationEvidence | null;
  hosts: HostVersion[];
  relatedIssues: RelatedIssue[];
  coverage: Coverage;
}

export interface EvidenceItem {
  /** `run:<id>/<attempt>`, `job:<id>`, `check:<id>`, `signature:<job>/<code>`, `host:<host>`, ... */
  ref: string;
  commit: CommitSha | null;
  statement: string;
  sourceUrl: string | null;
}

export interface Hypothesis {
  rank: number;
  cause: Cause;
  /** Uncalibrated until a frozen evaluation says otherwise; use the order, not the number. */
  confidence: number;
  summary: string;
  supporting: EvidenceItem[];
  contradicting: EvidenceItem[];
  /** Observations that would rule this hypothesis out. */
  disconfirmedBy: string[];
}

/**
 * One required check on exactly this commit. Only `satisfied` helps. `wrong-app`: a check of that name came from
 * another app than the rule names. `unavailable`: the list of checks was not read to its end.
 */
export interface RequiredState {
  context: string;
  appId: number | null;
  state: 'satisfied' | 'failed' | 'cancelled' | 'queued' | 'running' | 'skipped' | 'missing' | 'wrong-app' | 'contradictory' | 'unavailable';
  ref: string | null;
}

export interface TimingSummary { jobId: number; name: string; queueMs: number | null; runMs: number | null; conclusion: Conclusion | null }

export interface Diagnosis {
  schemaVersion: typeof DIAGNOSIS_SCHEMA;
  classifierVersion: string;
  repository: string;
  headSha: CommitSha;
  inputDigest: Digest;
  verdict: 'cause-identified' | 'nothing-failed' | 'inconclusive';
  hypotheses: Hypothesis[];
  /** What must be read before a firmer answer is possible. Names the exact record. */
  missingReceipts: string[];
  relatedIssues: { number: number; title: string; state: 'open' | 'closed'; basis: string }[];
  owner: 'main-repair' | 'change-author' | 'platform-operator' | 'release-operator' | 'nobody-yet' | 'unknown';
  /** One read-only step. */
  nextStep: string;
  /** Equal for two failures with the same cause and signature, whatever the commit. */
  dedupeKey: string;
  /** Empty when the rules of the branch were not read, which `missingReceipts` then says. */
  required: RequiredState[];
  attempts: { original: string | null; later: string[] };
  release: { admitted: Stage; migrated: Stage; published: Stage; versionMatches: Stage; healthy: Stage } | null;
  timing: TimingSummary[];
  /** Records dropped because they belong to another commit or repository. */
  rejectedEvidence: { ref: string; reason: string }[];
}
export type Stage = 'yes' | 'no' | 'unknown';

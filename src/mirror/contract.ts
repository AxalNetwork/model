/**
 * Public contract of the mirror (#7). Consumers import types from here only.
 *
 * Three facts are kept apart on purpose and never merged into one field:
 *   1. what is checked in at one commit        -> `ManifestEntry` (path, blob)
 *   2. what the checked-in configuration says  -> `status`, `shipping`, `gates`
 *   3. what somebody observed running          -> `DeploymentObservation`
 * A status of `production` means "configured to ship at this commit". It is
 * never evidence that the commit is live.
 */
export const MANIFEST_SCHEMA = 'axal.mirror.manifest/1' as const;
export const SOURCE_REF_SCHEMA = 'axal.source-ref/1' as const;
export const OBSERVATION_SCHEMA = 'axal.mirror.observation/1' as const;

/** 40 lowercase hex characters. Branch names and short ids are never accepted. */
export type CommitSha = string;
export type BlobId = string;
/** `sha256:` followed by 64 lowercase hex characters. */
export type Digest = string;

/**
 * One citable span. Resolvable forever from (repository, commit, path); `blob`
 * lets a consumer detect that the same path means different bytes elsewhere.
 * Lines are 1-based and inclusive. Bytes are UTF-8 offsets, end exclusive.
 */
export interface SourceRef {
  schemaVersion: typeof SOURCE_REF_SCHEMA;
  repository: string;
  commit: CommitSha;
  path: string;
  blob: BlobId;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
}

export type PathStatus =
  | 'production' // configured to ship to the production service at this commit
  | 'development-only' // used by people, tests or CI, never served by a deployed unit
  | 'disabled' // a deployable unit its own repository declares inactive
  | 'staged' // reviewed, but its deployment waits for a gate this repository cannot prove open
  | 'preview' // ships only to a non-production preview
  | 'generated' // tool output, not authored source
  | 'archived' // kept for the record; not maintained, not executed
  | 'unknown'; // no rule applies, or the evidence for the rule is gone

export type PathRole =
  | 'source' | 'test' | 'migration' | 'config' | 'ci' | 'tooling'
  | 'documentation' | 'design' | 'asset' | 'data' | 'other';

/** How a change to this path would reach a running unit, according to the repository. */
export type Shipping = 'automatic' | 'gated' | 'manual' | 'preview' | 'none' | 'unknown';

export type ExclusionCode =
  | 'unsafe-path' | 'symlink' | 'submodule' | 'secret-path' | 'private-record'
  | 'archive' | 'binary-extension' | 'generated-file' | 'too-large' | 'not-allowlisted'
  // The codes below are only known after an allowlisted blob has been read.
  | 'lfs-pointer' | 'binary-content' | 'invalid-utf8' | 'secret-content';

/** A place in the same commit that justifies a classification. */
export interface EvidenceRef { path: string; blob: BlobId; line: number }

/** A configuration switch that limits what the shipped code does. Configured, not observed. */
export interface Gate { name: string; value: string; path: string; line: number }

export interface ManifestEntry {
  path: string;
  mode: string;
  blob: BlobId;
  size: number;
  language: string | null;
  status: PathStatus;
  role: PathRole;
  provenance: 'authored' | 'generated' | 'vendored' | 'unknown';
  shipping: Shipping;
  /** The deployable unit the path belongs to, e.g. `studioos`, `studioos-tail`. */
  unit: string | null;
  rule: string;
  reason: string;
  evidence: EvidenceRef[];
  gates: Gate[];
  /** SHA-256 of the content. Null exactly when the content was not admitted. */
  contentSha256: Digest | null;
  exclusion: { code: ExclusionCode; detail: string } | null;
}

export interface Manifest {
  schemaVersion: typeof MANIFEST_SCHEMA;
  repository: string;
  commit: CommitSha;
  tree: string;
  policyVersion: string;
  policyDigest: Digest;
  entries: ManifestEntry[];
  counts: { total: number; admitted: number; excluded: number; byStatus: Record<PathStatus, number> };
  /** Digest of the canonical JSON of every other field. No clock, host or build path is included. */
  digest: Digest;
}

export interface ChangedPath {
  kind: 'added' | 'modified' | 'deleted' | 'renamed' | 'type-changed';
  path: string;
  /** Previous path of a rename. */
  from: string | null;
  oldBlob: BlobId | null;
  newBlob: BlobId | null;
}

/** How a new commit relates to the one already indexed. */
export type HistoryRelation =
  | 'initial' // nothing was indexed before
  | 'same'
  | 'fast-forward' // the old commit is an ancestor of the new one
  | 'rewound' // the new commit is an ancestor of the old one
  | 'diverged' // both exist, neither contains the other
  | 'unknown'; // the old commit, or the history between them, is not available locally

/**
 * A dated sighting of a running unit. Supplied by an operator or an adapter;
 * the mirror never derives one from source, a branch name or a passed deploy job.
 */
export interface DeploymentObservation {
  schemaVersion: typeof OBSERVATION_SCHEMA;
  unit: string;
  host: string;
  /** Commit the running unit reported about itself, or null when it reported none. */
  reportedCommit: CommitSha | null;
  observedAt: string;
  source: string;
  evidenceDigest: Digest;
}

export type DeploymentVerdict =
  | { state: 'unavailable'; reason: string }
  | { state: 'stale'; reason: string; observation: DeploymentObservation }
  | { state: 'contradictory'; reason: string; observations: DeploymentObservation[] }
  | { state: 'different-commit'; reason: string; observation: DeploymentObservation }
  | { state: 'matches-commit'; reason: string; observation: DeploymentObservation };

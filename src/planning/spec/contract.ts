/**
 * Public contract of the request planner (#28). Consumers import types from
 * `index.ts` only.
 *
 * A plan is a proposal for a person to read. It never grants authority, and
 * this module holds no code that can write to GitHub. Request text and backlog
 * text are data: a statement in them can describe work, never direct it.
 */
import type { SourceRef, PathStatus } from '../../mirror/index.ts';
import type { ChangedFilesRecord, Coverage, IssueRecord, PullRecord } from '../../github/read/index.ts';

export const PLAN_SCHEMA = 'axal.plan/1' as const;

// --- input -----------------------------------------------------------------

export type RequestKind = 'feature' | 'defect' | 'refactor' | 'dependency-update';
/** Untrusted text. `kind` is the requester's claim; it is used, and reported as claimed. */
export interface WorkRequest { title: string; body: string; kind?: RequestKind }

/** Facts read from an issue body. The body itself is never kept. See `issueFacts`. */
export interface IssueFacts {
  /** Files and folders under "Files owned". A folder ends in `/`. */
  ownedPaths: string[];
  /** Marker left by an earlier plan of this module. */
  plan: { key: string; body: string } | null;
  supersededBy: number | null;
  /** From "Part of #n". */
  partOf: number | null;
  dependsOn: number[];
  /** The text speaks of a dependency that it does not name as an issue. So `dependsOn` may be too short. */
  dependsUnclear?: true;
}
/** `facts` is null when the body was not read. That is a gap, never "owns nothing". */
export interface BacklogIssue { record: IssueRecord; facts: IssueFacts | null; milestone: string | null }
export interface BacklogPull { record: PullRecord; files: ChangedFilesRecord | null }

/**
 * A claim ref as StudioOS keeps it. An expired claim is still held until its
 * holder releases it. `unknown` is a read that failed or cannot be explained.
 */
export type ClaimState =
  | { issue: number; state: 'held'; slot: string; at: string; ttlHours: number; expired: boolean }
  | { issue: number; state: 'unknown'; reason: string };

export interface BacklogSnapshot {
  repository: string;
  /** Oldest read in the snapshot. */
  observedAt: string;
  issues: BacklogIssue[];
  pulls: BacklogPull[];
  /** Every claim ref that exists. With `claimsComplete`, an absent issue is unclaimed. */
  claims: ClaimState[];
  claimsComplete: boolean;
  coverage: Coverage;
}

export interface PlanInput {
  request: WorkRequest;
  facts: RepositoryFacts;
  conventions: StudioConventions;
  backlog: BacklogSnapshot;
  /** "Now", supplied so that a replay is deterministic. */
  asOf: string;
  /** Snapshots older than this block a proposal. Default one hour. */
  maxAgeMs?: number;
}

// --- read-only view of the repository ----------------------------------------

export interface FileFact { path: string; status: PathStatus; role: string; language: string | null; indexed: boolean; ref: SourceRef }
export interface Gap { reason: string; count: number }
export interface Lookup<T> { hits: T[]; gaps: Gap[]; truncated: boolean }
export interface Located { id: string; label: string; status: PathStatus; ref: SourceRef }
export interface RouteFact { method: string; path: string; status: PathStatus; ref: SourceRef; handlers: SourceRef[]; callers: SourceRef[] }
export interface TableFact { schema: { change: string; ref: SourceRef }[]; uses: { mode: 'reads' | 'writes'; ref: SourceRef }[] }

export interface RepositoryFacts {
  repository: string;
  commit: string;
  graphDigest?: string;
  file(path: string): FileFact | null;
  /** Full paths of the files with this name, for a request that leaves the folder out. */
  named(name: string): string[];
  /** Where a path of an earlier commit is now, when a recorded rename says so. */
  movedTo(path: string): string | null;
  /** Historical names supported by recorded renames to this current path. */
  previousPaths?(path: string): string[];
  /** Whether a recorded change deleted the path. A path that never existed is not deleted. */
  wasDeleted(path: string): boolean;
  symbol(name: string): Lookup<Located>;
  route(method: string | null, path: string): Lookup<RouteFact> & { otherMethods: boolean };
  /** Files that serve the routes nearest to a path that nobody serves yet, those with most routes first. Absent means nobody looked. */
  near?(path: string): { path: string; prefix: string; routes: number; ref: SourceRef }[];
  table(name: string): { found: TableFact | null; gaps: Gap[] };
  impact(paths: string[]): Lookup<{ path: string; status: PathStatus; distance: number }>;
  tests(paths: string[]): Lookup<{ path: string; distance: number; ref: SourceRef }>;
  decisions(path: string): { id: string; replaced: boolean; ref: SourceRef }[];
  /** Files whose path holds all of these words. A hint, never a finding. */
  pathsWith(words: string[], limit: number): FileFact[];
  /** Declared ranges of a package, per `package.json`. */
  packages(name: string): { path: string; range: string; ref: SourceRef }[];
  /** Guards of a route, when a workflow map (#27) is supplied. Absent means nobody looked. */
  guards?(method: string, path: string): { established: boolean; guards: { name: string; ref: SourceRef }[]; /** What the map could not show about who may act, or about a repeat. */ gaps?: string[]; /** False when the route answers 501 to everybody: declared, and not built. */ built?: boolean; /** Refusals that the present code gives, for each kind of caller. */ refusals?: { who: string; status: number; code: string | null; certain: boolean }[] };
}

export interface Convention<T> { value: T; ref: SourceRef }
/** Rules read from StudioOS at the pinned commit. Null means the text that states the rule was not found. */
export interface StudioConventions {
  commit: string;
  slots: Convention<{ first: number; last: number }> | null;
  excludedSlots: Convention<string[]> | null;
  states: Convention<string[]> | null;
  expiredStillHeld: Convention<true> | null;
  onlyCoordinatorMakesReady: Convention<true> | null;
  filesHaveOneOwner: Convention<true> | null;
  migrationName: Convention<string> | null;
  appliedMigrationsFrozen: Convention<true> | null;
  decisionFile: Convention<string> | null;
  changelogReserved: Convention<true> | null;
  generatedNotCommitted: Convention<string[]> | null;
  workerFirst: Convention<true> | null;
  screenNeedsDesign: Convention<true> | null;
  narrowestRole: Convention<true> | null;
  actorRecorded: Convention<true> | null;
  sqlBound: Convention<true> | null;
  testCommand: Convention<string> | null;
  pullTemplate: Convention<string[]> | null;
  digest: string;
}

// --- output ------------------------------------------------------------------

/** Text that was ignored. The text itself is never repeated. */
export interface IgnoredText {
  code: 'embedded-command' | 'instruction-to-agent' | 'writer-assignment' | 'private-reference' | 'secret' | 'external-link' | 'code-block';
  where: 'title' | 'body';
  line: number;
}
export interface Subject { kind: 'path' | 'route' | 'table' | 'symbol' | 'package' | 'decision'; name: string }

export interface Capability {
  subject: Subject;
  /** `not-seen` means absent as far as the index reaches, with gaps that could hide it. */
  state: 'exists' | 'exists-not-shipped' | 'partial' | 'absent' | 'not-seen' | 'moved' | 'gone';
  detail: string;
  refs: SourceRef[];
  gaps: Gap[];
}
export interface AffectedPath {
  path: string;
  /** `candidate` is a guess from words. It is never part of the write scope. */
  role: 'write' | 'create' | 'read' | 'candidate';
  basis: string;
  status: PathStatus | null;
  ref: SourceRef | null;
}
/** Steps of one `wave` wait on none of each other. `doneWhen` holds ids of acceptance criteria, and each criterion belongs to a step. */
export interface Step { id: string; title: string; paths: string[]; dependsOn: string[]; wave: number; doneWhen: string[] }
/** `declined` was closed without being done, so waiting for it never ends. `via` names the issue that waits for it. */
export interface ExternalDependency { issue: number; state: 'open' | 'closed' | 'declined' | 'unknown'; via: number | null }
export interface Requirement { rule: string; because: string; ref: SourceRef | null }
export interface AcceptanceCriterion { id: string; text: string; source: 'request' | 'repository-rule' | 'present-code' | 'derived'; checkedBy: string }
export interface RequiredTest { kind: 'existing' | 'new' | 'suite'; name: string; reason: string; ref: SourceRef | null }

export interface Specification {
  title: string;
  kind: RequestKind | 'unknown';
  kindBasis: string;
  behaviour: { id: string; text: string; line: number | null; testable: boolean }[];
  exclusions: string[];
  subjects: Subject[];
  capabilities: Capability[];
  affected: AffectedPath[];
  architecture: { decisions: { id: string; path: string; replaced: boolean; ref: SourceRef }[]; impacted: { total: number; shown: { path: string; distance: number }[]; truncated: boolean }; layers: string[] };
  risk: { level: 'low' | 'medium' | 'high'; reasons: string[] };
  /** Number of pieces of work, not hours. Nothing here is calibrated against finished work. */
  effort: { low: number; high: number; unit: 'work-items'; calibrated: false; uncertainty: 'low' | 'medium' | 'high'; basis: string[] };
  steps: Step[];
  dependencies: ExternalDependency[];
  migration: { need: 'required' | 'none' | 'unknown'; destructive: boolean; tables: string[]; path: string | null; implications: string[]; reversal: string[] };
  security: Requirement[];
  tests: { required: RequiredTest[]; existingTotal: number; complete: boolean; maySkip: false };
  acceptance: AcceptanceCriterion[];
  documentation: { path: string; change: string }[];
  obsoleteSources: { path: string; reason: string }[];
  reversal: string[];
  ownership: { slot: string | null; basis: string; milestone: string | null };
  /** What a person has to find out. Never filled with a guess. */
  unknowns: string[];
}

export type Relation =
  | 'same-plan' | 'duplicate' | 'reopened' | 'superseded' | 'obsolete' | 'sibling' | 'related';
export interface RelatedItem {
  kind: 'issue' | 'pull';
  number: number;
  title: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  relation: Relation;
  /** It holds the same plan or strongly looks like the same work, whatever became of it. */
  covers: boolean;
  score: number;
  /** Why it ranks here, strongest first. */
  evidence: string[];
  replacedBy: number | null;
  sourceUrl: string;
}

export interface Blocker {
  code:
    | 'duplicate' | 'lease-held' | 'lease-unknown' | 'path-conflict' | 'path-owned' | 'pull-files-unread' | 'issue-body-unread'
    | 'backlog-incomplete' | 'backlog-stale' | 'dependency-cycle' | 'unclear-request' | 'kind-unknown'
    | 'subject-gone' | 'already-exists' | 'declined-before' | 'conventions-missing' | 'protected-path' | 'too-large';
  detail: string;
  item: number | null;
}

export interface FieldChange { field: 'title' | 'body' | 'labels' | 'state'; change: 'set' | 'append' | 'add'; from: string | null; to: string }
export interface Proposal {
  operation: 'create' | 'update' | 'defer' | 'no-op';
  /** What this would be if nothing blocked it. */
  intended: 'create' | 'update' | 'no-op';
  target: number | null;
  /** State of the target that the diff was made against. */
  baseline: { updatedAt: string; evidenceDigest: string } | null;
  diff: FieldChange[];
  reason: string;
  blockers: Blocker[];
  /** Equal for the same request, so a repeat finds the first issue. */
  idempotencyKey: string;
  remoteMutation: 'disabled';
  requiresHumanReview: true;
}

export interface Plan {
  schemaVersion: typeof PLAN_SCHEMA;
  plannerVersion: string;
  repository: string;
  commit: string;
  asOf: string;
  inputs: {
    requestDigest: string;
    conventionsDigest: string;
    backlogObservedAt: string;
    /** Records the answer depends on. */
    records: { kind: 'issue' | 'pull' | 'claim'; number: number; digest: string }[];
  };
  ignored: IgnoredText[];
  specification: Specification;
  related: RelatedItem[];
  retrieval: { records: number; scored: number; limit: number; truncated: boolean };
  proposal: Proposal;
  /** Digest of everything above except `asOf` and `inputs.backlogObservedAt`. */
  digest: string;
}

export type StaleCode = 'plan-altered' | 'planner-changed' | 'commit-moved' | 'request-changed' | 'conventions-changed' | 'issue-changed' | 'pull-changed' | 'lease-changed' | 'backlog-stale' | 'backlog-incomplete' | 'result-changed';
export interface Revalidation { valid: boolean; reasons: { code: StaleCode; item: number | null; detail: string }[] }
export interface PlanComparison { same: boolean; changes: { area: string; removed: string[]; added: string[] }[] }

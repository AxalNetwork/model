/**
 * Public contract of workflow traces (#27). Consumers import types from here only.
 *
 * A trace is read from source text at one commit. It never says that code ran,
 * that a user exists or that access was granted. A guard is recorded only with
 * the place that refuses and the condition that leads there. Text about an
 * agent, a role description or a prompt is never evidence of a permission.
 */
import type { CommitSha, Digest, PathStatus, SourceRef } from '../../mirror/index.ts';

export const WORKFLOW_SCHEMA = 'axal.workflow-trace/3' as const;

export type GuardKind = 'authentication' | 'authorization' | 'plan' | 'validation' | 'state' | 'rate' | 'availability';
/** What an authorization guard reads. Each one is proven by its own source reference. */
export type AuthorityBasis = 'role' | 'project' | 'person' | 'sponsor' | 'support-session' | 'feature-flag';

export interface Guard {
  id: string;
  kind: GuardKind;
  status: number;
  code: string | null;
  condition: string | null;
  /** Authority facts found in the condition or in the functions that decide it. Empty means unclassified, not unguarded. */
  basis: { kind: AuthorityBasis; detail: string; ref: SourceRef }[];
  /** Roles that the route names when it calls the check, as in `requireRole(c, 'founder')`. The check itself may let others pass, such as an admin; `basis` shows that. Absent when the callers name none or differ. */
  allows?: string[];
  /** Functions whose result decides, nearest first. */
  decidedBy: string[];
  /** Functions and constants the decision rests on, as ids of `inputs`. A route handler is not listed: its own condition is compared instead. */
  restsOn: string[];
  /** Function that holds the refusal. */
  in: string;
  phase: 'middleware' | 'handler';
  /** `answered`: the refusal is what the caller gets. `caught`: an outer `catch` can change the answer. `assumed`: the callers' use of it could not be followed. */
  reaches: 'answered' | 'caught' | 'assumed';
  /** Only beside `caught`: every such `catch` ends the request, so nothing after the refusal runs. Which status the caller sees is not certain. */
  stops?: true;
  /** Whether it comes before the first write on the way through the handler. Null when there is no write. */
  beforeFirstWrite: boolean | null;
  /** It only runs in some branch of its caller, so a request can pass without it. */
  conditional: boolean;
  /** What the caller sends decides whether the check runs, as in `if (body.strict && !allowed)`. Absent when that was not found. */
  avoidable?: true;
  ref: SourceRef;
  /** Calls from the handler to this function. Empty for the handler itself. */
  chain: SourceRef[];
}

/** A place where a handler or a middleware answers, or passes the request on, before its end and without refusing. */
export interface Exit {
  id: string;
  in: string;
  phase: 'middleware' | 'handler';
  condition: string;
  /** 200 to 399 when the source shows it. */
  status: number | null;
  /** The request goes on to the next step, as with `return next()`. */
  passes: boolean;
  /** Sign-in, authorization and plan guards that a request leaving here does not reach, as guard ids. */
  skips: string[];
  /** Null when there is no write. */
  beforeFirstWrite: boolean | null;
  ref: SourceRef;
}

/**
 * How much of the access decision the source shows. `shown`: a refusal that every request meets, waited for and not
 * swallowed. `partial`: only refusals that some requests can miss, or whose reason was not found. `not-shown`: none was
 * found, which does not mean that the route is open.
 */
export interface Access {
  authentication: 'shown' | 'partial' | 'not-shown';
  authorization: 'shown' | 'partial' | 'not-shown';
  /** What the shown authorization guards compare. */
  basis: AuthorityBasis[];
  /** Why the answer may be incomplete. A reader must settle each of them. */
  limits: string[];
}

export interface Effect {
  id: string;
  kind: 'read' | 'write' | 'binding' | 'external' | 'notification';
  op: 'select' | 'insert' | 'update' | 'delete' | 'use' | 'request';
  /** Table, binding or host. Null when it is computed. */
  target: string | null;
  in: string;
  phase: 'middleware' | 'handler';
  /** For a write: columns set, and columns that choose the rows. */
  set: string[];
  where: string[];
  /** A duplicate row does not fail. */
  conflict: 'ignore' | 'update' | 'replace' | null;
  /** Part of the statement is built at run time. */
  partial: boolean;
  conditional: boolean;
  /** Why it counts as a notification. */
  basis: string | null;
  ref: SourceRef;
  chain: SourceRef[];
}

/** A row whose state the workflow changes. */
export interface Transition {
  table: string;
  phase: 'middleware' | 'handler';
  op: 'insert' | 'update' | 'delete';
  columns: string[];
  /** The statement changes a row only while other columns hold expected values. */
  compareAndSet: string[];
  /** Columns that tie the row to a person, a project or a sponsor. */
  scopedBy: string[];
  effect: string;
}

export interface Idempotency {
  /** `proven`: the handler takes a replay key and a unique key covers its column. `one-row`: no replay key was found, and a unique key allows one row for each person and record, so a repeat cannot add that row again; its other effects may repeat. `internal`: only steps inside, such as a queue or a budget, are keyed, so a repeated request may still act twice. `unproven`: a replay column is read, and no key covers it. `none-found`: nothing was found in the part that was followed. */
  status: 'proven' | 'one-row' | 'internal' | 'unproven' | 'none-found';
  keys: { table: string; columns: string[]; ref: SourceRef; readAt: SourceRef | null }[];
}

export type WorkflowEdgeKind = 'renders' | 'requests' | 'mounts' | 'passes' | 'guards' | 'calls' | 'reads' | 'writes' | 'uses' | 'notifies' | 'sends' | 'tests';
export interface WorkflowEdge { kind: WorkflowEdgeKind; from: string; to: string | null; resolution: 'resolved' | 'unknown'; reason: string | null; ref: SourceRef }

export interface Unknown { what: string; count: number; examples: SourceRef[] }

export interface WorkflowTrace {
  schemaVersion: typeof WORKFLOW_SCHEMA;
  repository: string;
  commit: CommitSha;
  graphDigest: Digest;
  entry: { method: string; path: string };
  route: { id: string; path: string; status: PathStatus; ref: SourceRef };
  /** Symbols that send the request, then what renders or calls them, nearest first. */
  frontend: { symbol: string; distance: number; ref: SourceRef }[];
  middleware: { target: string | null; pattern: string | null; text: string; applies: 'always' | 'maybe'; ref: SourceRef }[];
  guards: Guard[];
  exits: Exit[];
  access: Access;
  effects: Effect[];
  transitions: Transition[];
  idempotency: Idempotency;
  edges: WorkflowEdge[];
  tests: { path: string; relation: 'direct' | 'transitive'; ref: SourceRef }[];
  /** What was not followed, and could change the answer. */
  unknowns: Unknown[];
  /** `complete` only when nothing is unknown. */
  completeness: 'complete' | 'partial';
  /** What the answer was read from. A change to any of them makes the trace stale. */
  inputs: { kind: 'route' | 'function' | 'constant' | 'schema' | 'test'; id: string; digest: Digest }[];
  digest: Digest;
}

export interface StaleInput { kind: WorkflowTrace['inputs'][number]['kind'] | 'commit'; id: string; change: 'changed' | 'removed' | 'added' }
export interface TraceDiff { from: Digest; to: Digest; equal: boolean; guards: Change[]; effects: Change[]; middleware: Change[]; frontend: Change[]; tests: Change[]; exits: Change[]; /** A guard that went away or lost its place before the first write. */ weakened: string[]; /** Guards that are still there, while something that decides them changed. A person must read these: the tool cannot tell stricter from looser. */ review: string[] }
export interface Change { change: 'added' | 'removed' | 'changed'; what: string }

export type Actor = 'anonymous' | 'signed-in' | 'wrong-role' | 'other-project' | 'other-person' | 'no-sponsor' | 'support-session' | 'permitted';
/** A test to write, derived from one guard. It states what the source says and is not proof that the service does it. */
export interface ContractCase {
  id: string;
  name: string;
  actor: Actor;
  request: { method: string; path: string };
  expect: { status: number | 'success'; code: string | null; noWriteTo: string[] };
  /** The guard that must refuse, or null for the permitted case. */
  guard: string | null;
  /** False when an outer `catch` can change the answer, so the status must be seen before it is relied on. */
  certain: boolean;
  ref: SourceRef;
}
export interface ContractCases {
  cases: ContractCase[];
  /** Guards no case was made for, with the reason. Never treat these as covered. */
  without: { guard: string; reason: string }[];
}
export interface TraceCheck {
  /** `current`: same commit and inputs. `unchanged`: another commit, and nothing the trace was read from changed. `stale`: read it again. */
  status: 'current' | 'unchanged' | 'stale';
  commit: CommitSha;
  changes: StaleInput[];
}

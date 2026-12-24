/**
 * Public contract of the code graph (#8). Consumers import types from here only.
 *
 * Every node and edge carries a `SourceRef` at one full commit. An edge the
 * indexer could not resolve is a row with `resolution: 'unresolved'` and a
 * reason, never a guess and never a silent omission. An edge is a static fact
 * about source text: it does not say the code runs or receives traffic.
 */
import type { CommitSha, Digest, PathStatus, SourceRef } from '../mirror/contract.ts';

export const GRAPH_SCHEMA = 'axal.graph/1' as const;

export type SymbolKind =
  | 'function' | 'class' | 'method' | 'property' | 'interface' | 'type' | 'enum'
  | 'variable' | 'namespace' | 'table' | 'column' | 'index' | 'trigger' | 'view'
  | 'route' | 'binding' | 'workflow' | 'migration' | 'decision' | 'test' | 'tool' | 'job'
  | 'router'; // a router created inside a function, which has no name outside it

export interface SymbolNode {
  /** Stable for one commit: `path#qualifiedName` plus `~n` for the nth repeat in a file. */
  id: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  /** Status of the file that defines it, so a dev-only hit cannot pass as production. */
  status: PathStatus;
  ref: SourceRef;
}

export type EdgeKind =
  | 'imports' // file -> file or package
  | 'exports' // file -> symbol it (re-)exports under a name
  | 'calls' // symbol -> symbol
  | 'references' // symbol -> symbol, use other than a call
  | 'extends' // class/interface -> class/interface
  | 'mounts' // Hono app/router -> router at a path
  | 'handles' // route -> handler symbol
  | 'requests' // frontend symbol -> route
  | 'binds' // Worker configuration -> binding, or binding -> implementing class
  | 'uses-binding' // symbol -> binding
  | 'creates' | 'alters' | 'drops' // migration -> table, index, view or trigger
  | 'reads' | 'writes' // symbol -> table, from SQL text in code
  | 'registers' // module -> agent or MCP tool, or generated registry -> module
  | 'tests' // test file -> file under test
  | 'decides' // decision -> path it names
  | 'cites' // file -> decision
  | 'supersedes' // decision -> decision it replaces, amends or reverses, in whole or in part
  | 'runs'; // CI job -> script path

export interface GraphEdge {
  kind: EdgeKind;
  from: string;
  /** Target id. Null when unresolved. */
  to: string | null;
  /** The text the source uses for the target: specifier, callee, URL pattern, table name. */
  label: string;
  resolution: 'resolved' | 'external' | 'unresolved';
  /** Why it is unresolved, or which convention resolved it. Null for a direct syntactic match. */
  reason: string | null;
  ref: SourceRef;
}

export interface GraphInfo {
  schemaVersion: typeof GRAPH_SCHEMA;
  repository: string;
  commit: CommitSha;
  manifestDigest: Digest;
  indexerVersion: string;
  /** Digest of every row in canonical order. Equal inputs give equal digests on any host. */
  digest: Digest;
}

/** Every answer names its commit and says what it could not see. */
export interface QueryResult<T> {
  schemaVersion: typeof GRAPH_SCHEMA;
  repository: string;
  commit: CommitSha;
  /** `found`, or `not-found` for "the index is complete and has none", or `ambiguous`. */
  outcome: 'found' | 'not-found' | 'ambiguous';
  results: T[];
  /** Unresolved edges and excluded files that could hide a further result. */
  gaps: { reason: string; count: number; examples: SourceRef[] }[];
  truncated: boolean;
}

export interface ImpactedFile {
  path: string;
  status: PathStatus;
  /** Number of edges between the change and this file. 0 is the changed file. */
  distance: number;
  /** One shortest chain, changed file first. Each step cites the edge that carried it. */
  via: { path: string; edge: EdgeKind; ref: SourceRef }[];
}

export interface ApplicableTest {
  path: string;
  /** `direct` imports or reads the changed file; `transitive` reaches it through others. */
  relation: 'direct' | 'transitive';
  distance: number;
  ref: SourceRef;
}

export interface SymbolQuery { name: string; path?: string; kind?: SymbolKind; includeNonProduction?: boolean; limit?: number }

export interface GraphQueries {
  info(): GraphInfo;
  definition(q: SymbolQuery): QueryResult<SymbolNode>;
  /** Uses of a symbol id, calls included. */
  references(symbolId: string, limit?: number): QueryResult<GraphEdge>;
  callers(symbolId: string, limit?: number): QueryResult<GraphEdge>;
  impactedFiles(paths: string[], maxDistance?: number): QueryResult<ImpactedFile>;
  applicableTests(paths: string[], maxDistance?: number): QueryResult<ApplicableTest>;
  /** Decisions that name the path, and decisions the path cites. */
  decisions(path: string): QueryResult<GraphEdge>;
  /** The migrations that create, alter or drop a table, oldest first, then the code that reads or writes it. */
  tableHistory(table: string): QueryResult<GraphEdge>;
  /** Routes a method and path could reach, with the frontend callers of each. */
  route(method: string, path: string): QueryResult<{ route: SymbolNode; mounts: GraphEdge[]; handlers: GraphEdge[]; callers: GraphEdge[] }>;
}

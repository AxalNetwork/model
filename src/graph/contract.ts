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
  | 'page' // a path of the browser app
  | 'middleware' // an inline function given to `use`, named by its file and pattern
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
  | 'handles' // route -> handler symbol, or page -> component it renders
  | 'requests' // frontend symbol -> route
  | 'binds' // Worker configuration -> binding, binding -> implementing class, or queue producer -> its consumer
  | 'uses-binding' // symbol -> binding
  | 'creates' | 'alters' | 'drops' // migration -> table, index, view or trigger
  | 'reads' | 'writes' // symbol -> table, from SQL text in code
  | 'registers' // module -> agent or MCP tool, or generated registry -> module
  | 'tests' // test file -> file under test
  | 'decides' // decision -> path it names
  | 'cites' // file -> decision
  | 'supersedes' // decision -> decision it replaces, amends or reverses, in whole or in part
  | 'runs' // CI job -> script path, or a workflow or action of this repository
  | 'needs' // CI job -> job that must finish first, or workflow -> workflow it runs after
  | 'deploys' // CI job or npm script -> Worker configuration it publishes. Dry runs are left out
  | 'foreign-key' // table -> table, as one DDL statement declares it
  | 'unique' // table -> itself, the columns one row may hold once
  | 'requires'; // tool -> `scope:<name>`, `plan:<name>`, `access:<level>` or `grant:<what>` it declares. Page -> `ui-role:<name>` or `ui-check:<function>`, which only decide what the browser shows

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
  /** One shortest chain, from the file after the changed one to the test. Empty when the test itself changed. */
  via: ImpactedFile['via'];
}
/** One place that uses a symbol, with what the file is. */
export interface SymbolUse { from: string; path: string; kind: EdgeKind; test: boolean; ref: SourceRef }

/** One middleware that runs before a route's own handlers, in order. */
export interface MiddlewareUse {
  /** The full path pattern, or null when it is only known at run time. */
  pattern: string | null;
  /** The call as written, shortened: `requireTier('studio')`. */
  text: string;
  /** The function, or null when it could not be resolved. */
  target: string | null;
  /** `always` covers every path of the route; `maybe` covers some values of a parameter, or has an unknown pattern. */
  applies: 'always' | 'maybe';
  ref: SourceRef;
}
export interface EndpointView { app: string; method: string; path: string; route: string; seq: number }
export interface RouteView { route: SymbolNode; path: string; mounts: GraphEdge[]; middleware: MiddlewareUse[]; handlers: GraphEdge[]; callers: GraphEdge[] }
export interface ToolView { tool: SymbolNode; registeredBy: GraphEdge[]; requires: GraphEdge[]; calls: GraphEdge[] }

/** `requires` is what the browser checks before it shows the page. It protects nothing: the server's own checks decide. */
export interface PageView { page: SymbolNode; path: string; renders: GraphEdge[]; requires: GraphEdge[] }

export interface SymbolQuery { name: string; path?: string; kind?: SymbolKind; includeNonProduction?: boolean; limit?: number }

export interface GraphQueries {
  info(): GraphInfo;
  definition(q: SymbolQuery): QueryResult<SymbolNode>;
  /** Uses of a symbol id, calls included. */
  references(symbolId: string, limit?: number): QueryResult<GraphEdge>;
  callers(symbolId: string, limit?: number): QueryResult<GraphEdge>;
  impactedFiles(paths: string[], maxDistance?: number): QueryResult<ImpactedFile>;
  applicableTests(paths: string[], maxDistance?: number): QueryResult<ApplicableTest>;
  /** Paths of every test file. */
  testFiles(): QueryResult<string>;
  /** Everything that uses a symbol or `table:<name>` in code, tests included, by path and place. */
  usersOf(id: string, limit?: number): QueryResult<SymbolUse>;
  /** Every edge that a file states, in the order of the file. */
  edgesOf(path: string): GraphEdge[];
  /** Every edge of a kind whose target is not known, outside tests. */
  unresolved(kind: EdgeKind): GraphEdge[];
  /** Tables, indexes, views and triggers that a file creates, alters or drops, as edges to `table:<name>`. */
  schemaOf(path: string): GraphEdge[];
  /** Decisions that name the path, and decisions the path cites. */
  decisions(path: string): QueryResult<GraphEdge>;
  /** The migrations that create, alter or drop a table, oldest first, then the code that reads or writes it. */
  tableHistory(table: string): QueryResult<GraphEdge>;
  /** Routes a method and path could reach, with the frontend callers of each. */
  route(method: string, path: string): QueryResult<RouteView>;
  /** Everything one symbol does, in source order. */
  outgoing(symbolId: string, kinds?: EdgeKind[], limit?: number): QueryResult<GraphEdge>;
  /** Endpoints of non-test apps whose path starts with `prefix`, in registration order. */
  endpoints(prefix?: string, limit?: number): QueryResult<EndpointView>;
  /** Foreign keys from and to a table and its unique keys, one edge per declaration in the DDL. */
  tableKeys(table: string): QueryResult<GraphEdge>;
  /** Agent and MCP tools by name, with what each one declares it requires. All of them without a name. */
  tools(name?: string): QueryResult<ToolView>;
  /** Pages of the browser app, by path pattern. All of them without a path. */
  pages(path?: string, limit?: number): QueryResult<PageView>;
  /** CI jobs and scripts that publish a Worker, by the path of its configuration. */
  deployments(config?: string): QueryResult<GraphEdge>;
}

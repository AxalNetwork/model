/** Read queries over one graph generation. Every answer names its commit and what could hide a further result. */
import { AxalError, openDatabase, type Clock, type Database } from '#shared';
import type { SourceRef } from '../mirror/index.ts';
import { SOURCE_REF_SCHEMA } from '../mirror/index.ts';
import { matchPath, PathIndex, type Applied } from './compose.ts';
import { GRAPH_SCHEMA, type ApplicableTest, type EdgeKind, type EndpointView, type GraphEdge, type MiddlewareUse, type PageView, type RouteView, type ToolView, type GraphInfo, type GraphQueries, type ImpactedFile, type QueryResult, type SymbolNode, type SymbolUse, type SymbolQuery } from './contract.ts';
import { EDGE_KINDS, EDGE_SELECT, edgeRow, type EdgeRow } from './store.ts';

const k = (...kinds: EdgeKind[]): string => kinds.map((kind) => EDGE_KINDS.indexOf(kind)).join(',');
const DEFAULT_LIMIT = 500;
type Gap = QueryResult<never>['gaps'][number];
/** One file that uses another, and the first place where it does. */
interface FileHit { path: number; kind: EdgeKind; span: EdgeRow['span']; at: string }
interface FileFact { path: string; status: ImpactedFile['status']; role: string; dynamicCalls: number }

export class Graph implements GraphQueries {
  private readonly db: Database;
  private readonly header: GraphInfo;
  constructor(path: string, clock: Clock) {
    this.db = openDatabase(path, { clock, readOnly: true });
    this.header = Object.fromEntries(this.db.all('SELECT key, value FROM info').map((row) => [row['key'], row['value']])) as unknown as GraphInfo;
    if (this.header.schemaVersion !== GRAPH_SCHEMA) { this.db.close(); throw new AxalError('GRAPH_SCHEMA_UNSUPPORTED', String(this.header.schemaVersion)); }
    if (!this.db.all('PRAGMA table_info(endpoints)').some((column) => column['name'] === 'middleware')) { this.db.close(); throw new AxalError('GRAPH_SCHEMA_UNSUPPORTED', `${this.header.indexerVersion} stored no middleware; build the graph again`); }
  }
  close(): void { this.db.close(); }
  info(): GraphInfo { return { ...this.header }; }
  /** Callers that hold a commit pass it here first. A graph never answers for another commit. */
  at(commit: string): this {
    if (commit !== this.header.commit) throw new AxalError('GRAPH_COMMIT_MISMATCH', `this graph holds ${this.header.commit}`);
    return this;
  }

  // --- helpers -----------------------------------------------------------

  private id(text: string): number | null { const row = this.db.get('SELECT id FROM names WHERE text = ?', [text]); return row ? Number(row['id']) : null; }
  private readonly blobs = new Map<string, string>();
  private blob(path: string): string {
    let blob = this.blobs.get(path);
    if (blob === undefined) this.blobs.set(path, blob = (this.db.get('SELECT f.blob FROM files f JOIN names n ON n.id = f.path WHERE n.text = ?', [path])?.['blob'] as string | undefined) ?? '');
    return blob;
  }
  private ref(path: string, span: EdgeRow['span']): SourceRef {
    return { schemaVersion: SOURCE_REF_SCHEMA, repository: this.header.repository, commit: this.header.commit, path, blob: this.blob(path), startLine: span[0], endLine: span[1], startByte: span[2], endByte: span[3] };
  }
  private edge(row: Record<string, unknown>): GraphEdge {
    const { path, span, ...edge } = edgeRow(row);
    return { kind: edge.kind, from: edge.from, to: edge.to, label: edge.label, resolution: edge.resolution, reason: edge.reason, ref: this.ref(path, span) };
  }
  private edges(where: string, params: (string | number)[], limit = DEFAULT_LIMIT): GraphEdge[] {
    return this.db.all(`${EDGE_SELECT} WHERE ${where} ORDER BY p.text, e.b1, e.kind, d.text LIMIT ?`, [...params, limit + 1]).map((row) => this.edge(row));
  }
  private node(row: Record<string, unknown>): SymbolNode {
    const path = row['path'] as string;
    const q = row['q'] as string;
    return { id: `${path}#${q}`, name: row['name'] as string, qualifiedName: q, kind: row['kind'] as SymbolNode['kind'], exported: Boolean(row['exported']), status: row['status'] as SymbolNode['status'],
      ref: this.ref(path, [Number(row['l1']), Number(row['l2']), Number(row['b1']), Number(row['b2'])]) };
  }
  private result<T>(results: T[], limit: number, gaps: Gap[], outcome?: QueryResult<T>['outcome']): QueryResult<T> {
    const truncated = results.length > limit;
    return { schemaVersion: GRAPH_SCHEMA, repository: this.header.repository, commit: this.header.commit, outcome: outcome ?? (results.length ? 'found' : 'not-found'), results: truncated ? results.slice(0, limit) : results, gaps, truncated };
  }
  /** The graph never changes, so its unresolved edges are read once. A scan of all edges for each question would take most of the time of a trace. */
  private lost: { kind: EdgeKind; label: string; reason: string; tests: boolean; row: Record<string, unknown> }[] | null = null;
  private unresolvedEdges(): NonNullable<Graph['lost']> {
    return this.lost ??= this.db.all(`${EDGE_SELECT.replace('SELECT ', "SELECT (SELECT role FROM files WHERE path = e.path) = 'test' AS testing, ")} WHERE e.resolution = 2 ORDER BY p.text, e.b1, e.kind, d.text`)
      .map((row) => { const { kind, label, reason } = edgeRow(row); return { kind, label, reason: reason ?? '', tests: row['testing'] === 1, row }; });
  }
  /** Every edge of a kind whose target is not known, outside tests. */
  unresolved(kind: EdgeKind): GraphEdge[] { return this.unresolvedEdges().filter((edge) => edge.kind === kind && !edge.tests).map((edge) => this.edge(edge.row)); }
  /** Unresolved edges outside tests whose text could be the thing that was asked for. */
  private gaps(kinds: string, label: string | null, tests = false): Gap[] {
    const wanted = new Set(kinds.split(',').map((kind) => EDGE_KINDS[Number(kind)]!));
    const found = new Map<string, { count: number; rows: Record<string, unknown>[] }>();
    for (const edge of this.unresolvedEdges()) {
      if (!wanted.has(edge.kind) || (edge.tests && !tests) || (label !== null && edge.label !== label && !edge.label.endsWith(`.${label}`))) continue;
      const known = found.get(edge.reason) ?? { count: 0, rows: [] };
      known.count += 1;
      if (known.rows.length < 3) known.rows.push(edge.row);
      found.set(edge.reason, known);
    }
    return [...found].map(([reason, { count, rows }]) => ({ reason, count, examples: rows.map((row) => this.edge(row).ref) })).sort((x, y) => y.count - x.count || (x.reason < y.reason ? -1 : 1));
  }
  private sourceGaps: { excluded: number; broken: number } | null = null;
  /** Files that every traversal lacks. They are the same for each question, so they are counted once. */
  private missing(): NonNullable<Graph['sourceGaps']> {
    if (this.sourceGaps) return this.sourceGaps;
    const row = this.db.get("SELECT count(*) AS n FROM files WHERE exclusion IS NOT NULL AND status IN ('production', 'staged', 'unknown') AND language IN ('typescript', 'tsx', 'javascript', 'jsx', 'python', 'sql')")!;
    const broken = this.db.get("SELECT count(*) AS n FROM files WHERE problems LIKE '%\"syntax-error\"%' OR problems LIKE '%\"parser-unavailable\"%' OR problems LIKE '%\"too-deep\"%'")!;
    return this.sourceGaps = { excluded: Number(row['n']), broken: Number(broken['n']) };
  }
  private excluded(): Gap[] {
    const { excluded } = this.missing();
    return excluded ? [{ reason: 'source files excluded from the index', count: excluded, examples: [] }] : [];
  }
  private facts: Map<number, FileFact> | null = null;
  /** What a traversal asks of each file it reaches, read once. */
  private file(id: number): FileFact {
    if (!this.facts) {
      this.facts = new Map();
      for (const row of this.db.all('SELECT f.path AS id, n.text AS path, f.blob, f.status, f.role, f.dynamic_calls FROM files f JOIN names n ON n.id = f.path')) {
        const path = row['path'] as string;
        this.blobs.set(path, row['blob'] as string);
        this.facts.set(Number(row['id']), { path, status: row['status'] as FileFact['status'], role: row['role'] as string, dynamicCalls: Number(row['dynamic_calls']) });
      }
    }
    return this.facts.get(id)!;
  }
  private knownFile(path: string): number {
    const row = this.db.get('SELECT f.path AS id FROM files f JOIN names n ON n.id = f.path WHERE n.text = ?', [path]);
    if (!row) throw new AxalError('GRAPH_PATH_UNKNOWN', `${path} is not in the tree at ${this.header.commit}`);
    return Number(row['id']);
  }

  // --- queries -----------------------------------------------------------

  definition(q: SymbolQuery): QueryResult<SymbolNode> {
    const limit = q.limit ?? 50;
    const qualified = q.name.includes('.');
    const rows = this.db.all(`SELECT p.text AS path, n.name, n.q, n.kind, n.exported, n.l1, n.l2, n.b1, n.b2, f.status FROM nodes n JOIN names p ON p.id = n.path JOIN files f ON f.path = n.path
      WHERE ${qualified ? 'n.q = ?1' : 'n.name = ?1'} AND (?2 IS NULL OR p.text = ?2) AND (?3 IS NULL OR n.kind = ?3) AND (?4 OR f.status IN ('production', 'staged', 'preview'))
      ORDER BY n.exported DESC, f.status = 'production' DESC, p.text, n.b1 LIMIT ?5`, [q.name, q.path ?? null, q.kind ?? null, Number(q.includeNonProduction ?? false), limit + 1]);
    const results = rows.map((row) => this.node(row));
    const gaps = results.length ? [] : this.excluded();
    if (!q.includeNonProduction) {
      const hidden = Number(this.db.get(`SELECT count(*) AS n FROM nodes n JOIN names p ON p.id = n.path JOIN files f ON f.path = n.path WHERE ${qualified ? 'n.q' : 'n.name'} = ?1 AND (?2 IS NULL OR p.text = ?2) AND (?3 IS NULL OR n.kind = ?3) AND f.status NOT IN ('production', 'staged', 'preview')`, [q.name, q.path ?? null, q.kind ?? null])!['n']);
      if (hidden) gaps.push({ reason: 'definitions in files that do not ship (set includeNonProduction)', count: hidden, examples: [] });
    }
    return this.result(results, limit, gaps, results.length > 1 ? 'ambiguous' : undefined);
  }

  /** Every symbol of a kind outside tests, by path and place. */
  symbols(kind: SymbolNode['kind']): SymbolNode[] {
    return this.db.all(`SELECT p.text AS path, n.name, n.q, n.kind, n.exported, n.l1, n.l2, n.b1, n.b2, f.status FROM nodes n JOIN names p ON p.id = n.path JOIN files f ON f.path = n.path WHERE n.kind = ? AND f.role != 'test' ORDER BY p.text, n.b1, n.q`, [kind]).map((row) => this.node(row));
  }

  private uses(symbolId: string, kinds: string, limit: number): QueryResult<GraphEdge> {
    const id = this.id(symbolId);
    const name = symbolId.slice(symbolId.indexOf('#') + 1).split('.').at(-1)!.replace(/~\d+$/, '');
    return this.result(id === null ? [] : this.edges(`e.dst = ? AND e.kind IN (${kinds})`, [id], limit), limit, this.gaps(kinds, name));
  }
  references(symbolId: string, limit = DEFAULT_LIMIT): QueryResult<GraphEdge> { return this.uses(symbolId, k('calls', 'references', 'extends', 'handles', 'requests', 'binds', 'uses-binding', 'reads', 'writes', 'runs', 'deploys', 'cites', 'mounts'), limit); }
  callers(symbolId: string, limit = DEFAULT_LIMIT): QueryResult<GraphEdge> { return this.uses(symbolId, k('calls', 'handles'), limit); }

  /**
   * Links between files, read once: a wide traversal asks for thousands of files, and one query for each takes seconds.
   * Only the first place of each kind of link is kept. Prose and decisions cite code without depending on it.
   */
  private links: { users: Map<number, FileHit[]>; tests: Map<number, FileHit[]> } | null = null;
  private fileLinks(): NonNullable<Graph['links']> {
    if (this.links) return this.links;
    const hit = (row: Record<string, unknown>): FileHit => ({ path: Number(row['path']), kind: EDGE_KINDS[Number(row['kind'])]!, span: [Number(row['l1']), Number(row['l2']), Number(row['b1']), Number(row['b2'])], at: this.file(Number(row['path'])).path });
    const group = (rows: Record<string, unknown>[], by: string): Map<number, FileHit[]> => {
      const out = new Map<number, FileHit[]>();
      for (const row of rows) { const key = Number(row[by]); const list = out.get(key); if (list) list.push(hit(row)); else out.set(key, [hit(row)]); }
      return out;
    };
    const byName = (a: FileHit, b: FileHit): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
    const kinds = k('imports', 'exports', 'calls', 'references', 'extends', 'mounts', 'handles', 'requests', 'binds', 'uses-binding', 'runs', 'deploys', 'registers');
    const users = group(this.db.all(`SELECT e.dpath, e.path, e.kind, min(e.b1) AS b1, e.l1, e.l2, e.b2 FROM edges e JOIN files f ON f.path = e.path
      WHERE e.dpath IS NOT NULL AND e.path != e.dpath AND e.kind IN (${kinds}) AND NOT (f.language IS 'markdown') GROUP BY e.dpath, e.path`), 'dpath');
    for (const list of users.values()) list.sort(byName);
    // A schema change reaches whoever names the table.
    const readers = group(this.db.all(`SELECT dst, path, kind, min(b1) AS b1, l1, l2, b2 FROM edges WHERE kind IN (${k('reads', 'writes')}) AND dst IS NOT NULL GROUP BY dst, path`), 'dst');
    const changes = new Map<number, number[]>();
    for (const row of this.db.all(`SELECT DISTINCT path, dst FROM edges WHERE kind IN (${k('creates', 'alters', 'drops')}) AND dst IS NOT NULL`)) { const list = changes.get(Number(row['path'])); if (list) list.push(Number(row['dst'])); else changes.set(Number(row['path']), [Number(row['dst'])]); }
    for (const [path, tables] of changes) {
      const known = users.get(path) ?? [];
      const seen = new Set(known.map((one) => one.path));
      const first = new Map<number, FileHit>();
      for (const table of tables) for (const one of readers.get(table) ?? []) if (one.path !== path && !seen.has(one.path) && (first.get(one.path)?.span[2] ?? Infinity) > one.span[2]) first.set(one.path, one);
      if (first.size) users.set(path, [...known, ...[...first.values()].sort(byName)]);
    }
    const tests = group(this.db.all(`SELECT e.dpath, e.path, e.kind, min(e.b1) AS b1, e.l1, e.l2, e.b2 FROM edges e WHERE e.kind = ${k('tests')} AND e.dpath IS NOT NULL GROUP BY e.dpath, e.path`), 'dpath');
    for (const list of tests.values()) list.sort(byName);
    return this.links = { users, tests };
  }
  /** Files that depend on `id`, one step away. */
  private dependants(id: number): FileHit[] { return this.fileLinks().users.get(id) ?? []; }

  private reach(paths: string[], maxDistance: number): { found: Map<number, ImpactedFile>; cut: Gap[] } {
    const found = new Map<number, ImpactedFile>();
    let frontier: number[] = [];
    for (const path of [...new Set(paths)].sort()) { const id = this.knownFile(path); found.set(id, { path, status: this.file(id).status, distance: 0, via: [] }); frontier.push(id); }
    for (let distance = 1; distance <= maxDistance && frontier.length; distance += 1) {
      const next: number[] = [];
      for (const id of frontier) for (const hit of this.dependants(id)) {
        if (found.has(hit.path)) continue;
        found.set(hit.path, { path: hit.at, status: this.file(hit.path).status, distance, via: [...found.get(id)!.via, { path: hit.at, edge: hit.kind, ref: this.ref(hit.at, hit.span) }] });
        next.push(hit.path);
      }
      frontier = next;
    }
    // An answer that stopped at its depth must say so, or "not found" would read as "nothing depends on this".
    const cut = frontier.length > 0 && frontier.some((id) => this.dependants(id).some((hit) => !found.has(hit.path)));
    return { found, cut: cut ? [{ reason: `files at distance ${maxDistance} have dependants that were not followed (raise maxDistance)`, count: frontier.length, examples: [] }] : [] };
  }
  /** What the traversal could not follow, for these files. */
  private reachGaps(paths: string[]): Gap[] {
    // Tests are results here, so what their imports hide matters as well.
    const gaps = [...this.gaps(k('imports'), null, true), ...this.excluded()];
    const { broken } = this.missing();
    if (broken) gaps.push({ reason: 'files that could not be parsed completely', count: broken, examples: [] });
    let dynamic = 0;
    for (const path of paths) dynamic += this.file(this.knownFile(path)).dynamicCalls;
    if (dynamic) gaps.push({ reason: 'calls inside the changed files on values whose type is not stated', count: dynamic, examples: [] });
    return gaps;
  }

  impactedFiles(paths: string[], maxDistance = 2): QueryResult<ImpactedFile> {
    const { found, cut } = this.reach(paths, maxDistance);
    const results = [...found.values()].sort((a, b) => a.distance - b.distance || (a.path < b.path ? -1 : 1));
    return this.result(results, 5000, [...cut, ...this.reachGaps(paths)]);
  }

  applicableTests(paths: string[], maxDistance = 3): QueryResult<ApplicableTest> {
    const { found: reached, cut } = this.reach(paths, Math.max(0, maxDistance - 1));
    const out = new Map<string, ApplicableTest>();
    for (const [id, file] of [...reached].sort((a, b) => a[1].distance - b[1].distance)) {
      if (this.file(id).role === 'test' && !out.has(file.path)) out.set(file.path, { path: file.path, relation: file.distance <= 1 ? 'direct' : 'transitive', distance: file.distance, ref: file.via.at(-1)?.ref ?? this.ref(file.path, [1, 1, 0, 0]), via: file.via });
      for (const hit of this.fileLinks().tests.get(id) ?? []) {
        const distance = file.distance + 1;
        const known = out.get(hit.at);
        if (known && known.distance <= distance) continue;
        const ref = this.ref(hit.at, hit.span);
        out.set(hit.at, { path: hit.at, relation: distance === 1 ? 'direct' : 'transitive', distance, ref, via: [...file.via, { path: hit.at, edge: 'tests', ref }] });
      }
    }
    return this.result([...out.values()].sort((a, b) => a.distance - b.distance || (a.path < b.path ? -1 : 1)), 5000, [...cut, ...this.reachGaps(paths)]);
  }

  usersOf(id: string, limit = 5000): QueryResult<SymbolUse> {
    const target = this.id(id);
    const kinds = k('calls', 'references', 'extends', 'handles', 'requests', 'binds', 'uses-binding', 'reads', 'writes', 'registers');
    const rows = target === null ? [] : this.db.all(`SELECT s.text AS src, p.text AS path, e.kind, f.role = 'test' AS testing, e.l1, e.l2, e.b1, e.b2 FROM edges e JOIN names s ON s.id = e.src JOIN names p ON p.id = e.path JOIN files f ON f.path = e.path
      WHERE e.dst = ? AND e.kind IN (${kinds}) AND NOT (f.language IS 'markdown') ORDER BY p.text, e.b1, e.kind, s.text LIMIT ?`, [target, limit + 1]);
    return this.result(rows.map((row) => ({ from: row['src'] as string, path: row['path'] as string, kind: EDGE_KINDS[Number(row['kind'])]!, test: row['testing'] === 1, ref: this.ref(row['path'] as string, [Number(row['l1']), Number(row['l2']), Number(row['b1']), Number(row['b2'])]) })), limit, []);
  }
  edgesOf(path: string): GraphEdge[] { return this.edges('e.path = ?', [this.knownFile(path)], 20_000); }
  schemaOf(path: string): GraphEdge[] { return this.edges(`e.path = ? AND e.kind IN (${k('creates', 'alters', 'drops')})`, [this.knownFile(path)], 5000); }

  testFiles(): QueryResult<string> {
    return this.result(this.db.all("SELECT n.text AS path FROM files f JOIN names n ON n.id = f.path WHERE f.role = 'test' ORDER BY n.text").map((row) => row['path'] as string), 100_000, []);
  }

  decisions(path: string): QueryResult<GraphEdge> {
    const id = this.knownFile(path);
    const edges = [...this.edges(`e.dpath = ? AND e.kind = ${k('decides')}`, [id]), ...this.edges(`e.path = ? AND e.kind = ${k('cites')}`, [id])];
    // A decision that a later one replaced must not be read as current.
    const replaced = [...new Set(edges.map((edge) => (edge.kind === 'decides' ? edge.from : edge.to)).filter((value): value is string => value !== null))].flatMap((decision) => { const node = this.id(decision); return node === null ? [] : this.edges(`e.dst = ? AND e.kind = ${k('supersedes')}`, [node]); });
    return this.result([...edges, ...replaced], DEFAULT_LIMIT, []);
  }

  /** Names of the tables that code which ships reads or writes. */
  tablesInCode(): string[] {
    return this.db.all(`SELECT DISTINCT d.text AS name FROM edges e JOIN names d ON d.id = e.dst JOIN files f ON f.path = e.path WHERE e.kind IN (${k('reads', 'writes')}) AND f.role != 'test' AND f.status IN ('production', 'staged', 'preview') AND f.language != 'sql' ORDER BY d.text`).map((row) => (row['name'] as string).replace(/^table:/, ''));
  }

  tableHistory(table: string): QueryResult<GraphEdge> {
    const id = this.id(`table:${table.toLowerCase()}`);
    const gaps = this.gaps(k('reads', 'writes', 'creates', 'alters', 'drops'), '?');
    if (id === null) return this.result<GraphEdge>([], DEFAULT_LIMIT, gaps);
    const order = (edge: GraphEdge): string => { const name = edge.ref.path.split('/').at(-1)!; const number = /^(\d+)_/.exec(name)?.[1]; return number && /\/migrations\//.test(edge.ref.path) ? `1${number.padStart(16, '0')}${name}` : `${/baseline/.test(name) ? 0 : 2}${edge.ref.path}`; };
    const schema = this.edges(`e.dst = ? AND e.kind IN (${k('creates', 'alters', 'drops')})`, [id], 2 * DEFAULT_LIMIT).sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : a.ref.startByte - b.ref.startByte));
    return this.result([...schema, ...this.edges(`e.dst = ? AND e.kind IN (${k('reads', 'writes')})`, [id], 2 * DEFAULT_LIMIT)], 2 * DEFAULT_LIMIT, gaps);
  }

  private middleware(text: string): MiddlewareUse[] {
    return (JSON.parse(text) as Applied[]).map(([at, pattern, target, written, always]) => {
      const cut = at.lastIndexOf(':');
      const [line = 1, last = line, start = 0, end = 0] = at.slice(cut + 1).split(',').map(Number);
      return { pattern, text: written, target, applies: always ? 'always' : 'maybe', ref: this.ref(at.slice(0, cut), [line, last, start, end]) };
    });
  }

  outgoing(symbolId: string, kinds: EdgeKind[] = EDGE_KINDS, limit = 2 * DEFAULT_LIMIT): QueryResult<GraphEdge> {
    const id = this.id(symbolId);
    const edges = id === null ? [] : this.edges(`e.src = ? AND e.kind IN (${k(...kinds)})`, [id], limit);
    const lost = edges.filter((edge) => edge.resolution === 'unresolved');
    return this.result(edges, limit, lost.length ? [{ reason: 'edges of this symbol whose target is unknown', count: lost.length, examples: lost.slice(0, 3).map((edge) => edge.ref) }] : []);
  }

  endpoints(prefix = '/', limit = 1000): QueryResult<EndpointView> {
    const rows = this.db.all(`SELECT a.text AS app, e.method, e.path, r.text AS route, e.seq FROM endpoints e JOIN names a ON a.id = e.app JOIN names r ON r.id = e.route JOIN nodes n ON n.id = e.route JOIN files f ON f.path = n.path
      WHERE f.role != 'test' AND NOT EXISTS (SELECT 1 FROM nodes an JOIN files af ON af.path = an.path WHERE an.id = e.app AND af.role = 'test') AND substr(e.path, 1, length(?1)) = ?1 ORDER BY a.text, e.seq LIMIT ?2`, [prefix, limit + 1]);
    return this.result(rows.map((row) => ({ app: row['app'] as string, method: row['method'] as string, path: row['path'] as string, route: row['route'] as string, seq: Number(row['seq']) })), limit, this.gaps(k('mounts'), null));
  }

  tableKeys(table: string): QueryResult<GraphEdge> {
    const id = this.id(`table:${table.toLowerCase()}`);
    if (id === null) return this.result<GraphEdge>([], DEFAULT_LIMIT, []);
    const edges = this.edges(`(e.src = ?1 OR e.dst = ?1) AND e.kind IN (${k('foreign-key', 'unique')}) AND e.path NOT IN (SELECT path FROM files WHERE role = 'test')`, [id], 2 * DEFAULT_LIMIT);
    // Every declaration is listed. A later rebuild can drop one, and only running the migrations would show the final state.
    const rebuilt = this.edges(`e.dst = ? AND e.kind = ${k('drops')}`, [id]);
    return this.result(edges, 2 * DEFAULT_LIMIT, rebuilt.length ? [{ reason: 'the table is dropped or rebuilt, so an earlier key may no longer hold', count: rebuilt.length, examples: rebuilt.slice(0, 3).map((edge) => edge.ref) }] : []);
  }

  tools(name?: string): QueryResult<ToolView> {
    const rows = this.db.all(`SELECT n.id, p.text AS path, n.name, n.q, n.kind, n.exported, n.l1, n.l2, n.b1, n.b2, f.status FROM nodes n JOIN names p ON p.id = n.path JOIN files f ON f.path = n.path
      WHERE n.kind = 'tool' AND f.role != 'test' AND (?1 IS NULL OR n.name = ?1) ORDER BY p.text, n.b1`, [name ?? null]);
    const results = rows.map((row) => {
      const id = Number(row['id']);
      return { tool: this.node(row), registeredBy: this.edges(`e.dst = ? AND e.kind = ${k('registers')}`, [id]), requires: this.edges(`e.src = ? AND e.kind = ${k('requires')}`, [id]), calls: this.edges(`e.src = ? AND e.kind = ${k('calls')}`, [id]) };
    });
    const silent = results.filter((entry) => entry.requires.length === 0);
    return this.result(results, DEFAULT_LIMIT, silent.length ? [{ reason: 'tools whose declaration states no scope or access level; the check, if any, is elsewhere', count: silent.length, examples: silent.slice(0, 3).map((entry) => entry.tool.ref) }] : [], name !== undefined && results.length > 1 ? 'ambiguous' : undefined);
  }

  pages(path?: string, limit = DEFAULT_LIMIT): QueryResult<PageView> {
    const rows = this.db.all(`SELECT n.id, p.text AS path, n.name, n.q, n.kind, n.exported, n.l1, n.l2, n.b1, n.b2, f.status FROM nodes n JOIN names p ON p.id = n.path JOIN files f ON f.path = n.path
      WHERE n.kind = 'page' AND f.role != 'test' ORDER BY p.text, n.b1`);
    const partly = (row: Record<string, unknown>): boolean => /^(?:\*\/|\?)/.test(row['name'] as string);
    const named = path === undefined ? rows : rows.filter((row) => row['name'] !== '*' && !partly(row) && matchPath(row['name'] as string, path.replace(/[?#].*$/, '')) === 2);
    // The catch-all answers only when no page has the path.
    const found = named.length ? named : rows.filter((row) => row['name'] === '*');
    const results = found.map((row) => { const page = this.node(row); const id = Number(row['id']); return { page, path: page.name, renders: this.edges(`e.src = ? AND e.kind = ${k('handles')}`, [id]), requires: this.edges(`e.src = ? AND e.kind = ${k('requires')}`, [id]) }; });
    const partial = rows.filter(partly);
    return this.result(results, limit, partial.length ? [{ reason: 'pages whose full path depends on where their router is mounted', count: partial.length, examples: partial.slice(0, 3).map((row) => this.node(row).ref) }] : []);
  }
  deployments(config?: string): QueryResult<GraphEdge> {
    const edges = this.edges(`e.kind = ${k('deploys')}`, []);
    const lost = edges.filter((edge) => edge.to === null);
    return this.result(config === undefined ? edges : edges.filter((edge) => edge.to === config), DEFAULT_LIMIT, config !== undefined && lost.length ? [{ reason: 'deployments whose configuration is computed or absent', count: lost.length, examples: lost.slice(0, 3).map((edge) => edge.ref) }] : []);
  }

  private served: PathIndex<Record<string, unknown>> | null = null;
  route(method: string, path: string): QueryResult<RouteView> {
    const wanted = method.toUpperCase();
    const served = this.served ??= new PathIndex(this.db.all('SELECT a.text AS app, EXISTS (SELECT 1 FROM nodes an JOIN files af ON af.path = an.path WHERE an.id = e.app AND af.role = \'test\') AS testing, e.method, e.path, e.route, e.mounts, e.middleware, r.text AS route_id FROM endpoints e JOIN names a ON a.id = e.app JOIN names r ON r.id = e.route JOIN files f ON f.path = (SELECT path FROM nodes WHERE id = e.route) WHERE f.role != \'test\' ORDER BY a.text, e.seq'), (row) => row['path'] as string);
    // Only these can surely match, so the many thousand others are not compared.
    const rows = served.surely(path);
    // A test may mount a production router in an app of its own. That app is an answer only when no other has the route.
    const ships = rows.filter((row) => !row['testing']);
    const others = [...new Set(rows.filter((row) => matchPath(row['path'] as string, path) === 2).map((row) => row['method'] as string))].sort();
    const matching = (list: typeof rows): typeof rows => list.filter((row) => (row['method'] === wanted || row['method'] === 'ALL') && (row['path'] === path || matchPath(row['path'] as string, path) === 2));
    const hits = [matching(ships), matching(rows)].find((list) => list.length) ?? [];
    const results = hits.slice(0, 21).map((row) => {
      const id = Number(row['route']);
      const node = this.db.get('SELECT p.text AS path, n.name, n.q, n.kind, n.exported, n.l1, n.l2, n.b1, n.b2, f.status FROM nodes n JOIN names p ON p.id = n.path JOIN files f ON f.path = n.path WHERE n.id = ?', [id])!;
      const mounts = (JSON.parse(row['mounts'] as string) as string[]).flatMap((at) => { const cut = at.lastIndexOf(':'); return this.edges(`p.text = ? AND e.l1 = ? AND e.kind = ${k('mounts')}`, [at.slice(0, cut), Number(at.slice(cut + 1))], 1).slice(0, 1); });
      return { route: this.node(node), path: row['path'] as string, mounts, middleware: this.middleware(row['middleware'] as string), handlers: this.edges(`e.src = ? AND e.kind = ${k('handles')}`, [id]), callers: this.edges(`e.dst = ? AND e.kind = ${k('requests')}`, [id]) };
    });
    const gaps = this.gaps(k('mounts'), null);
    const long = results.filter((entry) => entry.handlers.length > DEFAULT_LIMIT || entry.callers.length > DEFAULT_LIMIT);
    const unsure = results.flatMap((entry) => entry.middleware.filter((use) => use.applies === 'maybe'));
    if (unsure.length) gaps.unshift({ reason: 'middleware that may or may not cover this path', count: unsure.length, examples: unsure.slice(0, 3).map((use) => use.ref) });
    if (long.length) gaps.unshift({ reason: `more than ${DEFAULT_LIMIT} callers or handlers; the rest is not listed (use callers or references)`, count: long.length, examples: [] });
    if (!hits.length && others.length) gaps.unshift({ reason: `the path answers ${others.join(', ')} only`, count: others.length, examples: [] });
    return this.result(results, 20, gaps);
  }
}

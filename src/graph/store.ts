/** The graph database: one immutable SQLite file per generation. */
import { AxalError, digestOf, openDatabase, sha256, type Clock, type Database, type Params } from '#shared';
import type { EdgeKind, GraphInfo } from './contract.ts';
import type { FactSymbol, Span } from './facts.ts';
import type { Composed, Endpoint } from './compose.ts';
import type { Edge } from './link.ts';

export const EDGE_KINDS: EdgeKind[] = ['imports', 'exports', 'calls', 'references', 'extends', 'mounts', 'handles', 'requests', 'binds', 'uses-binding', 'creates', 'alters', 'drops', 'reads', 'writes', 'registers', 'tests', 'decides', 'cites', 'supersedes', 'runs', 'needs', 'foreign-key', 'unique', 'requires', 'deploys'];
const KIND_NUMBER = new Map(EDGE_KINDS.map((kind, i) => [kind, i]));
const RESOLUTION = ['resolved', 'external', 'unresolved'] as const;

/** `names` interns ids and texts; every integer reference in the other tables points into it. */
const SCHEMA = `
CREATE TABLE info (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE names (id INTEGER PRIMARY KEY, text TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE files (path INTEGER PRIMARY KEY, blob TEXT NOT NULL, status TEXT NOT NULL, role TEXT NOT NULL, language TEXT, exclusion TEXT, digest TEXT NOT NULL, dynamic_calls INTEGER NOT NULL, problems TEXT NOT NULL) STRICT;
CREATE TABLE nodes (id INTEGER PRIMARY KEY, path INTEGER NOT NULL, name TEXT NOT NULL, q TEXT NOT NULL, kind TEXT NOT NULL, exported INTEGER NOT NULL, l1 INTEGER NOT NULL, l2 INTEGER NOT NULL, b1 INTEGER NOT NULL, b2 INTEGER NOT NULL) STRICT;
CREATE TABLE edges (path INTEGER NOT NULL, whole INTEGER NOT NULL, kind INTEGER NOT NULL, src INTEGER NOT NULL, dst INTEGER, dpath INTEGER, label INTEGER NOT NULL, resolution INTEGER NOT NULL, reason INTEGER, l1 INTEGER NOT NULL, l2 INTEGER NOT NULL, b1 INTEGER NOT NULL, b2 INTEGER NOT NULL) STRICT;
CREATE TABLE endpoints (app INTEGER NOT NULL, seq INTEGER NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, route INTEGER NOT NULL, mounts TEXT NOT NULL, middleware TEXT NOT NULL, PRIMARY KEY (app, seq)) STRICT, WITHOUT ROWID;`;
const INDEXES = `
CREATE INDEX IF NOT EXISTS nodes_name ON nodes (name); CREATE INDEX IF NOT EXISTS nodes_path ON nodes (path);
CREATE INDEX IF NOT EXISTS edges_path ON edges (path, whole); CREATE INDEX IF NOT EXISTS edges_src ON edges (src, kind);
CREATE INDEX IF NOT EXISTS edges_dst ON edges (dst, kind) WHERE dst IS NOT NULL; CREATE INDEX IF NOT EXISTS edges_dpath ON edges (dpath, path) WHERE dpath IS NOT NULL;
CREATE INDEX IF NOT EXISTS endpoints_route ON endpoints (route);`;

/** The file that owns an id, or null for packages, tables and directories. */
export const ownerPath = (id: string): string | null => {
  if (/^(?:pkg|table|index|trigger|view|scope|plan|access|grant|ui-role|ui-check):/.test(id) || id.endsWith('/')) return null;
  const at = id.indexOf('#');
  return at < 0 ? id : id.slice(0, at);
};

export interface FileRow { path: string; blob: string; status: string; role: string; language: string | null; exclusion: string | null; digest: string; dynamicCalls: number; problems: [string, number, string][] }
export interface FileContent { symbols: FactSymbol[]; edges: Edge[] }

/**
 * The digest of what one file adds to the graph, and its edges as JSON text.
 * The text is written once, with the keys in canonical order, and serves the digest and the build cache.
 * `JSON.stringify` differs from canonical JSON only where that refuses a value, so a doubtful value goes to `digestOf`.
 */
export function describeContent(symbols: FactSymbol[], edges: Edge[], dynamicCalls: number): { digest: string; edges: string } {
  const text = JSON.stringify(edges.map(({ from, kind, label, reason, resolution, span, to }) => ({ from, kind, label, reason, resolution, span, to })));
  const rows = symbols.map((symbol) => [symbol.q, symbol.kind, symbol.exported, ...symbol.span]);
  const names = JSON.stringify(rows);
  const plain = Number.isFinite(dynamicCalls) && symbols.every(({ q, kind, exported, span }) => typeof q === 'string' && typeof kind === 'string' && typeof exported === 'boolean' && finite(span))
    && edges.every(({ from, kind, label, reason, resolution, span, to }) => typeof from === 'string' && typeof kind === 'string' && typeof label === 'string' && reason !== undefined && typeof resolution === 'string' && to !== undefined && finite(span));
  // A lone surrogate is written as an escape. A backslash in the source can look the same, and `digestOf` tells them apart.
  const digest = plain && !SURROGATE.test(names) && !SURROGATE.test(text) ? sha256(`[${names},${text},${dynamicCalls}]`) : digestOf([rows, edges, dynamicCalls]);
  return { digest, edges: text };
}
const SURROGATE = /\\ud[89a-f]/;
const finite = (span: Span): boolean => span.length === 4 && Number.isFinite(span[0]) && Number.isFinite(span[1]) && Number.isFinite(span[2]) && Number.isFinite(span[3]);

/** Rows in one statement. SQLite takes at most 32,766 values, and a longer statement gains nothing. */
const ROWS = 1000;
/** Binds every value of many rows to one statement. Reading each value back out of JSON took twice the time. */
export function insertRows(db: Pick<Database, 'run'>, into: string, columns: number, rows: readonly Params[], what: string): void {
  const row = `(${Array(columns).fill('?').join(',')})`;
  const full = rows.length >= ROWS ? `${into} VALUES ${Array(ROWS).fill(row).join(',')}` : '';
  for (let at = 0; at < rows.length; at += ROWS) {
    const part = rows.slice(at, at + ROWS);
    const values = part.flat();
    if (values.length !== part.length * columns) throw new AxalError('GRAPH_ROWS_LOST', `${what}: ${values.length} values for ${part.length} rows`);
    const { changes } = db.run(part.length === ROWS ? full : `${into} VALUES ${Array(part.length).fill(row).join(',')}`, values);
    if (changes !== part.length) throw new AxalError('GRAPH_ROWS_LOST', `${what}: ${changes} of ${part.length}`);
  }
}

export class GraphWriter {
  private readonly db: Database;
  private readonly ids = new Map<string, number>();
  private next: number;
  private fresh: Params[] = [];
  private readonly batch: number;
  private nodeRows: Params[] = [];
  private edgeRows: Params[] = [];
  /** The id of the file that owns an id, worked out once for each. */
  private readonly owners = new Map<number, number | null>();

  /** Opens an empty file, or a copy of the previous graph to bring forward. */
  constructor(path: string, clock: Clock, options: { copied: boolean; batch?: number }) {
    this.batch = options.batch ?? 20_000;
    this.db = openDatabase(path, { clock });
    // The generation is synced once, when it is published. Until then a crash discards the whole file.
    this.db.run('PRAGMA synchronous = OFF');
    if (!options.copied) for (const statement of SCHEMA.split(';').filter((text) => text.trim())) this.db.run(statement);
    // A text column is read back only up to a NUL character, so a name that holds one is read as bytes.
    for (const row of this.db.all("SELECT id, text, CASE WHEN instr(CAST(text AS BLOB), x'00') THEN CAST(text AS BLOB) END AS raw FROM names")) this.ids.set(row['raw'] ? Buffer.from(row['raw'] as Uint8Array).toString('utf8') : row['text'] as string, Number(row['id']));
    this.next = Number(this.db.get('SELECT coalesce(max(id), 0) AS m FROM names')!['m']) + 1;
  }
  private id(text: string): number {
    let id = this.ids.get(text);
    if (id === undefined) { id = this.next; this.next += 1; this.ids.set(text, id); this.fresh.push([id, text]); }
    return id;
  }
  private insert(table: string, columns: number, rows: Params[]): void { insertRows(this.db, `INSERT INTO ${table}`, columns, rows, table); }
  private flush(): void {
    this.insert('names', 2, this.fresh); this.fresh = [];
    this.insert('nodes', 10, this.nodeRows); this.nodeRows = [];
    this.insert('edges', 13, this.edgeRows); this.edgeRows = [];
  }
  digests(): Map<string, string> { return new Map(this.db.all('SELECT n.text AS path, f.digest AS digest FROM files f JOIN names n ON n.id = f.path').map((row) => [row['path'] as string, row['digest'] as string])); }
  begin(): void { this.db.run('BEGIN IMMEDIATE'); }
  remove(path: string): void {
    const id = this.id(path);
    this.db.run('DELETE FROM nodes WHERE path = ?', [id]);
    this.db.run('DELETE FROM edges WHERE path = ?', [id]);
  }
  private edge(path: string, whole: 0 | 1, edge: Edge): void {
    const [l1, l2, b1, b2] = edge.span;
    const file = this.id(path);
    const from = this.id(edge.from);
    const to = edge.to === null ? null : this.id(edge.to);
    let owner = to === null ? null : this.owners.get(to);
    if (owner === undefined) { const target = ownerPath(edge.to!); this.owners.set(to!, owner = target === null ? null : this.id(target)); }
    this.edgeRows.push([file, whole, KIND_NUMBER.get(edge.kind) ?? -1, from, to, owner, this.id(edge.label), RESOLUTION.indexOf(edge.resolution), edge.reason === null ? null : this.id(edge.reason), l1, l2, b1, b2]);
    if (this.edgeRows.length >= this.batch) this.flush();
  }
  /** `id` must never flush: a caller may be half way through building a row. */
  add(path: string, content: FileContent): void {
    const file = this.id(path);
    for (const symbol of content.symbols) if (symbol.q !== '<file>') this.nodeRows.push([this.id(`${path}#${symbol.q}`), file, symbol.name, symbol.q, symbol.kind, Number(symbol.exported), ...symbol.span]);
    for (const edge of content.edges) this.edge(path, 0, edge);
    if (this.fresh.length + this.nodeRows.length >= this.batch) this.flush();
  }
  files(rows: FileRow[]): void {
    this.db.run('DELETE FROM files');
    const out = rows.map((row) => [this.id(row.path), row.blob, row.status, row.role, row.language, row.exclusion, row.digest, row.dynamicCalls, JSON.stringify(row.problems)]);
    this.flush();
    this.insert('files', 9, out);
  }
  whole(composed: Composed): void {
    this.flush();
    this.db.run('DELETE FROM edges WHERE whole = 1');
    this.db.run('DELETE FROM endpoints');
    for (const { path, ...edge } of composed.edges) this.edge(path, 1, edge);
    const rows = composed.endpoints.map((entry: Endpoint) => [this.id(entry.app), entry.seq, entry.method, entry.path, this.id(entry.route), JSON.stringify(entry.mounts), JSON.stringify(entry.middleware)]);
    this.flush();
    this.insert('endpoints', 7, rows);
  }
  /** Writes the header, builds the indexes, and leaves a single file with no journal. */
  finish(info: GraphInfo): void {
    this.flush();
    this.db.run('DELETE FROM info');
    for (const [key, value] of Object.entries(info)) this.db.run('INSERT INTO info VALUES (?, ?)', [key, value]);
    for (const statement of INDEXES.split(';').filter((text) => text.trim())) this.db.run(statement);
    const loose = this.db.get(`SELECT n.text AS text FROM edges e JOIN names n ON n.id = e.dst WHERE e.resolution = 0 AND e.dpath IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM nodes WHERE id = e.dst) AND NOT EXISTS (SELECT 1 FROM files WHERE path = e.dst) LIMIT 1`);
    if (loose) throw new AxalError('GRAPH_EDGE_DANGLING', String(loose['text']));
    this.db.run('COMMIT');
    this.db.run('PRAGMA optimize');
    this.db.get('PRAGMA journal_mode = DELETE');
    this.db.close();
  }
  abort(): void { this.db.close(); }
}

export interface EdgeRow { kind: EdgeKind; from: string; to: string | null; label: string; resolution: (typeof RESOLUTION)[number]; reason: string | null; path: string; span: Span }
export const EDGE_SELECT = `SELECT e.kind, s.text AS src, d.text AS dst, l.text AS label, e.resolution, r.text AS reason, p.text AS path, e.l1, e.l2, e.b1, e.b2
  FROM edges e JOIN names s ON s.id = e.src JOIN names l ON l.id = e.label JOIN names p ON p.id = e.path LEFT JOIN names d ON d.id = e.dst LEFT JOIN names r ON r.id = e.reason`;
export const edgeRow = (row: Record<string, unknown>): EdgeRow => ({
  kind: EDGE_KINDS[Number(row['kind'])]!, from: row['src'] as string, to: row['dst'] as string | null, label: row['label'] as string, resolution: RESOLUTION[Number(row['resolution'])]!, reason: row['reason'] as string | null,
  path: row['path'] as string, span: [Number(row['l1']), Number(row['l2']), Number(row['b1']), Number(row['b2'])],
});

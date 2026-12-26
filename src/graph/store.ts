/** The graph database: one immutable SQLite file per generation. */
import { AxalError, digestOf, openDatabase, type Clock, type Database } from '#shared';
import type { EdgeKind, GraphInfo } from './contract.ts';
import type { FactSymbol, Span } from './facts.ts';
import type { Composed, Endpoint } from './compose.ts';
import type { Edge } from './link.ts';

export const EDGE_KINDS: EdgeKind[] = ['imports', 'exports', 'calls', 'references', 'extends', 'mounts', 'handles', 'requests', 'binds', 'uses-binding', 'creates', 'alters', 'drops', 'reads', 'writes', 'registers', 'tests', 'decides', 'cites', 'supersedes', 'runs', 'needs', 'foreign-key', 'unique', 'requires', 'deploys'];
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

export const contentDigest = (symbols: FactSymbol[], edges: Edge[], dynamicCalls: number): string => digestOf([symbols.map((symbol) => [symbol.q, symbol.kind, symbol.exported, ...symbol.span]), edges, dynamicCalls]);

export class GraphWriter {
  private readonly db: Database;
  private readonly ids = new Map<string, number>();
  private next: number;
  private fresh: [number, string][] = [];
  private readonly batch: number;
  private nodeRows: unknown[][] = [];
  private edgeRows: unknown[][] = [];

  /** Opens an empty file, or a copy of the previous graph to bring forward. */
  constructor(path: string, clock: Clock, options: { copied: boolean; batch?: number }) {
    this.batch = options.batch ?? 20_000;
    this.db = openDatabase(path, { clock });
    // The generation is synced once, when it is published. Until then a crash discards the whole file.
    this.db.run('PRAGMA synchronous = OFF');
    if (!options.copied) for (const statement of SCHEMA.split(';').filter((text) => text.trim())) this.db.run(statement);
    for (const row of this.db.all('SELECT id, text FROM names')) this.ids.set(row['text'] as string, Number(row['id']));
    this.next = Number(this.db.get('SELECT coalesce(max(id), 0) AS m FROM names')!['m']) + 1;
  }
  private id(text: string): number {
    let id = this.ids.get(text);
    if (id === undefined) { id = this.next; this.next += 1; this.ids.set(text, id); this.fresh.push([id, text]); }
    return id;
  }
  private insert(table: string, columns: number, rows: unknown[][]): void {
    if (!rows.length) return;
    const { changes } = this.db.run(`INSERT INTO ${table} SELECT ${Array.from({ length: columns }, (_, i) => `value ->> ${i}`).join(', ')} FROM json_each(?)`, [JSON.stringify(rows)]);
    if (changes !== rows.length) throw new AxalError('GRAPH_ROWS_LOST', `${table}: ${changes} of ${rows.length}`);
  }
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
    const target = edge.to === null ? null : ownerPath(edge.to);
    const s: Span = edge.span;
    this.edgeRows.push([this.id(path), whole, EDGE_KINDS.indexOf(edge.kind), this.id(edge.from), edge.to === null ? null : this.id(edge.to), target === null ? null : this.id(target), this.id(edge.label), RESOLUTION.indexOf(edge.resolution), edge.reason === null ? null : this.id(edge.reason), ...s]);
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
    for (let i = 0; i < out.length; i += 5000) this.insert('files', 9, out.slice(i, i + 5000));
  }
  whole(composed: Composed): void {
    this.flush();
    this.db.run('DELETE FROM edges WHERE whole = 1');
    this.db.run('DELETE FROM endpoints');
    for (const { path, ...edge } of composed.edges) this.edge(path, 1, edge);
    const rows = composed.endpoints.map((entry: Endpoint) => [this.id(entry.app), entry.seq, entry.method, entry.path, this.id(entry.route), JSON.stringify(entry.mounts), JSON.stringify(entry.middleware)]);
    this.flush();
    for (let i = 0; i < rows.length; i += 5000) this.insert('endpoints', 7, rows.slice(i, i + 5000));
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

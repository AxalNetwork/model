/**
 * Asks one graph file 16 kinds of question and prints the times, with a digest of the answers and of the rows.
 * Two versions of the code give the same graph and the same answers when the digests agree. Run it as
 * `node src/graph/test/questions.ts GRAPH.db`. Add `--rows` for the digest of the rows, which reads the whole file.
 */
import { createHash } from 'node:crypto';
import { openDatabase, systemClock } from '#shared';
import { Graph } from '../query.ts';
import { EDGE_SELECT } from '../store.ts';

const [path, option] = process.argv.slice(2);
if (!path || (option !== undefined && option !== '--rows')) throw new Error('usage: questions.ts GRAPH.db [--rows]');
const db = openDatabase(path, { clock: systemClock, readOnly: true });
const texts = (sql: string): string[] => db.all(sql).map((row) => row['t'] as string);
const files = texts("SELECT n.text AS t FROM files f JOIN names n ON n.id = f.path WHERE f.exclusion IS NULL AND f.status = 'production' AND f.role = 'source' AND f.language IN ('typescript', 'javascript', 'jsx', 'sql') ORDER BY 1");
const functions = texts("SELECT i.text AS t FROM nodes n JOIN names i ON i.id = n.id JOIN files f ON f.path = n.path WHERE n.kind = 'function' AND f.role = 'source' ORDER BY 1");
const routes = db.all("SELECT DISTINCT method, path FROM endpoints WHERE path LIKE '/api/%' ORDER BY 1, 2").map((row) => [row['method'], row['path']] as [string, string]);
if (option) {
  // Edges in the order in which they are stored for each file; ids as text, because their numbers may differ.
  for (const [name, sql] of [['edges', `${EDGE_SELECT} ORDER BY 7, e.whole, e.rowid`], ['nodes', 'SELECT i.text, name, q, kind, exported, l1, l2, b1, b2 FROM nodes n JOIN names i ON i.id = n.id ORDER BY 1'],
    ['files', 'SELECT p.text, blob, status, role, language, exclusion, digest, dynamic_calls, problems FROM files f JOIN names p ON p.id = f.path ORDER BY 1'],
    ['endpoints', 'SELECT a.text AS app, seq, method, e.path, r.text AS route, mounts, middleware FROM endpoints e JOIN names a ON a.id = e.app JOIN names r ON r.id = e.route ORDER BY 1, 2'], ['info', 'SELECT key, value FROM info ORDER BY 1']] as const) {
    const [hash, rows] = [createHash('sha256'), db.all(sql)];
    for (const row of rows) hash.update(JSON.stringify(Object.values(row)));
    console.log(name.padEnd(16), String(rows.length).padStart(8), 'rows  ', hash.digest('hex').slice(0, 12));
  }
}
db.close();

/** `count` items spread evenly over a sorted list. */
const pick = <T>(list: T[], count: number): T[] => list.filter((_, i) => i % Math.max(1, Math.floor(list.length / count)) === 0).slice(0, count);
const graph = new Graph(path, systemClock);
const all = createHash('sha256');
let answers = 0;
function ask<T>(name: string, items: readonly T[], question: (item: T) => unknown): void {
  const hash = createHash('sha256');
  const times = items.map((item) => {
    const start = performance.now();
    const answer = question(item);
    const time = performance.now() - start;
    const text = JSON.stringify(answer);
    hash.update(text); all.update(text); answers += 1;
    return time;
  });
  const first = times.shift() ?? 0;
  times.sort((a, b) => a - b);
  const at = (part: number): string => (times[Math.floor(times.length * part)] ?? first).toFixed(2);
  console.log(name.padEnd(16), String(items.length).padStart(4), `first ${first.toFixed(1)}  p50 ${at(0.5)}  p95 ${at(0.95)} ms `, hash.digest('hex').slice(0, 12));
}
ask('impactedFiles', pick(files, 200), (file) => graph.impactedFiles([file]));
ask('applicableTests', pick(files, 200), (file) => graph.applicableTests([file]));
ask('callers', pick(functions, 300), (id) => graph.callers(id));
ask('references', pick(functions, 300), (id) => graph.references(id));
ask('route', pick(routes, 200), ([method, url]) => graph.route(method, url));
ask('outgoing', pick(functions, 300), (id) => graph.outgoing(id));
ask('definition', pick(functions, 300), (id) => graph.definition({ name: id.slice(id.indexOf('#') + 1) }));
ask('usersOf', pick(functions, 300), (id) => graph.usersOf(id));
ask('edgesOf', pick(files, 100), (file) => graph.edgesOf(file));
ask('endpoints', ['/', '/api/'], (prefix) => graph.endpoints(prefix, 50_000));
ask('tools', [0], () => graph.tools());
ask('pages', [0], () => graph.pages(undefined, 5000));
ask('tables', graph.tablesInCode().filter((_, i) => i % 10 === 0), (table) => [graph.tableHistory(table), graph.tableKeys(table)]);
ask('decisions', pick(files, 100), (file) => graph.decisions(file));
ask('unresolved', ['calls', 'reads', 'writes', 'imports'] as const, (kind) => graph.unresolved(kind));
ask('symbols', ['table', 'page'] as const, (kind) => graph.symbols(kind));
graph.close();
console.log(`${answers} answers`, all.digest('hex').slice(0, 16));

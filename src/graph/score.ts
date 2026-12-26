/**
 * Compares a graph with a labelled inventory, item by item.
 *
 *   node src/graph/score.ts --graph graph.db --inventory fixtures/graph/inventory [--misses]
 *
 * Only the labelled windows are compared. Within a window every label the graph
 * lacks is a miss and every in-scope row the labels lack is an extra. Repeats
 * of one record on one line count once on both sides.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openDatabase, systemClock, type Database } from '#shared';
import { EDGE_SELECT, edgeRow, type EdgeRow } from './store.ts';

interface Item { path: string; startLine: number; endLine: number; stratum: string; skipped?: string }
type Label = { item: number; type: string; line: number } & Record<string, string | number | null>;
export interface Tally { labels: number; found: number; extra: number; missed: string[]; extras: string[] }

const SYMBOLS = new Set(['function', 'class', 'method', 'property', 'interface', 'type', 'enum', 'variable', 'namespace']);
/** Label types that state what exists, and those that state what depends on what. */
export const DEFINES = ['symbol', 'route', 'column', 'ddl', 'decision', 'binding', 'tool'];
export const DEPENDS = ['import', 'call', 'request', 'sql', 'tests', 'mentions-path', 'mentions-decision', 'mount', 'env'];

function labelKey(label: Label): string {
  const text = (name: string): string => String(label[name]);
  switch (label.type) {
    case 'symbol': return `${text('name')} @${label.line}`;
    case 'route': return `${text('method')} ${text('path')} @${label.line}`;
    case 'column': return `${text('table')}.${text('name')} @${label.line}`;
    case 'ddl': return `${text('op')} ${text('object')} ${text('name')} @${label.line}`;
    case 'decision': case 'mentions-decision': return text('id');
    case 'import': return `${text('target')} @${label.line}`;
    case 'call': return `${text('caller')} -> ${text('target')} @${label.line}`;
    case 'request': return `${text('caller')} -> ${text('method')} ${text('url')} @${label.line}`;
    case 'sql': return `${text('caller')} ${text('op')}s ${text('table')} @${label.line}`;
    case 'mount': return `${text('path')} -> ${text('target')} @${label.line}`;
    case 'env': return `${text('caller')} ${text('name')} @${label.line}`;
    case 'binding': case 'tool': return `${text('name')} @${label.line}`;
    default: return text('target');
  }
}

/** The same keys, produced from the graph. */
function graphKeys(db: Database, item: Item): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (type: string, key: string): void => { const set = out.get(type); if (set) set.add(key); else out.set(type, new Set([key])); };
  const inside = (line: number): boolean => line >= item.startLine && line <= item.endLine;
  const plain = (q: string): string => q.replace(/~\d+/g, '');
  const name = (id: string): string => { const q = plain(id.slice(id.indexOf('#') + 1)); return !id.includes('#') || q.startsWith('route:') || q.startsWith('tool:') || q.startsWith('use:') ? '<module>' : q; };
  const file = db.get('SELECT id FROM names WHERE text = ?', [item.path]);
  if (!file) return out;
  for (const row of db.all('SELECT name, q, kind, l1 FROM nodes WHERE path = ?', [file['id']!])) {
    const line = Number(row['l1']);
    const kind = row['kind'] as string;
    if (!inside(line)) continue;
    if (SYMBOLS.has(kind)) {
      const key = `${plain(row['q'] as string)} @${line}`;
      // One declaration indexed twice would otherwise look like one correct answer.
      add('symbol', out.get('symbol')?.has(key) ? `${key} (indexed twice)` : key);
    }
    else if (kind === 'route') add('route', `${row['name'] as string} @${line}`);
    else if (kind === 'column') add('column', `${plain(row['q'] as string)} @${line}`);
    else if (kind === 'decision') add('decision', row['name'] as string);
    else if (kind === 'tool') add('tool', `${row['name'] as string} @${line}`);
    else if (kind === 'binding' || kind === 'workflow') add('binding', `${row['name'] as string} @${line}`);
  }
  for (const row of db.all(`${EDGE_SELECT} WHERE e.path = ?`, [file['id']!])) {
    const edge: EdgeRow = edgeRow(row);
    const line = edge.span[0];
    if (!inside(line)) continue;
    if (edge.kind === 'imports' && edge.reason !== 'submodule' && edge.reason !== 'import.meta.glob') add('import', `${edge.to} @${line}`);
    else if (edge.kind === 'calls' && edge.resolution !== 'external') add('call', `${name(edge.from)} -> ${edge.to === null ? null : plain(edge.to)} @${line}`);
    else if (edge.kind === 'requests' && edge.resolution !== 'external') add('request', `${name(edge.from)} -> ${edge.label.replace(/\?.*$/, '').replace(/([^/])\$\{\}$/, '$1').replaceAll('${}', ':p')} @${line}`);
    else if (edge.kind === 'reads' || edge.kind === 'writes') { if (!item.path.endsWith('.sql')) add('sql', `${name(edge.from)} ${edge.kind} ${edge.label} @${line}`); }
    else if (edge.kind === 'creates' || edge.kind === 'alters' || edge.kind === 'drops') { if (item.path.endsWith('.sql')) add('ddl', `${edge.kind.slice(0, -1)} ${edge.to?.split(':')[0]} ${edge.label} @${line}`); }
    else if (edge.kind === 'mounts') add('mount', `${edge.label} -> ${edge.to === null ? null : edge.to.split('#')[0]} @${line}`);
    else if (edge.kind === 'uses-binding') add('env', `${name(edge.from)} ${edge.label} @${line}`);
    else if (edge.kind === 'tests') add('tests', edge.to!);
    else if (edge.kind === 'decides' || (edge.kind === 'references' && edge.reason === 'path in prose')) { if (item.path.endsWith('.md')) add('mentions-path', String(edge.to)); }
    else if (edge.kind === 'cites' && item.path.endsWith('.md')) add('mentions-decision', edge.label);
  }
  return out;
}

export function score(db: Database, items: Item[], labels: Label[]): Record<string, Tally> {
  const result: Record<string, Tally> = {};
  for (const type of [...DEFINES, ...DEPENDS]) result[type] = { labels: 0, found: 0, extra: 0, missed: [], extras: [] };
  items.forEach((item, at) => {
    if (item.skipped) return;
    const graph = graphKeys(db, item);
    const own = labels.filter((label) => label.item === at + 1);
    for (const [type, tally] of Object.entries(result)) {
      const want = new Set(own.filter((label) => label.type === type).map(labelKey));
      const have = graph.get(type) ?? new Set<string>();
      for (const key of want) { tally.labels += 1; if (have.has(key)) tally.found += 1; else tally.missed.push(`${at + 1} ${item.path} ${key}`); }
      for (const key of have) if (!want.has(key)) { tally.extra += 1; tally.extras.push(`${at + 1} ${item.path} ${key}`); }
    }
  });
  // A type the inventory never labels says nothing about precision.
  for (const tally of Object.values(result)) if (!tally.labels) Object.assign(tally, { extra: 0, extras: [] });
  return result;
}

const ratio = (found: number, total: number): string => (total ? `${(100 * found / total).toFixed(1)}%` : 'n/a');
export function summary(result: Record<string, Tally>): { group: string; labels: number; found: number; extra: number; recall: string; precision: string }[] {
  const row = (group: string, types: string[]) => {
    const total = types.reduce((sum, type) => ({ labels: sum.labels + result[type]!.labels, found: sum.found + result[type]!.found, extra: sum.extra + result[type]!.extra }), { labels: 0, found: 0, extra: 0 });
    return { group, ...total, recall: ratio(total.found, total.labels), precision: ratio(total.found, total.found + total.extra) };
  };
  return [...Object.keys(result).map((type) => row(type, [type])), row('ALL SYMBOLS', DEFINES), row('ALL DEPENDENCIES', DEPENDS)];
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { graph: { type: 'string' }, inventory: { type: 'string' }, misses: { type: 'boolean' } } });
  const read = (name: string): string => readFileSync(join(values.inventory!, name), 'utf8');
  const sample = JSON.parse(read('sample.json')) as { commit: string; items: Item[] };
  const labels = read('gold.jsonl').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Label);
  const db = openDatabase(values.graph!, { clock: systemClock, readOnly: true });
  const commit = db.get("SELECT value FROM info WHERE key = 'commit'")?.['value'];
  if (commit !== sample.commit) throw new Error(`the graph is at ${String(commit)}, the labels are for ${sample.commit}`);
  const result = score(db, sample.items, labels);
  console.table(summary(result));
  if (values.misses) for (const [type, tally] of Object.entries(result)) { for (const text of tally.missed) console.log(`MISS ${type} ${text}`); for (const text of tally.extras) console.log(`EXTRA ${type} ${text}`); }
}

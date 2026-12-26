/**
 * Work that can be reused between builds. Nothing here is a source of truth:
 * deleting the file changes how long a build takes and nothing else.
 */
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { AxalError, openDatabase, type Clock, type Database } from '#shared';
import { EXTRACTOR_VERSION, type FactUse } from './facts.ts';
import { extract, type Extractor } from './extract/index.ts';
import { extractPython } from './extract/python.ts';
import type { Answer, Edge, Head } from './link.ts';

export type Row3 = [key: string, head: string, uses: string];
export interface Input { key: string; kind: Extractor; text: string }
export interface LinkEntry { path: string; key: string; deps: [string, Answer][]; edges: Edge[]; dynamicCalls: number; digest: string }

export const factsKey = (kind: Extractor, blob: string): string => `${EXTRACTOR_VERSION}:${kind}:${blob}`;
const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export class BuildCache {
  private readonly db: Database;
  constructor(path: string, clock: Clock) {
    this.db = openDatabase(path, { clock });
    this.db.migrate('graph_cache', [{ id: 1, name: 'cache', sql: `
      CREATE TABLE facts (key TEXT PRIMARY KEY, head TEXT NOT NULL, uses TEXT NOT NULL) WITHOUT ROWID, STRICT;
      CREATE TABLE links (path TEXT PRIMARY KEY, key TEXT NOT NULL, digest TEXT NOT NULL, dynamic_calls INTEGER NOT NULL, deps TEXT NOT NULL, edges TEXT NOT NULL) WITHOUT ROWID, STRICT;` }]);
  }
  heads(keys: string[]): Map<string, Head> {
    const out = new Map<string, Head>();
    for (const part of chunks(keys, 2000)) for (const row of this.db.all('SELECT key, head FROM facts WHERE key IN (SELECT value FROM json_each(?))', [JSON.stringify(part)])) out.set(row['key'] as string, JSON.parse(row['head'] as string) as Head);
    return out;
  }
  uses(key: string): FactUse[] {
    const row = this.db.get('SELECT uses FROM facts WHERE key = ?', [key]);
    if (!row) throw new AxalError('GRAPH_CACHE_INCOMPLETE', key);
    return JSON.parse(row['uses'] as string) as FactUse[];
  }
  save(rows: Row3[]): void {
    for (const part of chunks(rows, 200)) this.db.run("INSERT OR REPLACE INTO facts SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)", [JSON.stringify(part)]);
  }
  links(): Map<string, Omit<LinkEntry, 'edges'>> {
    return new Map(this.db.all('SELECT path, key, digest, dynamic_calls, deps FROM links').map((row) => [row['path'] as string,
      { path: row['path'] as string, key: row['key'] as string, digest: row['digest'] as string, dynamicCalls: Number(row['dynamic_calls']), deps: JSON.parse(row['deps'] as string) as [string, Answer][] }]));
  }
  edges(path: string): Edge[] { return JSON.parse(this.db.get('SELECT edges FROM links WHERE path = ?', [path])!['edges'] as string) as Edge[]; }
  saveLinks(entries: LinkEntry[]): void {
    this.db.transaction(() => {
      for (const part of chunks(entries, 200)) this.db.run('INSERT OR REPLACE INTO links SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, value ->> 5 FROM json_each(?)',
        [JSON.stringify(part.map((entry) => [entry.path, entry.key, entry.digest, entry.dynamicCalls, JSON.stringify(entry.deps), JSON.stringify(entry.edges)]))]);
    });
  }
  close(): void { this.db.close(); }
}

/** Parses files on every core. `emit` receives finished rows in any order. */
export async function extractAll(inputs: Input[], emit: (rows: Row3[]) => void, options: { workers?: number; python?: string } = {}): Promise<void> {
  const python = inputs.filter((input) => input.kind === 'python');
  extractPython(python.map((input) => input.text), options.python).forEach(({ uses, ...head }, i) => {
    // An environment problem is not a fact about the file, so it is never cached.
    const missing = head.problems.some((problem) => problem.code === 'parser-unavailable');
    if (missing) throw new AxalError('PYTHON_UNAVAILABLE', 'python3 is needed to index Python files');
    emit([[python[i]!.key, JSON.stringify(head), JSON.stringify(uses)]]);
  });
  const rest = inputs.filter((input): input is Input & { kind: Exclude<Extractor, 'python'> } => input.kind !== 'python').sort((a, b) => b.text.length - a.text.length);
  const count = Math.min(options.workers ?? availableParallelism(), Math.ceil(rest.length / 64));
  if (count <= 1) {
    for (const { key, kind, text } of rest) { const { uses, ...head } = extract(kind, text); emit([[key, JSON.stringify(head), JSON.stringify(uses)]]); }
    return;
  }
  const queue = chunks(rest, 24);
  await Promise.all(Array.from({ length: count }, () => new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./extract/worker.ts', import.meta.url));
    const next = (): void => { const batch = queue.shift(); if (batch) worker.postMessage(batch); else void worker.terminate().then(() => resolve()); };
    worker.on('message', (rows: Row3[]) => { emit(rows); next(); });
    worker.on('error', reject);
    next();
  })));
}

/** Synthetic before/after replay. Pass a checkout of the exact reference commit as the optional argument. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { CodeGraph } from '../index.ts';

const checkout = resolve(process.argv[2] ?? join(import.meta.dirname, '../../..'));
const from = (file: string) => pathToFileURL(join(checkout, 'src/retrieval', file)).href;
const { ask } = await import(from('ask.ts')) as typeof import('../ask.ts');
const { build, corpus } = await import(from('test/corpus.ts')) as typeof import('./corpus.ts');
const Q = 'How many times does the relay queue retry a failed delivery?';
const distinct = Array.from({ length: 10_000 }, (_, i) => `${' '.repeat(Math.floor(i / 100))}${Q}${'!'.repeat(i % 100)}`);
const dir = mkdtempSync(join(tmpdir(), 'retention-bench-')), path = join(dir, 'replay.db');
const world = build(path, corpus.documents.filter((doc) => doc.id === 'r-queue' || doc.id === 'src/routes/invoices.ts'));
const file = (suffix: string) => statSync(path + suffix, { throwIfNoEntry: false })?.size ?? 0;
let cacheHits = 0, walBytes = 0, journalAfterCommitBytes = 0, graphReads = 0;
const store = new Proxy(world.store, { get(t, k) {
  if (k === 'cached') return (key: string) => { const result = t.cached(key); if (result !== undefined) cacheHits++; return result; };
  const v: unknown = Reflect.get(t, k, t);
  return typeof v === 'function' ? v.bind(t) : v;
} });

function timing(samples: number[]): { p50Ms: number; p95Ms: number } {
  const values = [...samples].sort((a, b) => a - b);
  const quantile = (k: number) => Number(values[Math.ceil(values.length * k) - 1]!.toFixed(3));
  return { p50Ms: quantile(0.5), p95Ms: quantile(0.95) };
}

async function play(questions: string[]) {
  const hitsBefore = cacheHits, latencies = [], started = performance.now();
  for (const q of questions) {
    const t = performance.now();
    const answer = await ask(q, { ...world.options, store });
    latencies.push(performance.now() - t);
    assert.equal(answer.status, 'answered');
    walBytes = Math.max(walBytes, file('-wal'));
    journalAfterCommitBytes = Math.max(journalAfterCommitBytes, file('-journal'));
  }
  return { questions: questions.length, cacheHits: cacheHits - hitsBefore, wallMs: Math.round(performance.now() - started), ...timing(latencies) };
}
const checked = (commit: string, digest?: string): CodeGraph => ({
  info: () => ({ commit, schemaVersion: 'axal.graph/1', repository: 'github:synthetic/studio',
    manifestDigest: `sha256:${'a'.repeat(64)}`, indexerVersion: 'indexer/1', ...(digest ? { digest } : {}) }),
  definition: () => {
    graphReads++;
    const path = 'src/routes/invoices.ts';
    return { commit, outcome: 'found', results: [{ id: `${path}#listInvoices`, ref: { commit, path, startLine: 6, endLine: 8 } }] };
  },
  callers: () => { graphReads++; return { commit, outcome: 'found', results: [] }; },
});
async function graphCase(label: string, graph: CodeGraph) {
  const t = performance.now(), reads = graphReads, hits = cacheHits;
  try {
    const result = await ask('What does listInvoices return?', { ...world.options, store, graph });
    return { case: label, status: result.status, ms: Number((performance.now() - t).toFixed(3)), graphReads: graphReads - reads, cacheHits: cacheHits - hits };
  } catch {
    return { case: label, status: 'refused', ms: Number((performance.now() - t).toFixed(3)), graphReads: graphReads - reads, cacheHits: cacheHits - hits };
  }
}

try {
  assert.equal(new Set(distinct).size, distinct.length);
  const cold = await play(distinct), workingSet = distinct.slice(-250);
  const repeated = await play(Array.from({ length: 4 }, () => workingSet).flat());
  const size = { entries: store.cachedAnswers, serializedUtf8Bytes: store.cachedBytes, sqliteBytes: file(''), walBytes, journalAfterCommitBytes };
  const sql = new DatabaseSync(path, { readOnly: true });
  const sqlite = Object.fromEntries(['journal_mode', 'page_size', 'page_count', 'freelist_count'].map((name) =>
    [name, Object.values(sql.prepare(`PRAGMA ${name}`).get()!)[0]]));
  sql.close();
  const first = `sha256:${'b'.repeat(64)}`, next = `sha256:${'c'.repeat(64)}`;
  const graph = [];
  graph.push(await graphCase('cold', checked(corpus.commit, first)));
  graph.push(await graphCase('warm', checked(corpus.commit, first)));
  graph.push(await graphCase('rebuild', checked(corpus.commit, next)));
  graph.push(await graphCase('different-commit', checked('d'.repeat(40), next)));
  graph.push(await graphCase('missing-digest-1', checked(corpus.commit)));
  graph.push(await graphCase('missing-digest-2', checked(corpus.commit)));
  console.log(JSON.stringify({ node: process.version, cold, repeated, size, sqlite, graph }, null, 2));
} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256, type RightsDecision } from '../../intake/index.ts';
import { find, STRATEGIES, type Strategy } from '../find.ts';
import type { EvidenceStore, Filter, SourceInput } from '../store.ts';

/**
 * How search behaves as the index grows, on an invented corpus that is the same every time.
 *
 *   node src/retrieval/test/scale.ts [1000|10000|100000] [--store <another checkout>/src/retrieval/store.ts] [--wide-files]
 *
 * Without `--store` it also times the whole `find` with the default order and with the second look, on the same index. With `--store` the same corpus and questions run on another version, which is how the table in docs/intake/SCALE.md was made. Nothing is kept.
 */
export const NOW = '2026-01-15T00:00:00Z', PURPOSE = 'internal_engineering_research', MODEL = 'seeded/1', DIMS = 256;
export const generator = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
export const EACH = 20;
/** Word 0 stands in most passages, word 4,999 in hardly any. */
const word = (r: number) => `w${Math.floor(5000 * r ** 4)}q`;

/** Every third source belongs to a project that the reader may not see. One passage in ten is the same as another, so that scores tie. */
export function sources(chunks: number, seed = 7, each = EACH): SourceInput[] {
  const next = generator(seed), copy = Array.from({ length: 5 }, () => Array.from({ length: 30 }, () => word(next())).join(' '));
  return Array.from({ length: chunks / each }, (_, s) => {
    const texts = Array.from({ length: each }, () => (next() < 0.1 ? copy[Math.floor(next() * 5)]! : Array.from({ length: 20 + Math.floor(next() * 40) }, () => word(next())).join(' ')));
    return { rightsKey: `k${s % 50}`, sourceId: `doc-${s}`, lane: 'research', scope: s % 3 ? 'open' : 'closed', revision: 'r1', contentDigest: sha256(texts.join('\n')), title: `Study ${s}`, reliability: 60, observedAt: NOW,
      chunks: texts.map((text, i) => ({ id: `doc-${s}#${i}`, text, digest: sha256(text), headingPath: [], heading: [], locator: { kind: 'lines', start: i + 1, end: i + 1 } })) } as unknown as SourceInput;
  });
}
export const decisions = (): RightsDecision[] => Array.from({ length: 50 }, (_, k) => (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => ({ id: `k${k}-${use}`, sourceKey: `k${k}`, revision: 'r1', use, verdict: 'allow', purpose: PURPOSE, evidence: ['synthetic'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-01-01T00:00:00Z', expiresAt: '2026-07-01T00:00:00Z' }))).flat();
export const filter = (): Filter => ({ reader: { principal: 'p', purpose: PURPOSE, scopes: ['open'], lanes: ['research'] }, now: NOW, ledger: [] });
export const queries = (n: number, seed = 11) => { const next = generator(seed); return Array.from({ length: n }, (_, i) => ({ text: [i % 2 ? 'w0q' : 'w3q', ...Array.from({ length: 5 }, () => word(next()))].join(' '), vector: vectorOf(next, DIMS) })); };
/** Few different values, so that equal similarities occur. */
export function vectorOf(next: () => number, dims: number): Float32Array { const v = new Float32Array(dims); for (let k = 0; k < 4; k++) v[Math.floor(next() * dims)] = 0.5; return v; }

/** Writes vectors straight into the file. Making them through a model would only measure the model. */
export function fillVectors(path: string, dims = DIMS, model = MODEL, seed = 13) {
  const d = new DatabaseSync(path), next = generator(seed), put = d.prepare('INSERT INTO vector VALUES(?,?,?)'); d.exec('BEGIN');
  for (const r of d.prepare('SELECT id FROM chunk ORDER BY id').all()) put.run(r.id as number, model, new Uint8Array(vectorOf(next, dims).buffer));
  d.exec('COMMIT'); d.close();
}

type Options = { chunks: number; path: string; vector: boolean; order?: Strategy };
const percentile = (l: number[], p: number) => [...l].sort((a, b) => a - b)[Math.min(l.length - 1, Math.floor(l.length * p))]!, mb = (n: number) => +(n / 1048576).toFixed(1);
/** In a process of its own, so that neither the build nor the other kind of search counts. */
async function measure(Store: typeof EvidenceStore, { chunks, path, vector, order }: Options) {
  const s = new Store(path), qs = queries(chunks >= 100_000 ? 24 : 60), related = (t: string) => (t === 'w3q' ? ['w1q', 'w2q'] : []);
  const go = async (q: (typeof qs)[number]) => order ? { hits: (await find(q.text, filter(), { store: s, strategy: order })).candidates.map((c) => c.hit) } : s.search(q.text, filter(), 20, vector ? { model: MODEL, query: q.vector } : undefined, { related, file: 0.5, deep: 3 });
  if (globalThis.gc) {
    // Started with so much room that nothing is collected during a search: what is used afterwards is all that was asked for.
    await go(qs[0]!); const taken: number[] = [];
    for (const q of qs.slice(0, 6)) { gc!(); const b = process.memoryUsage(); await go(q); const a = process.memoryUsage(); taken.push(a.heapUsed + a.arrayBuffers - b.heapUsed - b.arrayBuffers); }
    return { allocatedMb: mb(percentile(taken, 0.5)) };
  }
  const base = process.memoryUsage().rss, c = performance.now(); await go(qs[0]!); const cold = performance.now() - c, ms: number[] = []; let sum = '';
  for (const q of qs) { const t = performance.now(), r = await go(q); ms.push(performance.now() - t); sum = sha256(sum + JSON.stringify(r.hits.map((h) => [h.chunkId, h.score.toPrecision(12)]))); }
  return { coldMs: +cold.toFixed(1), p50Ms: +percentile(ms, 0.5).toFixed(1), p95Ms: +percentile(ms, 0.95).toFixed(1), peakAddedMb: +(process.resourceUsage().maxRSS / 1024 - base / 1048576).toFixed(0), result: sum.slice(7, 19) };
}

/** Cold vector preparation and a repeat on the same synthetic archive, in a fresh process. */
async function prepare(Store: typeof EvidenceStore, path: string) {
  const store = new Store(path), next = generator(13), rss = process.memoryUsage.rss();
  let calls = 0, largestBatch = 0;
  const embedder = {
    local: true as const, model: MODEL, dims: DIMS,
    embed: async (texts: string[]) => {
      calls++;
      largestBatch = Math.max(largestBatch, texts.length);
      return texts.map(() => vectorOf(next, DIMS));
    },
  };
  const time = () => ({ ledger: [], now: NOW });
  try {
    const start = performance.now(), embedded = await store.embedAll(embedder, time), coldMs = performance.now() - start;
    const warm = performance.now(), onRepeat = await store.embedAll(embedder, time), repeatMs = performance.now() - warm;
    return { embedded, onRepeat, calls, largestBatch, coldMs: +coldMs.toFixed(1), repeatMs: +repeatMs.toFixed(1),
      peakAddedMb: mb(process.resourceUsage().maxRSS * 1024 - rss), withVectorsMb: mb(store.bytes) };
  } finally { store.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const chunks = Number(process.argv[2] ?? 10_000), arg = (n: string) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; }, store = arg('--store'), from = store ? pathToFileURL(resolve(store)).href : new URL('../store.ts', import.meta.url).href;
  const { EvidenceStore: Store } = (await import(from)) as { EvidenceStore: typeof EvidenceStore }, inside = arg('--measure'), indexing = process.argv.includes('--index-embeddings');
  if (inside && indexing) console.log(JSON.stringify(await prepare(Store, inside)));
  else if (inside) console.log(JSON.stringify(await measure(Store, { chunks, path: inside, vector: process.argv.includes('--vector'), ...(arg('--order') ? { order: STRATEGIES[arg('--order') as 'linked'] } : {}) })));
  else {
    const each = process.argv.includes('--wide-files') ? Math.min(20_000, Math.floor(chunks / 5)) : EACH;
    const dir = mkdtempSync(join(tmpdir(), 'scale-')), path = join(dir, 'e.db');
    try {
      const t0 = performance.now(), s = new Store(path);
      s.putDecisions(decisions()); for (const x of sources(chunks, 7, each)) s.putSource(x, { purpose: PURPOSE, now: NOW, ledger: [] });
      const indexBytes = s.bytes; if (!indexing) fillVectors(path); const buildSeconds = +((performance.now() - t0) / 1000).toFixed(1), withVectors = s.bytes; s.close();
      const child = (vector: boolean, flags: string[], order?: string) => JSON.parse(execFileSync(process.execPath, ['--no-warnings', ...flags, fileURLToPath(import.meta.url), String(chunks), '--measure', path, ...(vector ? ['--vector'] : []), ...(indexing ? ['--index-embeddings'] : []), ...(store ? ['--store', store] : []), ...(order ? ['--order', order] : [])], { encoding: 'utf8' })) as object;
      const both = (vector: boolean, order?: string) => ({ ...child(vector, [], order), ...child(vector, ['--expose-gc', '--max-semi-space-size=1024', '--min-semi-space-size=1024'], order) });
      const hardware = { node: process.version, cpu: cpus()[0]?.model, cores: cpus().length, ramGb: Math.round(totalmem() / 2 ** 30) };
      const measurements = indexing ? { preparation: child(false, []) } : { scannedVectors: (chunks / each - Math.ceil(chunks / each / 3)) * each, buildSeconds, indexMb: mb(indexBytes), withVectorsMb: mb(withVectors), words: both(false), vectors: both(true), ...(store ? {} : { find: { linked: both(false, 'linked'), reranked: both(false, 'reranked') } }) };
      console.log(JSON.stringify({ chunks, dims: DIMS, chunksPerSource: each, ...measurements, ...hardware }, null, 1));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

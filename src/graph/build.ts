/** Builds the graph of one manifest. The result depends on the manifest and the code versions only, never on what was cached. */
import { copyFileSync } from 'node:fs';
import { AxalError, digestOf, openDatabase, type Clock } from '#shared';
import { ReadOnlyGit, type Manifest, type ManifestEntry } from '../mirror/index.ts';
import { BuildCache, extractAll, factsKey, type Input, type LinkEntry, type Row3 } from './cache.ts';
import { compose } from './compose.ts';
import { GRAPH_SCHEMA, type GraphInfo } from './contract.ts';
import { STUDIOOS_CONVENTIONS, type Conventions } from './conventions.ts';
import { extractorFor, type Extractor } from './extract/index.ts';
import { EXTRACTOR_VERSION } from './facts.ts';
import { LINKER_VERSION, linkFile, World, type Head } from './link.ts';
import { contentDigest, GraphWriter, type FileRow } from './store.ts';

export const INDEXER_VERSION = `${EXTRACTOR_VERSION}+${LINKER_VERSION}`;

export interface BuildOptions {
  manifest: Manifest;
  /** Supplies blob bytes. `ReadOnlyGit` in production; anything with `readBlobs` in a test. */
  source: Pick<ReadOnlyGit, 'readBlobs'>;
  cachePath: string;
  outPath: string;
  /** Graph of an earlier commit, brought forward by replacing the rows that differ. */
  previousPath?: string | null;
  conventions?: Conventions;
  clock: Clock;
  workers?: number;
  /** Rows per insert. Only affects speed; tests set it low. */
  batch?: number;
}
export interface BuildStats { files: number; parsed: number; linked: number; rewritten: number; removed: number; edges: number; ms: { extract: number; link: number; compose: number; write: number } }

function indexerOf(path: string, clock: Clock): string | null {
  const db = openDatabase(path, { clock, readOnly: true });
  try { return (db.get("SELECT value FROM info WHERE key = 'indexerVersion'")?.['value'] as string | undefined) ?? null; } finally { db.close(); }
}

export async function buildGraph(options: BuildOptions): Promise<{ info: GraphInfo; stats: BuildStats }> {
  const { manifest, clock } = options;
  const conventions = options.conventions ?? STUDIOOS_CONVENTIONS;
  const cache = new BuildCache(options.cachePath, clock);
  const timer = (): number => performance.now();
  let writer: GraphWriter | null = null;
  try {
    const started = timer();
    const wanted: { entry: ManifestEntry; kind: Extractor; key: string }[] = [];
    for (const entry of manifest.entries) {
      if (entry.path.includes('#') || entry.contentSha256 === null) continue;
      const kind = extractorFor(entry.path, entry.language);
      if (kind) wanted.push({ entry, kind, key: factsKey(kind, entry.blob) });
    }
    const byKey = cache.heads([...new Set(wanted.map((item) => item.key))]);
    const missing = new Map(wanted.filter((item) => !byKey.has(item.key)).map((item) => [item.key, item]));
    // Two extractors can want one blob, so inputs are per key and bytes per blob.
    const kinds = new Map<string, { key: string; kind: Extractor }[]>();
    for (const { entry, kind, key } of missing.values()) { const list = kinds.get(entry.blob); if (list) list.push({ key, kind }); else kinds.set(entry.blob, [{ key, kind }]); }
    const inputs: Input[] = [];
    await options.source.readBlobs([...kinds.keys()], (blob, content) => { const text = content.toString('utf8'); for (const { key, kind } of kinds.get(blob)!) inputs.push({ key, kind, text }); });
    const pending: Row3[] = [];
    await extractAll(inputs, (rows) => {
      for (const [key, head] of rows) byKey.set(key, JSON.parse(head) as Head);
      pending.push(...rows);
      if (pending.length >= 1000) cache.save(pending.splice(0));
    }, options.workers === undefined ? {} : { workers: options.workers });
    cache.save(pending);
    const extracted = timer();

    const heads = new Map<string, Head>();
    const keys = new Map<string, string>();
    for (const { entry, key } of wanted) {
      const head = byKey.get(key);
      if (!head) throw new AxalError('GRAPH_FACTS_MISSING', entry.path);
      heads.set(entry.path, head);
      keys.set(entry.path, key);
    }
    const world = new World(manifest.entries.filter((entry) => !entry.path.includes('#')).map((entry) => ({ path: entry.path, language: entry.language, role: entry.role, provenance: entry.provenance, indexed: heads.has(entry.path) })), (path) => heads.get(path) ?? null, conventions);
    const known = cache.links();
    const conventionsDigest = digestOf(conventions).slice(7, 23);
    const linked = new Map<string, Omit<LinkEntry, 'edges' | 'deps'> & { edges?: LinkEntry['edges'] }>();
    const relinked: LinkEntry[] = [];
    for (const [path, head] of heads) {
      const key = `${LINKER_VERSION}:${conventionsDigest}:${keys.get(path)!}`;
      const cached = known.get(path);
      if (cached?.key === key && cached.deps.every(([question, answer]) => world.ask(question) === answer)) { linked.set(path, cached); continue; }
      const result = linkFile(world, path, head, cache.uses(keys.get(path)!));
      const entry: LinkEntry = { path, key, ...result, digest: contentDigest(head.symbols, result.edges, result.dynamicCalls) };
      relinked.push(entry);
      linked.set(path, entry);
    }
    cache.saveLinks(relinked);
    const linkedAt = timer();
    const composed = compose(world, heads);
    const composedAt = timer();

    // A graph another indexer wrote may have other tables, so it is never brought forward.
    const previous = options.previousPath && indexerOf(options.previousPath, clock) === `${INDEXER_VERSION}+${conventionsDigest}` ? options.previousPath : null;
    if (previous) copyFileSync(previous, options.outPath);
    writer = new GraphWriter(options.outPath, clock, { copied: previous !== null, ...(options.batch === undefined ? {} : { batch: options.batch }) });
    writer.begin();
    const before = writer.digests();
    let rewritten = 0;
    let removed = 0;
    const rows: FileRow[] = [];
    for (const entry of manifest.entries) {
      const item = linked.get(entry.path);
      const digest = item?.digest ?? '';
      const old = before.get(entry.path);
      before.delete(entry.path);
      const head = heads.get(entry.path);
      rows.push({ path: entry.path, blob: entry.blob, status: entry.status, role: entry.role, language: entry.language, exclusion: entry.exclusion?.code ?? null, digest, dynamicCalls: item?.dynamicCalls ?? 0, problems: (head?.problems ?? []).map((problem) => [problem.code, problem.span[0], problem.detail]) });
      if ((old ?? '') === digest) continue;
      if (old) writer.remove(entry.path);
      if (item && head) { writer.add(entry.path, { symbols: head.symbols, edges: item.edges ?? cache.edges(entry.path) }); rewritten += 1; }
    }
    // Files a build step would write: named, so that edges to them have an end, and marked as not present.
    for (const { path } of conventions.generated) if (world.virtual(path)) rows.push({ path, blob: '', status: 'generated', role: 'source', language: null, exclusion: 'absent', digest: '', dynamicCalls: 0, problems: [] });
    for (const [path, old] of before) if (old) { writer.remove(path); removed += 1; }
    writer.files(rows);
    writer.whole(composed);
    const info: GraphInfo = {
      schemaVersion: GRAPH_SCHEMA, repository: manifest.repository, commit: manifest.commit, manifestDigest: manifest.digest, indexerVersion: `${INDEXER_VERSION}+${conventionsDigest}`,
      digest: digestOf([GRAPH_SCHEMA, manifest.digest, INDEXER_VERSION, conventionsDigest, rows.map((row) => [row.path, row.digest]), digestOf(composed.edges), digestOf(composed.endpoints)]),
    };
    writer.finish(info);
    writer = null;
    const done = timer();
    return { info, stats: { files: heads.size, parsed: missing.size, linked: relinked.length, rewritten, removed, edges: composed.edges.length, ms: { extract: Math.round(extracted - started), link: Math.round(linkedAt - extracted), compose: Math.round(composedAt - linkedAt), write: Math.round(done - composedAt) } } };
  } finally {
    writer?.abort();
    cache.close();
  }
}

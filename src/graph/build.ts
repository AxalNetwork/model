/** Builds the graph of one manifest. The result depends on the manifest and the code versions only, never on what was cached. */
import { copyFileSync } from 'node:fs';
import { AxalError, digestOf, openDatabase, type Clock, type Database } from '#shared';
import { ReadOnlyGit, type Manifest, type ManifestEntry } from '../mirror/index.ts';
import { BuildCache, extractAll, factsKey, type Input, type Row3, type SavedLink } from './cache.ts';
import { compose } from './compose.ts';
import { GRAPH_SCHEMA, type GraphInfo } from './contract.ts';
import { STUDIOOS_CONVENTIONS, type Conventions } from './conventions.ts';
import { extractorFor, type Extractor } from './extract/index.ts';
import { EXTRACTOR_VERSION } from './facts.ts';
import { LINKER_VERSION, linkFile, World, type Head } from './link.ts';
import { describeContent, GraphWriter, type FileRow } from './store.ts';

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

/** The header of an earlier graph, and how many relations of the whole repository it holds. */
function headerOf(path: string, clock: Clock): { info: Partial<GraphInfo>; edges: () => number } {
  const read = <T>(work: (db: Database) => T): T => { const db = openDatabase(path, { clock, readOnly: true }); try { return work(db); } finally { db.close(); } };
  return {
    info: read((db) => Object.fromEntries(db.all('SELECT key, value FROM info').map((row) => [row['key'], row['value']]))) as Partial<GraphInfo>,
    edges: () => read((db) => Number(db.get('SELECT count(*) AS n FROM edges WHERE whole = 1')!['n'])),
  };
}

/** Files that are linked and written together. Their facts are read at once and dropped before the next ones. */
const LINKED_TOGETHER = 200;

export async function buildGraph(options: BuildOptions): Promise<{ info: GraphInfo; stats: BuildStats }> {
  const { manifest, clock } = options;
  const conventions = options.conventions ?? STUDIOOS_CONVENTIONS;
  const conventionsDigest = digestOf(conventions).slice(7, 23);
  const indexerVersion = `${INDEXER_VERSION}+${conventionsDigest}`;
  const timer = (): number => performance.now();
  const began = timer();
  // A graph of another indexer or schema may have other tables, so it is neither copied nor brought forward.
  const earlier = options.previousPath ? headerOf(options.previousPath, clock) : null;
  const previous = earlier?.info.indexerVersion === indexerVersion && earlier.info.schemaVersion === GRAPH_SCHEMA ? options.previousPath! : null;
  // The graph is a function of the manifest and the indexer. With both the same, the earlier graph is the answer.
  if (previous && earlier!.info.manifestDigest === manifest.digest && earlier!.info.commit === manifest.commit && earlier!.info.repository === manifest.repository) {
    copyFileSync(previous, options.outPath);
    const files = manifest.entries.filter((entry) => !entry.path.includes('#') && entry.contentSha256 !== null && extractorFor(entry.path, entry.language)).length;
    return { info: earlier!.info as GraphInfo, stats: { files, parsed: 0, linked: 0, rewritten: 0, removed: 0, edges: earlier!.edges(), ms: { extract: 0, link: 0, compose: 0, write: Math.round(timer() - began) } } };
  }
  const cache = new BuildCache(options.cachePath, clock);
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
    const opening = timer();
    if (previous) copyFileSync(previous, options.outPath);
    writer = new GraphWriter(options.outPath, clock, { copied: previous !== null, ...(options.batch === undefined ? {} : { batch: options.batch }) });
    writer.begin();
    const before = writer.digests();
    let writing = timer() - opening;
    const known = cache.links();
    const linked = new Map<string, { digest: string; dynamicCalls: number }>();
    const saving: SavedLink[] = [];
    let relinked = 0;
    let rewritten = 0;
    let removed = 0;
    // Each file is written as soon as it is linked, so the edges of the repository are never all in memory.
    const paths = [...heads.keys()];
    for (let at = 0; at < paths.length; at += LINKED_TOGETHER) {
      const group = paths.slice(at, at + LINKED_TOGETHER).map((path) => {
        const key = `${LINKER_VERSION}:${conventionsDigest}:${keys.get(path)!}`;
        const cached = known.get(path);
        return { path, key, cached: cached?.key === key && cached.deps.every(([question, answer]) => world.ask(question) === answer) ? cached : null };
      });
      const uses = cache.uses(group.filter((item) => !item.cached).map((item) => keys.get(item.path)!));
      for (const { path, key, cached } of group) {
        const head = heads.get(path)!;
        const result = cached ? null : linkFile(world, path, head, uses.get(keys.get(path)!)!);
        let digest = cached?.digest;
        if (result) {
          const content = describeContent(head.symbols, result.edges, result.dynamicCalls);
          digest = content.digest;
          saving.push({ path, key, deps: result.deps, dynamicCalls: result.dynamicCalls, digest, text: content.edges });
          relinked += 1;
        }
        linked.set(path, { digest: digest!, dynamicCalls: (result ?? cached!).dynamicCalls });
        const old = before.get(path);
        if (old === digest) continue;
        const start = timer();
        if (old) writer.remove(path);
        writer.add(path, { symbols: head.symbols, edges: result?.edges ?? cache.edges(path) });
        rewritten += 1;
        writing += timer() - start;
      }
      // Each entry states what it depends on, so a build that stops here leaves entries that are still right.
      if (saving.length >= 1000) cache.saveLinks(saving.splice(0));
    }
    cache.saveLinks(saving);
    const linkedAt = timer();
    const composed = compose(world, heads);
    const composedAt = timer();

    const rows: FileRow[] = [];
    for (const entry of manifest.entries) {
      const item = linked.get(entry.path);
      const old = before.get(entry.path);
      before.delete(entry.path);
      // A file that was in the index and now is not keeps its row, without content.
      if (old && !item) writer.remove(entry.path);
      rows.push({ path: entry.path, blob: entry.blob, status: entry.status, role: entry.role, language: entry.language, exclusion: entry.exclusion?.code ?? null, digest: item?.digest ?? '', dynamicCalls: item?.dynamicCalls ?? 0, problems: (heads.get(entry.path)?.problems ?? []).map((problem) => [problem.code, problem.span[0], problem.detail]) });
    }
    // Files a build step would write: named, so that edges to them have an end, and marked as not present.
    for (const { path } of conventions.generated) if (world.virtual(path)) rows.push({ path, blob: '', status: 'generated', role: 'source', language: null, exclusion: 'absent', digest: '', dynamicCalls: 0, problems: [] });
    for (const [path, old] of before) if (old) { writer.remove(path); removed += 1; }
    writer.files(rows);
    writer.whole(composed);
    const info: GraphInfo = {
      schemaVersion: GRAPH_SCHEMA, repository: manifest.repository, commit: manifest.commit, manifestDigest: manifest.digest, indexerVersion,
      digest: digestOf([GRAPH_SCHEMA, manifest.digest, INDEXER_VERSION, conventionsDigest, rows.map((row) => [row.path, row.digest]), digestOf(composed.edges), digestOf(composed.endpoints)]),
    };
    writer.finish(info);
    writer = null;
    const done = timer();
    return { info, stats: { files: heads.size, parsed: missing.size, linked: relinked, rewritten, removed, edges: composed.edges.length, ms: { extract: Math.round(extracted - started), link: Math.round(linkedAt - extracted - writing), compose: Math.round(composedAt - linkedAt), write: Math.round(done - composedAt + writing) } } };
  } finally {
    writer?.abort();
    cache.close();
  }
}

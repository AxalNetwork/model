import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digestOf, ManualClock } from '#shared';
import { gitBlobId, type Manifest, type ManifestEntry, type PathStatus } from '../../mirror/index.ts';
import { buildGraph, type BuildStats } from '../build.ts';
import type { GraphInfo } from '../contract.ts';
import type { Conventions } from '../conventions.ts';
import { Graph } from '../query.ts';

export type Tree = Record<string, string>;
export const clock = new ManualClock('2026-01-01T00:00:00.000Z');
const LANGUAGE: Record<string, string> = { ts: 'typescript', mts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', jsx: 'jsx', py: 'python', sql: 'sql', md: 'markdown', json: 'json', toml: 'toml', yml: 'yaml' };

/** A manifest of an in-memory tree. The commit is derived from the content, so equal trees have equal commits. */
export function manifestOf(tree: Tree): Manifest {
  const entries = Object.keys(tree).sort((a, b) => (a < b ? -1 : 1)).map((path): ManifestEntry => {
    const content = Buffer.from(tree[path]!);
    const status: PathStatus = /^backend\/|^scripts\/|(?:^|\/)test\//.test(path) ? 'development-only' : 'production';
    return {
      path, mode: '100644', blob: gitBlobId(content), size: content.length, language: LANGUAGE[path.split('.').at(-1)!] ?? null, status, role: /(?:^|\/)test\//.test(path) ? 'test' : 'source',
      provenance: 'authored', shipping: 'unknown', unit: null, rule: 'fixture', reason: 'fixture', evidence: [], gates: [], contentSha256: digestOf(tree[path]!), exclusion: null,
    };
  });
  const commit = digestOf(entries.map((entry) => [entry.path, entry.blob])).slice(7, 47);
  const base = { schemaVersion: 'axal.mirror.manifest/1' as const, repository: 'fixture/repo', commit, tree: commit, policyVersion: 'fixture', policyDigest: digestOf('fixture'), entries, counts: { total: entries.length, admitted: entries.length, excluded: 0, byStatus: {} as Record<PathStatus, number> } };
  return { ...base, digest: digestOf(base) };
}

export class Workbench {
  readonly root = mkdtempSync(join(tmpdir(), 'axal-graph-'));
  private count = 0;
  private readonly open: Graph[] = [];
  /** Builds `tree`. `cache` names a cache to share; `previous` brings an earlier graph forward. */
  async build(tree: Tree, options: { cache?: string; previous?: string; conventions?: Conventions; workers?: number; batch?: number } = {}): Promise<{ graph: Graph; path: string; info: GraphInfo; stats: BuildStats }> {
    this.count += 1;
    const path = join(this.root, `graph-${this.count}.db`);
    const blobs = new Map(Object.values(tree).map((text) => { const content = Buffer.from(text); return [gitBlobId(content), content]; }));
    const built = await buildGraph({
      manifest: manifestOf(tree), clock, outPath: path, cachePath: join(this.root, `${options.cache ?? `cache-${this.count}`}.db`), previousPath: options.previous ?? null, workers: options.workers ?? 1, batch: options.batch ?? 20_000,
      ...(options.conventions ? { conventions: options.conventions } : {}),
      source: { readBlobs: async (ids, onBlob) => { for (const id of ids) onBlob(id, blobs.get(id)!); } },
    });
    const graph = new Graph(path, clock);
    this.open.push(graph);
    return { graph, path, ...built };
  }
  remove(): void { for (const graph of this.open) graph.close(); rmSync(this.root, { recursive: true, force: true }); }
}

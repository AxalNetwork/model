/** Rebuilds the synthetic repository and backlog of `fixtures/planning/`, so that anybody can replay a plan offline. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digestOf, ManualClock } from '#shared';
import { buildGraph, Graph } from '../../graph/index.ts';
import { compare, gitBlobId, type ChangedPath, type Manifest, type ManifestEntry, type PathStatus } from '../../mirror/index.ts';
import { EVIDENCE_SCHEMA, type ChangedFilesRecord, type IssueRecord, type PullRecord } from '../../github/read/index.ts';
import type { BacklogSnapshot, ClaimState, IssueFacts, PlanInput, RepositoryFacts, StudioConventions, WorkRequest } from './contract.ts';
import { readConventions } from './conventions.ts';
import { graphFacts } from './facts.ts';

export const REPOSITORY = 'fixture/studio';
export const AS_OF = '2026-01-02T00:00:00.000Z';
const FIXTURES = new URL('../../../fixtures/planning/', import.meta.url);
export type Tree = Record<string, string>;
export interface IssueSeed { number: number; title: string; state?: 'open' | 'closed'; reason?: string | null; labels?: string[]; owned?: string[]; milestone?: string; updatedAt?: string; facts?: Partial<IssueFacts> | null }
export interface PullSeed { number: number; title: string; state?: 'open' | 'closed'; files?: string[] | null; closes?: number[]; complete?: boolean }
export interface Case { about: string; request: WorkRequest; issues: IssueSeed[]; pulls: PullSeed[]; claims: ClaimState[] }

export const readTree = (): Tree => JSON.parse(readFileSync(new URL('repository.json', FIXTURES), 'utf8')) as Tree;
export const readCase = (name: string): Case => {
  if (!/^[a-z-]{1,40}$/.test(name)) throw new Error('unknown case');
  return JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf8')) as Case;
};
const LANGUAGE: Record<string, string> = { ts: 'typescript', js: 'javascript', mjs: 'javascript', jsx: 'jsx', sql: 'sql', md: 'markdown', json: 'json' };

export function manifestOf(tree: Tree, repository = REPOSITORY): Manifest {
  const entries = Object.keys(tree).sort(compare).map((path): ManifestEntry => {
    const content = Buffer.from(tree[path]!);
    const test = /(?:^|\/)test\//.test(path);
    const status: PathStatus = path === 'package-lock.json' ? 'generated' : /^documentation\/audits\//.test(path) ? 'archived' : test || /^(?:backend|scripts|documentation|\.github)\/|^[^/]+$/.test(path) ? 'development-only' : 'production';
    return { path, mode: '100644', blob: gitBlobId(content), size: content.length, language: LANGUAGE[path.split('.').at(-1)!] ?? null, status, role: test ? 'test' : path.endsWith('.md') ? 'documentation' : 'source', provenance: 'authored', shipping: 'unknown', unit: null, rule: 'fixture', reason: 'fixture', evidence: [], gates: [], contentSha256: digestOf(tree[path]!), exclusion: null };
  });
  const commit = digestOf(entries.map((entry) => [entry.path, entry.blob])).slice(7, 47);
  const base = { schemaVersion: 'axal.mirror.manifest/1' as const, repository, commit, tree: commit, policyVersion: 'fixture', policyDigest: digestOf('fixture'), entries, counts: { total: entries.length, admitted: entries.length, excluded: 0, byStatus: {} as Record<PathStatus, number> } };
  return { ...base, digest: digestOf(base) };
}

export interface World { facts: RepositoryFacts; conventions: StudioConventions; manifest: Manifest; graph: Graph; close(): void }
export async function openWorld(tree: Tree, options: { changes?: ChangedPath[]; guards?: RepositoryFacts['guards'] } = {}): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), 'axal-plan-'));
  const manifest = manifestOf(tree);
  const clock = new ManualClock(AS_OF);
  const blobs = new Map(Object.values(tree).map((text) => { const content = Buffer.from(text); return [gitBlobId(content), content]; }));
  const outPath = join(root, 'graph.db');
  await buildGraph({ manifest, clock, outPath, cachePath: join(root, 'cache.db'), workers: 1, source: { readBlobs: async (ids, onBlob) => { for (const id of ids) onBlob(id, blobs.get(id)!); } } });
  const graph = new Graph(outPath, clock);
  const read = (path: string): string | null => (Object.hasOwn(tree, path) ? tree[path]! : null);
  return { manifest, graph, facts: graphFacts({ graph, manifest, read, ...options }), conventions: readConventions(manifest, read), close: () => { graph.close(); rmSync(root, { recursive: true, force: true }); } };
}

const attribute = <T extends object>(record: T, url: string) => ({ schemaVersion: EVIDENCE_SCHEMA, repository: REPOSITORY, sourceUrl: `https://github.com/${REPOSITORY}/${url}`, observedAt: AS_OF, evidenceDigest: digestOf(record), ...record });
export const NO_FACTS: IssueFacts = { ownedPaths: [], plan: null, supersededBy: null, partOf: null, dependsOn: [] };
export function backlogOf(seed: Pick<Case, 'issues' | 'pulls' | 'claims'>, overrides: Partial<BacklogSnapshot> = {}): BacklogSnapshot {
  const at = '2026-01-01T00:00:00.000Z';
  return {
    repository: REPOSITORY, observedAt: AS_OF, claims: seed.claims, claimsComplete: true, coverage: { complete: true, gaps: [] },
    issues: seed.issues.map((item) => {
      const state = item.state ?? 'open';
      const record: IssueRecord = attribute({ type: 'issue' as const, number: item.number, title: item.title, state, stateReason: item.reason ?? null, labels: item.labels ?? [], createdAt: at, updatedAt: item.updatedAt ?? at, closedAt: state === 'closed' ? at : null }, `issues/${item.number}`);
      return { record, facts: item.facts === null ? null : { ...NO_FACTS, ownedPaths: item.owned ?? [], ...item.facts }, milestone: item.milestone ?? null };
    }),
    pulls: seed.pulls.map((item) => {
      const headSha = digestOf(item.number).slice(7, 47);
      const record: PullRecord = attribute({ type: 'pull' as const, number: item.number, title: item.title, state: item.state ?? 'open', draft: false, merged: false, labels: [], headSha, baseSha: headSha, mergeSha: null, baseRef: 'main', headRef: 'work', closes: item.closes ?? [], createdAt: at, updatedAt: at, mergedAt: null }, `pull/${item.number}`);
      const files: ChangedFilesRecord | null = item.files === null ? null : attribute({ type: 'changed-files' as const, number: item.number, headSha, files: (item.files ?? []).map((path) => ({ path, previousPath: null, status: 'modified', blob: null, additions: 1, deletions: 0 })), complete: item.complete ?? true }, `pull/${item.number}/files`);
      return { record, files };
    }),
    ...overrides,
  };
}
export const inputOf = (world: World, seed: Pick<Case, 'request' | 'issues' | 'pulls' | 'claims'>, overrides: Partial<BacklogSnapshot> = {}): PlanInput => ({ request: seed.request, facts: world.facts, conventions: world.conventions, backlog: backlogOf(seed, overrides), asOf: AS_OF });

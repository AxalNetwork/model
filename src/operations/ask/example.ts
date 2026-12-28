/** A small invented product with a snapshot, an index, rights and one failure, so that the command can be tried without StudioOS. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxalError, canonicalize, digestOf, nowUtc, toUtc, type Clock } from '#shared';
import { buildGraph } from '../../graph/index.ts';
import { observe } from '../../incidents/index.ts';
import { privateDir, type RightsDecision } from '../../intake/index.ts';
import { buildManifest, GenerationStore, ReadOnlyGit, type MirrorPolicy, STUDIOOS_POLICY } from '../../mirror/index.ts';
import { EvidenceStore, sourcesFromGit, type Reader } from '../../retrieval/index.ts';
import type { AskConfig } from './host.ts';

export const EXAMPLE_REPOSITORY = 'example/studio';
const FILES = fileURLToPath(new URL('../../../fixtures/ask/studio/', import.meta.url));
const PROJECT = 'example-engineering', PURPOSE = 'internal_engineering_research', KEY = 'example-repository';
const DAY = 86_400_000;
/** Nobody may read this one in the example, so that a refusal can be tried as well. */
const HIDDEN = 'documentation/private-notes.md';

const POLICY: MirrorPolicy = {
  version: 'example/1', repository: EXAMPLE_REPOSITORY, url: 'https://example.invalid/studio', branch: 'main', admission: { ...STUDIOOS_POLICY.admission, generatedPaths: [], privatePaths: [] }, gateSource: { path: 'wrangler.toml', table: 'vars' },
  rules: [
    { id: 'test', match: /\/test\//, status: 'development-only', role: 'test', reason: 'Tests', evidence: [] },
    { id: 'config', match: /^wrangler\.toml$/, status: 'production', role: 'config', unit: 'example-studio', reason: 'Worker configuration', evidence: [] },
    { id: 'migration', match: /\/migrations\//, status: 'production', role: 'migration', reason: 'Schema', evidence: [] },
    { id: 'source', match: /\/src\//, status: 'production', role: 'source', unit: 'example-studio', reason: 'Source', evidence: [] },
    { id: 'documentation', match: /^documentation\//, status: 'development-only', role: 'documentation', reason: 'Documents', evidence: [] },
  ],
};

export type ExampleOptions = { clock: Clock; /** Files to add or replace. Null removes one. */ files?: Record<string, string | null>; reader?: Partial<Reader>; };

/** Writes everything into `dir`, which must be new or empty and outside Git. Returns the path of the configuration. */
export async function createExample(dir: string, o: ExampleOptions): Promise<string> {
  const root = privateDir(dir);
  if (readdirSync(root).length) throw new AxalError('TARGET_EXISTS', 'the folder is not empty');
  const files = new Map<string, string>();
  for (const e of readdirSync(FILES, { recursive: true, withFileTypes: true })) if (e.isFile()) { const full = join(e.parentPath, e.name); files.set(full.slice(FILES.length).replace(/\.txt$/, ''), readFileSync(full, 'utf8')); }
  for (const [path, text] of Object.entries(o.files ?? {})) if (text === null) files.delete(path); else files.set(path, text);

  // Fixed people and times, so the commit id depends on the content only.
  const work = join(root, 'work'), source = join(root, 'source.git');
  const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env['PATH'] ?? '', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'example', GIT_COMMITTER_EMAIL: 'example@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } }).trim();
  for (const [path, text] of files) { mkdirSync(dirname(join(work, path)), { recursive: true }); writeFileSync(join(work, path), text); }
  git('init', '-q', '--bare', '-b', 'main', source);
  git(`--git-dir=${source}`, `--work-tree=${work}`, 'add', '-A');
  git(`--git-dir=${source}`, `--work-tree=${work}`, 'commit', '-q', '-m', 'Example');
  const commit = git(`--git-dir=${source}`, 'rev-parse', 'HEAD');
  rmSync(work, { recursive: true });

  const reader = new ReadOnlyGit({ gitDir: source }), graph = join(root, 'graph');
  const { manifest } = await buildManifest({ git: reader, policy: POLICY, commit, previous: null });
  await new GenerationStore(graph, o.clock).publish(manifest.repository, commit, async (out) => {
    writeFileSync(join(out, 'manifest.json'), canonicalize(manifest));
    const built = await buildGraph({ manifest, source: reader, clock: o.clock, outPath: join(out, 'graph.db'), cachePath: join(root, 'graph-cache.db'), previousPath: null, workers: 1 });
    return [{ name: 'manifest.json', commit, contentDigest: manifest.digest }, { name: 'graph.db', commit, contentDigest: built.info.digest }];
  });

  const now = nowUtc(o.clock), at = (ms: number): string => toUtc(o.clock.nowMs() + ms);
  const decisions = (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => ({ id: `example-${use}`, sourceKey: KEY, revision: commit, use, verdict: 'allow', purpose: PURPOSE, evidence: ['synthetic'], preparedBy: 'example-a', reviewer: 'example-b', decidedAt: at(-DAY), expiresAt: at(30 * DAY) }));
  const store = new EvidenceStore(join(root, 'index.sqlite'));
  try {
    store.putDecisions(decisions);
    store.putSources(sourcesFromGit(source, commit, [...files.keys()].filter((p) => p !== HIDDEN).sort(), { rightsKey: KEY, scope: PROJECT, observedAt: now }), { purpose: PURPOSE, now, ledger: [] });
  } finally { store.close(); }

  const write = (name: string, value: unknown): string => { const path = join(root, name); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); return path; };
  write('access.json', { reader: { principal: 'human:example', purpose: PURPOSE, scopes: [PROJECT], lanes: ['code', 'research', 'live'], ...o.reader }, decisions, revocations: [], repositoryKey: KEY });
  const seen = { repository: EXAMPLE_REPOSITORY, service: 'example-studio', environment: 'production' as const, releaseSha: commit, runId: 7001, attempt: 1, jobId: 9001 };
  write('operations.json', {
    scope: { repository: EXAMPLE_REPOSITORY, services: { 'example-studio': { hosts: ['studio.example.invalid'] } } },
    observations: [observe({ ...seen, work: digestOf('apply migrations'), stage: 'migration', kind: 'execution', status: 'failed', reason: 'migration-conflict', startedAt: at(-12 * 60_000), observedAt: at(-10 * 60_000), receivedAt: at(-10 * 60_000), source: 'github-job', evidenceDigest: digestOf('example job') })],
  });
  const config: AskConfig = { configVersion: '1.0.0', enabled: true, project: PROJECT, repository: EXAMPLE_REPOSITORY, commit, graph: 'graph', source: 'source.git', index: 'index.sqlite', access: 'access.json', operations: 'operations.json', observationMaxAgeMs: 3_600_000 };
  return write('ask.json', config);
}

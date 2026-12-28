/**
 * Synthetic complete runs. No run here happened on GitHub: ids, times of day and jobs are made up, and only the outcome and
 * the milliseconds of the planted runs were measured on this app.
 *
 * node src/graph/test/run-bundles.ts            replays the planted runs of the fixture and prints the report
 * node src/graph/test/run-bundles.ts --write    runs every test for every planted change again and writes the fixture
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { digestOf, toUtc } from '#shared';
import { assertionId, EVIDENCE_SCHEMA, type AssertionRecord, type EvidenceRecord, type JobRecord, type RunRecord } from '../../github/read/index.ts';
import { changedSymbols } from '../changed.ts';
import type { GraphQueries } from '../contract.ts';
import { RUN_BUNDLE_SCHEMA, RUN_STATEMENT_SCHEMA, importRun, openBundle, type RunBundle, type StatedResult } from '../replay-import.ts';
import type { CompleteRun } from '../replay-run.ts';
import { replayRuns, type RunReplay, type RunSource } from '../replay-runs.ts';
import { directoryScans, type DirectoryScans } from '../scans.ts';
import type { RankedChange } from '../rank.ts';
import type { Change } from '../recommend.ts';
import { gitBlobId } from '../../mirror/index.ts';
import { manifestOf, Workbench, type Tree } from './helpers.ts';
import { APP, REGRESSIONS, runAll } from './impact-app.ts';

export const PLANTED = new URL('../../../fixtures/graph/complete-runs/planted.json', import.meta.url);
export const EXAMPLE = new URL('../../../fixtures/graph/complete-runs/example.json', import.meta.url);
export interface Planted { schemaVersion: 'axal.planted-runs/1'; note: string; required: string[]; runs: { id: string; failing: string[]; ms: Record<string, number> }[] }

type Outcome = StatedResult['outcome'];
export interface Made {
  repository?: string; origin?: 'synthetic' | 'recorded'; event?: string; runId: number; baseSha: string; headSha: string; changes: Change[]; /** Milliseconds since 1 January 2026. */ start: number;
  /** Tests by leg and shard. */
  legs: Record<string, string[][]>;
  /** For each attempt, what did not pass. A later attempt only runs the shards that failed before. */
  attempts: Record<string, Outcome>[];
  ms?: Record<string, number | null>; required?: string[];
}
const EPOCH = Date.UTC(2026, 0, 1);
/** Seals a record as the reader of #10 does. */
export const sealed = <T extends EvidenceRecord>(record: Omit<T, 'evidenceDigest' | 'observedAt' | 'schemaVersion'>): T => { const body = { schemaVersion: EVIDENCE_SCHEMA, ...record }; return { ...body, observedAt: '2026-02-01T00:00:00.000Z', evidenceDigest: digestOf(body) } as unknown as T; };

export function makeBundle(made: Made): RunBundle {
  const { runId, headSha, baseSha } = made;
  const repository = made.repository ?? 'fixture/repo';
  const url = `https://github.com/${repository}/actions/runs/${runId}`;
  const evidence: EvidenceRecord[] = [];
  const shards: RunBundle['statement']['shards'] = [];
  const results: StatedResult[] = [];
  let begins = made.start + 1_000;
  let again = Object.entries(made.legs).flatMap(([leg, parts]) => parts.map((tests, index) => ({ leg, index: index + 1, tests })));
  made.attempts.forEach((bad, position) => {
    const attempt = position + 1;
    let ends = begins;
    const redo: typeof again = [];
    for (const [order, shard] of again.entries()) {
      const jobId = runId * 1_000 + position * 100 + order + 1;
      const job = `suite (${shard.leg}-${shard.index}-of-${made.legs[shard.leg]!.length})`;
      const outcomes = shard.tests.map((path) => ({ path, outcome: bad[`${shard.leg}:${path}`] ?? bad[path] ?? 'passed' as Outcome, ms: made.ms ? made.ms[path] ?? null : 100 }));
      const done = begins + 500 + outcomes.reduce((sum, item) => sum + (item.ms ?? 0), 0);
      const red = outcomes.some((item) => item.outcome === 'failed');
      if (red) redo.push(shard);
      ends = Math.max(ends, done);
      shards.push({ leg: shard.leg, index: shard.index, attempt, jobId, job });
      evidence.push(sealed<JobRecord>({ type: 'job', repository, sourceUrl: `${url}/job/${jobId}`, jobId, runId, attempt, headSha, name: job, status: 'completed', conclusion: red ? 'failure' : 'success', createdAt: toUtc(EPOCH + begins), startedAt: toUtc(EPOCH + begins), completedAt: toUtc(EPOCH + done), runnerAssigned: true, runnerLabels: ['ubuntu-latest'], steps: [] }));
      for (const { path, outcome, ms } of outcomes) {
        results.push({ leg: shard.leg, path, shard: shard.index, attempt, outcome, ms });
        const ran = outcome === 'passed' || outcome === 'failed';
        evidence.push(sealed<AssertionRecord>({ type: 'assertion', repository, sourceUrl: `${url}/artifacts/${runId}`, assertionId: assertionId(job, 'exit-code', path), runId, attempt, jobId, headSha, oracle: 'exit-code', outcome: outcome === 'passed' ? 'pass' : outcome === 'failed' ? 'fail' : 'skipped', subject: path, expected: '0', actual: ran ? (outcome === 'passed' ? '0' : '1') : null, artifactDigest: digestOf(['artifact', runId]) }));
      }
    }
    evidence.push(sealed<RunRecord>({ type: 'run', repository, sourceUrl: `${url}/attempts/${attempt}`, runId, attempt, workflowId: 7, workflowName: 'CI', workflowPath: '.github/workflows/ci.yml', event: made.event ?? 'push', headSha, headBranch: 'main', status: 'completed', conclusion: redo.length ? 'failure' : 'success', createdAt: toUtc(EPOCH + made.start), startedAt: toUtc(EPOCH + begins), updatedAt: toUtc(EPOCH + ends + 100) }));
    begins = ends + 1_000;
    again = redo;
  });
  return {
    schemaVersion: RUN_BUNDLE_SCHEMA, repository, evidence, reads: [{ resource: `runs:${headSha}`, coverage: { complete: true, gaps: [] }, observedAt: '2026-02-01T00:00:00.000Z' }],
    statement: {
      schemaVersion: RUN_STATEMENT_SCHEMA, origin: made.origin ?? 'synthetic', runId, baseSha, headSha, changes: made.changes, matrix: Object.entries(made.legs).map(([leg, parts]) => ({ leg, values: { suite: leg }, shards: parts.length })),
      shards, otherJobs: [], inventory: Object.entries(made.legs).map(([leg, parts]) => ({ leg, tests: parts.flat().sort() })), results, required: made.required ?? [],
    },
  };
}
export const recordOf = (bundle: unknown, graph: { commit: string; digest: string }): CompleteRun => { const { statement, store } = openBundle(bundle); try { return importRun(store, statement, graph as Parameters<typeof importRun>[2]); } finally { store.close(); } };

/** The tests of a tree in two shards, dealt out in turn. */
export const twoShards = (tests: string[]): string[][] => [tests.filter((_, index) => index % 2 === 0), tests.filter((_, index) => index % 2 === 1)];
export const testsOf = (tree: Tree): string[] => Object.keys(tree).filter((path) => path.endsWith('.test.ts')).sort();
export const changeBetween = (changes: Change[], from: Tree, to: Tree): RankedChange[] => changes.map((change) => { const symbols = changedSymbols(change.path, from[change.previousPath ?? change.path] ?? null, to[change.path] ?? null); return { ...change, ...(symbols ? { symbols: symbols.names, outside: symbols.outside } : {}) }; });

/** Graphs of trees in memory, and the changes between them, as a replay asks for them. */
export class TreeSource implements RunSource {
  private readonly built = new Map<string, { graph: GraphQueries; tree: Tree }>();
  private readonly known = new Map<string, RankedChange[]>();
  private readonly bench: Workbench;
  constructor(bench: Workbench) { this.bench = bench; }
  async add(tree: Tree): Promise<{ commit: string; digest: string }> {
    const { graph } = await this.bench.build(tree, { cache: 'runs' });
    const { commit, digest } = graph.info();
    this.built.set(commit, { graph, tree });
    return { commit, digest };
  }
  between(from: string, to: string, changes: Change[]): void { this.known.set(`${from} ${to}`, changeBetween(changes, this.built.get(from)!.tree, this.built.get(to)!.tree)); }
  async graph(commit: string): Promise<{ graph: GraphQueries; scans: DirectoryScans } | null> {
    const side = this.built.get(commit);
    if (!side) return null;
    const blobs = new Map(Object.values(side.tree).map((text) => [gitBlobId(Buffer.from(text)), Buffer.from(text)]));
    return { graph: side.graph, scans: await directoryScans(manifestOf(side.tree), { readBlobs: async (ids: string[], onBlob: (id: string, content: Buffer) => void): Promise<void> => { for (const id of ids) onBlob(id, blobs.get(id)!); } }) };
  }
  async changes(base: string, head: string): Promise<RankedChange[]> { return this.known.get(`${base} ${head}`)!; }
}

export const readPlanted = (): Planted => JSON.parse(readFileSync(PLANTED, 'utf8')) as Planted;
/** The planted runs, one an hour, each with two shards. */
export async function plantedRuns(source: TreeSource, planted: Planted): Promise<{ id: string; bundle: RunBundle; record: CompleteRun }[]> {
  const base = await source.add(APP);
  const out: { id: string; bundle: RunBundle; record: CompleteRun }[] = [];
  for (const [index, item] of REGRESSIONS.entries()) {
    const run = planted.runs.find((one) => one.id === item.id)!;
    const tree = item.edit(APP);
    const head = await source.add(tree);
    source.between(base.commit, head.commit, item.changes);
    const bundle = makeBundle({ runId: index + 1, baseSha: base.commit, headSha: head.commit, changes: item.changes, start: index * 3_600_000, legs: { unit: twoShards(testsOf(tree)) }, attempts: [Object.fromEntries(run.failing.map((path) => [path, 'failed' as const]))], ms: run.ms, required: planted.required });
    out.push({ id: item.id, bundle, record: recordOf(bundle, head) });
  }
  return out;
}

if (import.meta.main) {
  if (process.argv.includes('--write')) {
    const required = ['test/access.test.ts', 'test/unrelated.test.ts'];
    const runs = REGRESSIONS.map((item) => { const { failing, durations } = runAll(item.edit(APP)); return { id: item.id, failing, ms: Object.fromEntries(Object.entries(durations).map(([path, ms]) => [path, Math.round(ms)])) }; });
    writeFileSync(PLANTED, `${JSON.stringify({ schemaVersion: 'axal.planted-runs/1', note: 'Synthetic. Outcome and whole milliseconds of every test for every planted change of src/graph/test/impact-app.ts, each in a process of its own.', required, runs } satisfies Planted, null, 1)}\n`);
  }
  const bench = new Workbench();
  try {
    const source = new TreeSource(bench);
    const runs = await plantedRuns(source, readPlanted());
    if (process.argv.includes('--write')) writeFileSync(EXAMPLE, `${JSON.stringify(runs.find((item) => item.id === 'role')!.bundle, null, 1)}\n`);
    const report: RunReplay = await replayRuns(runs.map((item) => item.record), source);
    console.log(JSON.stringify(report, null, 2));
  } finally { bench.remove(); }
}

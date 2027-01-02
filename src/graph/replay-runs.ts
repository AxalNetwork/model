/**
 * Replays complete runs: it makes the order that could have been made before each run, and scores it with what the run found (#222).
 *
 * Nothing of the run goes into its order. `OrderInput` has no outcome and no time, the graph is of the base or of the
 * tested commit, and earlier failures come only from runs that had ended, with all their attempts, before this one was made.
 */
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import type { CommitSha } from '../mirror/index.ts';
import type { GraphQueries } from './contract.ts';
import { rankTests, suiteOrder, type ObservedRegression, type RankedChange } from './rank.ts';
import { recommendTests, TEST_NAME, type Change } from './recommend.ts';
import { compareArms, type ReplayCase, type ReplayPair } from './replay.ts';
import { changesDigest, runDurations, runLabel, verifyRun, type CompleteRun } from './replay-run.ts';
import type { DirectoryScans } from './scans.ts';

export const RUN_REPLAY_SCHEMA = 'axal.complete-run-replay/1' as const;
export const RUN_ARMS = ['byPath', 'recommended', 'ranked', 'rankedWithHistory'] as const;
export type RunArm = (typeof RUN_ARMS)[number];
export interface RunSource {
  /** The built graph of a commit, or null when there is none. */
  graph(commit: CommitSha): { graph: GraphQueries; scans?: DirectoryScans } | null | Promise<{ graph: GraphQueries; scans?: DirectoryScans } | null>;
  changes(base: CommitSha, head: CommitSha): Promise<RankedChange[]>;
}
/** Everything that an order may be made from. */
interface OrderInput { run: Pick<CompleteRun, 'repository' | 'baseSha' | 'headSha' | 'graph' | 'required'>; inventory: string[]; changes: RankedChange[]; observed: ObservedRegression[] }
export interface ReplayedRun {
  runId: number; headSha: CommitSha; manifest: Sha256Digest;
  graph: { commit: CommitSha; digest: string }; /** The graph before the change, when the first one is of the tested commit. */ before: { commit: CommitSha; digest: string } | null;
  /** From the ranking. The whole inventory runs in every arm, whatever it says. */
  scope: 'full-suite' | 'selection'; because: string[];
  required: number;
  /** Earlier runs that could be used, the pairs of a changed path and a failed test they gave, and the pairs whose test this graph does not hold any more. */
  history: { runs: number; pairs: number; lost: number };
  /** Tests of the graph that the run does not hold, and the other way round. The second kind stands last in every order. */
  notInRun: number; notInGraph: number;
  /** Digest of each order. It is made before the outcome is read. */
  orders: Record<RunArm, Sha256Digest>;
  retriesMs: number | null;
}
export type Population = { status: 'SCORED'; comparison: ReplayPair; runs: ReplayedRun[] } | { status: 'NOT_RUN'; reason: 'NO_COMPLETE_RUN' | 'NO_APPROVED_COMPLETE_HISTORY' | 'EVERY_RUN_REFUSED' };
export interface RunReplay {
  schemaVersion: typeof RUN_REPLAY_SCHEMA;
  /** The two origins are never put together. Only `recorded` can say something about a real suite. */
  synthetic: Population; recorded: Population;
  /** Runs without a score. For each of them the advice is the full suite. */
  refused: { runId: number | null; code: string; scope: 'full-suite' }[];
  digest: Sha256Digest;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
/** When every attempt was over. An attempt that ended later could have changed what is known about the run. */
const endOf = (run: CompleteRun): string => run.attempts.at(-1)!.completedAt;

async function makeOrders(input: OrderInput, source: RunSource): Promise<{ arms: Record<RunArm, Pick<ReplayCase, 'order' | 'reached'>>; facts: Pick<ReplayedRun, 'graph' | 'before' | 'scope' | 'because' | 'notInRun' | 'notInGraph'> & { lost: number; used: number } }> {
  const { run, inventory, changes } = input;
  const opened = await source.graph(run.graph.commit) ?? refuse('RUN_GRAPH_MISSING', 'the graph of this run has not been built');
  const { graph, scans } = opened;
  const info = graph.info();
  if (info.commit !== run.graph.commit || info.digest !== run.graph.digest || info.repository !== run.repository) return refuse('RUN_GRAPH_MISMATCH', 'the graph is not the one that the record binds');
  const ofBase = run.graph.commit === run.baseSha;
  const before = ofBase ? graph : (await source.graph(run.baseSha))?.graph ?? null;
  if (before && (before.info().commit !== run.baseSha || before.info().repository !== run.repository)) return refuse('RUN_GRAPH_MISMATCH', 'the earlier graph is of another repository or commit');

  const renamed = new Map(changes.flatMap((item) => (item.change === 'renamed' && item.previousPath ? [[item.previousPath, item.path] as const] : [])));
  const older = new Map([...renamed].map(([from, to]) => [to, from]));
  const suite = new Set(graph.testFiles().results.filter((path) => TEST_NAME.test(path)));
  const now = (path: string): string => (ofBase ? renamed.get(path) ?? path : path);
  const inGraph = (path: string): string => (ofBase && !suite.has(path) ? older.get(path) ?? path : !ofBase && !suite.has(path) ? renamed.get(path) ?? path : path);
  const required = run.required.map(inGraph);
  const observed = input.observed.map((item) => ({ ...item, test: inGraph(item.test) }));
  const usable = observed.filter((item) => suite.has(item.test));

  const held = new Set(inventory);
  const fit = (reached: string[], rest: string[]): Pick<ReplayCase, 'order' | 'reached'> => {
    const front = [...new Set(reached.map(now))].filter((path) => held.has(path));
    return { order: [...new Set([...front, ...rest.map(now).filter((path) => held.has(path)), ...inventory])], reached: front.length };
  };
  const options = { required, ...(before ? { before } : {}) };
  const plain = recommendTests(graph, changes.map(({ symbols: _s, outside: _o, ...change }): Change => change), options);
  const rank = (history: ObservedRegression[]) => rankTests(graph, changes, { ...options, ...(scans ? { scans } : {}), ...(history.length ? { observed: history } : {}) });
  const [ranking, informed] = [rank([]), rank(usable)];
  // A test that is only in the list because it is required was not found by any evidence.
  const found = (one: typeof ranking) => fit(one.first.filter((test) => test.evidence !== 'required').map((test) => test.path), suiteOrder(one));
  for (const one of [plain, ranking, informed]) if (one.mayWait.some((path) => required.includes(path))) return refuse('RUN_REQUIRED_WAITS', 'the advice lets a required test wait');
  return {
    arms: { byPath: { order: inventory, reached: 0 }, recommended: fit(plain.run.filter((test) => test.relation !== null).map((test) => test.path), []), ranked: found(ranking), rankedWithHistory: found(informed) },
    facts: {
      graph: { commit: info.commit, digest: info.digest }, before: before && !ofBase ? { commit: before.info().commit, digest: before.info().digest } : null, scope: ranking.scope, because: ranking.because,
      notInRun: [...suite].filter((path) => !held.has(now(path))).length, notInGraph: inventory.filter((path) => !suite.has(inGraph(path))).length, lost: observed.length - usable.length, used: usable.length,
    },
  };
}

/**
 * `approved` holds the digests of the recorded runs that a person approved. A record cannot approve itself.
 * An `AxalError` among the values stands for a record that could not be read. It becomes a refused run.
 */
export async function replayRuns(values: readonly unknown[], source: RunSource, options: { approved?: readonly string[] } = {}): Promise<RunReplay> {
  const refused: RunReplay['refused'] = [];
  const reject = (runId: number | null, error: unknown): void => { if (!(error instanceof AxalError)) throw error; refused.push({ runId, code: error.code, scope: 'full-suite' }); };
  let runs: CompleteRun[] = [];
  for (const value of values) try { if (value instanceof AxalError) throw value; runs.push(verifyRun(value)); } catch (error) {
    const id = (value as { runId?: unknown } | null | undefined)?.runId;
    reject(Number.isSafeInteger(id) ? id as number : null, error);
  }
  const drop = (code: string, when: (run: CompleteRun) => boolean): void => { for (const run of runs.filter(when)) reject(run.runId, new AxalError(code, 'refused')); runs = runs.filter((run) => !when(run)); };
  const given = { synthetic: runs.some((run) => run.origin === 'synthetic'), recorded: false };
  const approved = new Set(options.approved ?? []);
  // Two records of one run cannot both be the record, and two runs of one commit are a retry under another number.
  // They are counted before the approval, or whoever approves only one of them would choose the outcome.
  const count = (of: (run: CompleteRun) => string): Map<string, number> => { const all = new Map<string, number>(); for (const run of runs) all.set(of(run), (all.get(of(run)) ?? 0) + 1); return all; };
  const same = count((run) => `${run.repository} ${run.runId}`);
  const again = count((run) => `${run.repository} ${run.workflow.id} ${run.headSha}`);
  drop('RUN_NOT_APPROVED', (run) => run.origin === 'recorded' && !approved.has(run.digest));
  given.recorded = runs.some((run) => run.origin === 'recorded');
  drop('RUN_DUPLICATE', (run) => same.get(`${run.repository} ${run.runId}`)! > 1);
  drop('RUN_COMMIT_REPEATED', (run) => again.get(`${run.repository} ${run.workflow.id} ${run.headSha}`)! > 1);
  runs.sort((a, b) => compare(a.createdAt, b.createdAt) || a.runId - b.runId);

  const changes = new Map<CompleteRun, RankedChange[]>();
  for (const run of runs) try {
    const found = await source.changes(run.baseSha, run.headSha);
    if (found.length !== run.changes.count || changesDigest(found) !== run.changes.digest) refuse('RUN_CHANGES_MISMATCH', 'the paths between the two commits are not those of the record');
    changes.set(run, found);
  } catch (error) { reject(run.runId, error); }

  const population = async (origin: CompleteRun['origin']): Promise<Population> => {
    if (!given[origin]) return { status: 'NOT_RUN', reason: origin === 'recorded' ? 'NO_APPROVED_COMPLETE_HISTORY' : 'NO_COMPLETE_RUN' };
    const own = runs.filter((run) => run.origin === origin && changes.has(run));
    const arms: Record<RunArm, ReplayCase[]> = { byPath: [], recommended: [], ranked: [], rankedWithHistory: [] };
    const out: ReplayedRun[] = [];
    const admitted: CompleteRun[] = [];
    const required: Record<string, string[]> = {};
    for (const run of own) {
      const earlier = admitted.filter((other) => other.repository === run.repository && other.workflow.id === run.workflow.id && other.headSha !== run.headSha && endOf(other) < run.createdAt);
      const observed = earlier.flatMap((other) => runLabel(other).failing.flatMap((test) => changes.get(other)!.map((change): ObservedRegression => ({ path: change.path, test, commit: other.headSha, source: `run ${other.runId}` }))));
      const inventory = [...new Set(run.tests.map((test) => test.path))].sort(compare);
      try {
        const { repository, baseSha, headSha, graph } = run;
        const { arms: orders, facts: { lost, used, ...facts } } = await makeOrders({ run: { repository, baseSha, headSha, graph, required: run.required }, inventory, changes: changes.get(run)!, observed }, source);
        const digests = Object.fromEntries(RUN_ARMS.map((arm) => [arm, digestOf([orders[arm].order, orders[arm].reached])])) as Record<RunArm, Sha256Digest>;
        // From here on the outcome is read, and no order changes any more.
        const { durations, elapsedMs, retriesMs } = runDurations(run);
        const id = String(run.runId);
        for (const arm of RUN_ARMS) arms[arm].push({ id, label: runLabel(run), ...orders[arm], durations, elapsedMs });
        // Without a list, `compareArms` takes every test of the run as required.
        if (run.required.length) required[id] = run.required;
        out.push({ runId: run.runId, headSha, manifest: run.digest, ...facts, required: run.required.length, history: { runs: earlier.length, pairs: used, lost }, orders: digests, retriesMs });
        admitted.push(run);
      } catch (error) { reject(run.runId, error); }
    }
    return out.length ? { status: 'SCORED', comparison: compareArms(arms, required), runs: out } : { status: 'NOT_RUN', reason: 'EVERY_RUN_REFUSED' };
  };
  const [synthetic, recorded] = [await population('synthetic'), await population('recorded')];
  const body: Omit<RunReplay, 'digest'> = { schemaVersion: RUN_REPLAY_SCHEMA, synthetic, recorded, refused: refused.sort((a, b) => (a.runId ?? 0) - (b.runId ?? 0) || compare(a.code, b.code)) };
  return { ...body, digest: digestOf(body) };
}

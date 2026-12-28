/**
 * Which tests to run first after a change, with the reason for each (#97).
 *
 * This is advice about order. The whole suite stays required: the report holds
 * every test once, and it copies `scope` and `mayWait` from `recommendTests`,
 * which is the only place that can say a test may wait.
 */
import { AxalError, digestOf } from '#shared';
import type { CommitSha, Digest, SourceRef } from '../mirror/index.ts';
import type { EdgeKind, GraphQueries, QueryResult, SymbolUse } from './contract.ts';
import { recommendTests, TEST_NAME, type Change, type TestRecommendation } from './recommend.ts';
import type { DirectoryScans } from './scans.ts';

export const RANKING_SCHEMA = 'axal.test-ranking/1' as const;

/** Nearest evidence first. The order of this list is the order of the report. */
export const TEST_EVIDENCE = ['changed', 'uses-symbol', 'reads-file', 'call-chain', 'route', 'file-chain', 'observed', 'lists-directory', 'required'] as const;
export type TestEvidence = (typeof TEST_EVIDENCE)[number];

export interface RankedChange extends Change {
  /** Names of the symbols that changed, from `changedSymbols`. Absent or null when only the file is known. */
  symbols?: string[] | null;
  /** Code outside every symbol changed too, so the symbols are not the whole change. */
  outside?: boolean;
}
/** A test that failed because of a change to a path, as somebody recorded it. It must come from before the change that is ranked. */
export interface ObservedRegression { path: string; test: string; commit: CommitSha; source: string }
export interface Step { at: string; edge: EdgeKind; ref: SourceRef }
export interface Reason { evidence: TestEvidence; /** The changed path. */ path: string; text: string; distance: number | null; /** One shortest chain from the change to the test. */ chain: Step[] }
export interface RankedTest { rank: number; path: string; required: boolean; evidence: TestEvidence; distance: number | null; /** Changed paths that reach it. */ reaches: number; reasons: Reason[] }
export interface TestRanking {
  schemaVersion: typeof RANKING_SCHEMA;
  repository: string;
  commit: CommitSha;
  graphDigest: Digest;
  before: { commit: CommitSha; graphDigest: Digest } | null;
  changes: RankedChange[];
  /** From `recommendTests`, unchanged. */
  recommendation: Digest;
  scope: TestRecommendation['scope'];
  because: string[];
  mayWait: string[];
  /** Tests that some evidence reaches, in the order worth running them. */
  first: RankedTest[];
  /** Every other test in path order. They are not known to be unaffected. */
  then: string[];
  gaps: QueryResult<never>['gaps'];
  digest: Digest;
}

export interface RankOptions {
  required?: readonly string[];
  /** The graph before the change, for what the change removed. */
  before?: GraphQueries;
  observed?: readonly ObservedRegression[];
  scans?: DirectoryScans;
  /** Steps between files, as in `recommendTests`. */
  maxDistance?: number;
  /** Steps between symbols. */
  maxSteps?: number;
  /** Symbols visited for one changed path before the search stops and says so. */
  maxSymbols?: number;
}

const order = (evidence: TestEvidence): number => TEST_EVIDENCE.indexOf(evidence);
const words = (path: string): Set<string> => new Set(path.slice(path.lastIndexOf('/') + 1).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/\.(?:test|spec)\b.*$|\.\w+$/, '').split(/[^a-z]+/).filter((word) => word.length > 2));

/** Follows uses from the changed symbols towards tests, breadth first, so the first chain to a test is a shortest one. */
function chains(graph: GraphQueries, starts: string[], maxSteps: number, maxSymbols: number): { found: Map<string, { chain: Step[]; route: boolean }>; cut: boolean } {
  const found = new Map<string, { chain: Step[]; route: boolean }>();
  const seen = new Map<string, { chain: Step[]; route: boolean }>(starts.map((id) => [id, { chain: [], route: false }]));
  let frontier = [...starts];
  let cut = false;
  for (let step = 1; step <= maxSteps && frontier.length; step += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      const from = seen.get(id)!;
      const uses: QueryResult<SymbolUse> = graph.usersOf(id);
      cut ||= uses.truncated;
      for (const use of uses.results) {
        const route = from.route || use.kind === 'requests';
        const chain = [...from.chain, { at: use.from, edge: use.kind, ref: use.ref }];
        if (use.test && !found.has(use.path)) found.set(use.path, { chain, route });
        if (seen.has(use.from)) continue;
        if (seen.size >= maxSymbols) { cut = true; continue; }
        seen.set(use.from, { chain, route });
        // A module that uses a symbol at its top level is a file, and files are followed by `recommendTests`.
        if (use.from.includes('#')) next.push(use.from);
      }
    }
    frontier = next;
  }
  return { found, cut: cut || frontier.length > 0 };
}

export function rankTests(graph: GraphQueries, changes: readonly RankedChange[], options: RankOptions = {}): TestRanking {
  const info = graph.info();
  const plain = changes.map(({ symbols: _s, outside: _o, ...change }): Change => change);
  const base = recommendTests(graph, plain, { ...(options.required ? { required: options.required } : {}), ...(options.before ? { before: options.before } : {}), ...(options.maxDistance ? { maxDistance: options.maxDistance } : {}) });
  if (options.scans && options.scans.commit !== info.commit) throw new AxalError('GRAPH_COMMIT_MISMATCH', 'the directory scans are of another commit');
  const all = graph.testFiles().results.filter((path) => TEST_NAME.test(path));
  const runnable = new Set(all);
  const required = new Set(options.required ?? []);
  const reasons = new Map<string, Reason[]>();
  const gaps: TestRanking['gaps'] = [...base.gaps];
  const because = new Set(base.because);
  const add = (test: string, reason: Reason): void => {
    if (!runnable.has(test) && !(required.has(test) && reason.evidence === 'required')) return;
    const list = reasons.get(test) ?? [];
    const known = list.findIndex((other) => other.path === reason.path && other.evidence === reason.evidence);
    if (known < 0) list.push(reason); else if ((list[known]!.distance ?? Infinity) > (reason.distance ?? Infinity)) list[known] = reason;
    reasons.set(test, list);
  };
  const unfinished = new Set<string>();

  for (const change of changes) {
    const sides: { from: GraphQueries; path: string; when: string }[] = [];
    if (change.change !== 'deleted') sides.push({ from: graph, path: change.path, when: '' });
    const old = change.change === 'renamed' ? change.previousPath : change.change === 'added' ? undefined : change.path;
    if (old && options.before) sides.push({ from: options.before, path: old, when: ' before this change' });
    for (const { from, path, when } of sides) {
      let files: QueryResult<{ path: string; distance: number; via: Step[]; ref: SourceRef }>;
      try {
        const answer = from.applicableTests([path], options.maxDistance ?? 4);
        files = { ...answer, results: answer.results.map((test) => ({ path: test.path, distance: test.distance, ref: test.ref, via: test.via.map((step) => ({ at: step.path, edge: step.edge, ref: step.ref })) })) };
      } catch (error) { if (error instanceof AxalError && error.code === 'GRAPH_PATH_UNKNOWN') continue; throw error; }
      for (const test of files.results) {
        if (test.path === path) add(path, { evidence: 'changed', path, text: 'the test itself changed', distance: 0, chain: [] });
        else add(test.path, { evidence: test.distance <= 1 ? 'reads-file' : 'file-chain', path, text: test.distance <= 1 ? `imports or reads ${path}${when}` : `reaches ${path} through ${test.distance - 1} other file${test.distance === 2 ? '' : 's'}${when}`, distance: test.distance, chain: test.via });
      }
      // What a migration changes is a table, and code names the table and not the file.
      const tables = [...new Set(from.schemaOf(path).flatMap((edge) => (edge.to === null ? [] : [edge.to])))].sort();
      const starts = [...(change.symbols ?? []).map((name) => `${path}#${name}`), ...tables];
      if (!starts.length) continue;
      const { found, cut } = chains(from, starts, options.maxSteps ?? 5, options.maxSymbols ?? 4000);
      if (cut) unfinished.add(path);
      for (const [test, { chain, route }] of found) {
        const steps = chain.length;
        const what = tables.length && !change.symbols?.length ? 'a table it changes' : 'what changed';
        add(test, { evidence: route ? 'route' : steps === 1 ? 'uses-symbol' : 'call-chain', path, distance: steps, chain,
          text: route ? `sends a request that reaches ${what} in ${path}${when}` : steps === 1 ? `uses ${what} in ${path}${when}` : `calls code that reaches ${what} in ${path} in ${steps} steps${when}` });
      }
    }
    for (const scan of options.scans?.scans ?? []) for (const path of new Set([change.path, change.previousPath ?? change.path])) {
      if (!path.startsWith(scan.directory)) continue;
      const reason: Reason = { evidence: 'lists-directory', path, text: `lists files and names ${scan.directory}`, distance: path.slice(scan.directory.length).split('/').length, chain: [{ at: scan.test, edge: 'tests', ref: scan.ref }] };
      if (runnable.has(scan.test)) add(scan.test, reason);
      // A shared helper lists the files for the tests that import it.
      else for (const test of graph.applicableTests([scan.test], 1).results) add(test.path, { ...reason, text: `${reason.text}, through ${scan.test}`, chain: [...reason.chain, ...test.via.map((step) => ({ at: step.path, edge: step.edge, ref: step.ref }))] });
    }
    for (const seen of options.observed ?? []) if (seen.path === change.path || seen.path === change.previousPath) add(seen.test, { evidence: 'observed', path: seen.path, text: `failed after a change to ${seen.path} in ${seen.commit.slice(0, 12)} (${seen.source})`, distance: null, chain: [] });
  }
  if (unfinished.size) { const reason = 'changed files whose callers were not followed to the end'; gaps.push({ reason, count: unfinished.size, examples: [] }); because.add(reason); }
  if (options.scans?.unknown.length) { gaps.push({ reason: 'tests that list files of a directory no literal names', count: options.scans.unknown.length, examples: options.scans.unknown.slice(0, 3) }); }
  for (const path of required) add(path, { evidence: 'required', path, text: 'required, whatever changed', distance: null, chain: [] });

  // A file that three tests use says more about each of them than a file that three hundred use.
  const near = (reason: Reason): boolean => reason.evidence === 'uses-symbol' || reason.evidence === 'reads-file';
  const users = new Map<string, number>();
  for (const list of reasons.values()) for (const path of new Set(list.filter(near).map((reason) => reason.path))) users.set(path, (users.get(path) ?? 0) + 1);
  const named = changes.map((change) => words(change.path));
  const ranked = [...reasons].map(([path, list]) => {
    list.sort((a, b) => order(a.evidence) - order(b.evidence) || (a.distance ?? 99) - (b.distance ?? 99) || (a.path < b.path ? -1 : 1));
    const best = list[0]!;
    const own = words(path);
    const focus = [...new Set(list.filter(near).map((reason) => reason.path))].sort().reduce((sum, at) => sum + 1 / users.get(at)!, 0);
    return { path, list, best, tier: order(best.evidence), focus: Math.round(focus * 1e6), reaches: new Set(list.filter((reason) => reason.evidence !== 'required').map((reason) => reason.path)).size, seen: list.some((reason) => reason.evidence === 'observed') ? 0 : 1, shared: Math.max(0, ...named.map((set) => [...set].filter((word) => own.has(word)).length)) };
  });
  ranked.sort((a, b) => a.tier - b.tier || a.seen - b.seen || b.focus - a.focus || b.shared - a.shared || (a.best.distance ?? 99) - (b.best.distance ?? 99) || (a.path < b.path ? -1 : 1));
  const first = ranked.map((item, index): RankedTest => ({ rank: index + 1, path: item.path, required: required.has(item.path), evidence: item.best.evidence, distance: item.best.distance, reaches: item.reaches, reasons: item.list }));
  const merged = new Map<string, TestRanking['gaps'][number]>();
  for (const gap of gaps) { const known = merged.get(gap.reason); if (!known || known.count < gap.count) merged.set(gap.reason, gap); }
  const body: Omit<TestRanking, 'digest'> = {
    schemaVersion: RANKING_SCHEMA, repository: info.repository, commit: info.commit, graphDigest: info.digest,
    before: options.before ? { commit: options.before.info().commit, graphDigest: options.before.info().digest } : null,
    changes: changes.map((change) => ({ ...change })), recommendation: base.digest,
    // New evidence can only take permission away: a test that this report reaches never waits.
    scope: because.size ? 'full-suite' : base.scope, because: [...because].sort(), mayWait: because.size ? [] : base.mayWait.filter((path) => !reasons.has(path)),
    first, then: all.filter((path) => !reasons.has(path)), gaps: [...merged.values()].sort((a, b) => (a.reason < b.reason ? -1 : 1)),
  };
  return { ...body, digest: digestOf(body) };
}

/** The whole suite in the order of the report. Every test of the graph is in it once, and so is every required test. */
export const suiteOrder = (ranking: TestRanking): string[] => [...ranking.first.map((test) => test.path), ...ranking.then];

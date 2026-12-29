/**
 * Which tests a change reaches, in the order worth running them.
 *
 * The answer orders tests. It says a test can wait only when the graph has no
 * gap that could hide a link to it, and it never says that of a required test.
 */
import { AxalError, digestOf } from '#shared';
import type { CommitSha, Digest, SourceRef } from '../mirror/index.ts';
import type { GraphQueries, QueryResult } from './contract.ts';

export const RECOMMENDATION_SCHEMA = 'axal.test-recommendation/1' as const;
export interface Change { path: string; change: 'added' | 'modified' | 'deleted' | 'renamed'; previousPath?: string }
export interface RecommendedTest { path: string; required: boolean; /** Null for a required test that no link reaches. */ relation: 'changed' | 'direct' | 'transitive' | null; distance: number | null; reason: string; ref: SourceRef | null }
export interface TestRecommendation {
  schemaVersion: typeof RECOMMENDATION_SCHEMA;
  repository: string;
  commit: CommitSha;
  changes: Change[];
  /** `full-suite`: run everything, first in the given order. `selection`: the listed tests reach every link the graph knows. */
  scope: 'full-suite' | 'selection';
  /** Why the whole suite is needed. Empty for a selection. */
  because: string[];
  run: RecommendedTest[];
  /** Tests with no link to the change. Only filled for a selection, and never with a required test. */
  mayWait: string[];
  gaps: QueryResult<never>['gaps'];
  digest: Digest;
}

/** Files that decide how code is built, run or tested. Their effect is not a link between files. */
const EVERYWHERE = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|pyproject\.toml|tsconfig[^/]*\.json|wrangler[^/]*\.(?:toml|jsonc?)|(?:vite|vitest|jest|eslint|babel|playwright)\.config\.[cm]?[jt]s|Dockerfile|\.npmrc|\.nvmrc)$|^\.github\/|\.sql$/;

/** Source whose links the graph reads. Any other file can be read by a path the graph does not see. */
const LINKED = /\.(?:[cm]?[jt]sx?|py)$/i;
/** Loaded by a test runner without an import. */
const LOADED = /(?:^|\/)(?:conftest\.py|(?:global-?)?(?:setup|teardown)[^/]*\.[cm]?[jt]sx?)$|(?:^|\/)(?:tests?|__tests__|spec|e2e)\//i;
export const TEST_NAME = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.py$/i;

export function recommendTests(graph: GraphQueries, changes: readonly Change[], options: { required?: readonly string[]; /** The graph before the change, for files it removed. */ before?: GraphQueries; maxDistance?: number } = {}): TestRecommendation {
  if (!changes.length) throw new AxalError('INVALID_INPUT', 'no changed path was given');
  const info = graph.info();
  if (options.before && options.before.info().repository !== info.repository) throw new AxalError('GRAPH_REPOSITORY_MISMATCH', 'the earlier graph is of another repository');
  const tests = graph.testFiles();
  const all = new Set(tests.results);
  const because = new Set<string>();
  const gaps: TestRecommendation['gaps'] = [...tests.gaps];
  const required = new Set(options.required ?? []);
  const found = new Map<string, RecommendedTest>();
  const keep = (item: RecommendedTest): void => { const known = found.get(item.path); if (!known || (known.distance ?? Infinity) > (item.distance ?? Infinity)) found.set(item.path, item); };
  if (tests.truncated) because.add('the list of tests is longer than one answer holds');

  const reach = (from: GraphQueries, path: string, when: string): boolean => {
    let answer;
    try { answer = from.applicableTests([path], options.maxDistance ?? 4); } catch (error) { if (error instanceof AxalError && error.code === 'GRAPH_PATH_UNKNOWN') return false; throw error; }
    for (const test of answer.results) if (all.has(test.path)) keep({ path: test.path, required: required.has(test.path), relation: test.path === path ? 'changed' : test.relation, distance: test.path === path ? 0 : test.distance, reason: test.path === path ? 'the test itself changed' : `${test.relation === 'direct' ? 'imports or reads' : `reaches in ${test.distance} steps`} ${path}${when}`, ref: test.ref });
    gaps.push(...answer.gaps);
    if (answer.gaps.length) because.add('links that could reach more tests are not known');
    if (answer.truncated) because.add('more tests are reached than one answer holds');
    return true;
  };
  for (const change of changes) {
    if (EVERYWHERE.test(change.path) || (change.previousPath && EVERYWHERE.test(change.previousPath))) because.add(`${change.path} can change how everything builds, runs or stores data`);
    for (const path of [change.path, ...(change.previousPath ? [change.previousPath] : [])]) {
      if (!LINKED.test(path)) because.add(`${path} is not source code, so a test can read it by a path the graph does not see`);
      else if (LOADED.test(path) && !TEST_NAME.test(path)) because.add(`${path} can be loaded by the test runner without an import`);
    }
    if (change.change !== 'deleted' && !reach(graph, change.path, '')) because.add(`${change.path} is not in the graph`);
    const old = change.change === 'deleted' ? change.path : change.change === 'renamed' ? change.previousPath : undefined;
    if (change.change === 'renamed' && !old) because.add(`the earlier name of ${change.path} was not given`);
    if (old && !(options.before && reach(options.before, old, ' before this change'))) because.add(`what used ${old} before this change is not known`);
  }
  for (const path of required) {
    if (!all.has(path)) because.add(`the required test ${path} is not in the graph`);
    if (!found.has(path)) keep({ path, required: true, relation: null, distance: null, reason: 'required, whatever changed', ref: null });
  }
  if (!all.size) because.add('the graph holds no tests');
  const order = (item: RecommendedTest): number => item.distance ?? 1000;
  const run = [...found.values()].sort((a, b) => order(a) - order(b) || Number(b.required) - Number(a.required) || (a.path < b.path ? -1 : 1));
  const scope = because.size ? 'full-suite' as const : 'selection' as const;
  const merged = new Map<string, TestRecommendation['gaps'][number]>();
  for (const gap of gaps) { const known = merged.get(gap.reason); if (!known || known.count < gap.count) merged.set(gap.reason, gap); }
  const answer: Omit<TestRecommendation, 'digest'> = {
    schemaVersion: RECOMMENDATION_SCHEMA, repository: info.repository, commit: info.commit, changes: [...changes], scope, because: [...because].sort(), run,
    mayWait: scope === 'selection' ? [...all].filter((path) => !found.has(path)).sort() : [], gaps: [...merged.values()].sort((a, b) => (a.reason < b.reason ? -1 : 1)),
  };
  return { ...answer, digest: digestOf(answer) };
}

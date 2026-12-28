/**
 * node src/graph/cli.ts build --git-dir DIR --out DIR [--commit SHA] [--offline] [--full]
 * node src/graph/cli.ts rank FROM_SHA TO_SHA --git-dir DIR --out DIR    (tests to run first after a change. The graph of either commit must be built; both are used when both are)
 * node src/graph/cli.ts schema BASE_SHA CANDIDATE_SHA --git-dir DIR --out DIR [--text] [--all]    (what a change of the D1 schema breaks. `src/workflows/map/cli.ts schema` also reads the guards)
 * node src/graph/cli.ts replay HISTORY.json PIN --git-dir DIR --out DIR   (how good the order was for past changes. The label is the tests that a change edited)
 * node src/graph/cli.ts import-run BUNDLE.json --out DIR [--commit SHA]    (the record of one complete run, bound to the graph of its head, its base or the given commit. docs/graph/REPLAY.md)
 * node src/graph/cli.ts replay-runs [RUN.json …] [--git-dir DIR --out DIR] [--approved DIGEST …]    (how good the order was for complete runs. Without an approved recorded run, real figures are NOT_RUN)
 * node src/graph/cli.ts info|definition|references|callers|impact|tests|decisions|table|route --out DIR [--commit SHA] [NAME|ID|PATH …]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AxalError, canonicalize, systemClock } from '#shared';
import { buildManifest, GenerationStore, ReadOnlyGit, STUDIOOS_POLICY, sync, verifyManifest, type Manifest } from '../mirror/index.ts';
import { buildGraph } from './build.ts';
import { Graph } from './query.ts';
import { changesBetween, replayHistory, type HistoryPin } from './history.ts';
import { rankTests } from './rank.ts';
import { compareArms } from './replay.ts';
import { importRun, openBundle } from './replay-import.ts';
import { replayRuns } from './replay-runs.ts';
import { directoryScans } from './scans.ts';
import { STUDIOOS_DATABASES } from './schema/databases.ts';
import { schemaImpact } from './schema/impact.ts';
import { renderSchemaImpact } from './schema/render.ts';
import { openSide } from './sides.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'git-dir': { type: 'string' }, out: { type: 'string' }, commit: { type: 'string' }, offline: { type: 'boolean' }, full: { type: 'boolean' }, all: { type: 'boolean' }, text: { type: 'boolean' }, approved: { type: 'string', multiple: true },
} });
const need = (name: 'git-dir' | 'out'): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const print = (value: unknown): void => { console.log(JSON.stringify(value, null, 2)); };
const [command = '', ...rest] = positionals;
/** A run needs no graph to be refused, so this comes before anything opens one. */
const readJson = (path: string): unknown => { try { return JSON.parse(readFileSync(path, 'utf8')) as unknown; } catch { throw new AxalError('RUN_FILE_INVALID', 'a file cannot be read as JSON'); } };
if (command === 'replay-runs' && !rest.length) { print(await replayRuns([], { graph: () => null, changes: async () => [] })); process.exit(0); }

const store = new GenerationStore(need('out'), systemClock);
const active = store.current();

if (command === 'import-run') {
  const { statement, store: evidence } = openBundle(readJson(rest[0] ?? ''));
  try {
    const { headSha, baseSha } = statement as { headSha?: string; baseSha?: string };
    const side = [values.commit, headSha, baseSha].filter((commit, index) => (values.commit ? index === 0 : /^[0-9a-f]{40}$/.test(commit ?? ''))).map((commit) => openSide(need('out'), commit!, systemClock)).find((one) => one !== null);
    if (!side) throw new AxalError('RUN_GRAPH_MISSING', 'no graph of the tested commit or its base has been built');
    const { commit, digest } = side.graph.info();
    print(importRun(evidence, statement, { commit, digest: digest as `sha256:${string}` }));
  } finally { evidence.close(); }
} else if (command === 'replay-runs') {
  const git = new ReadOnlyGit({ gitDir: need('git-dir') });
  const sides = new Map<string, Awaited<ReturnType<Parameters<typeof replayRuns>[1]['graph']>>>();
  print(await replayRuns(rest.map((path) => { try { return readJson(path); } catch (error) { return error; } }), {
    graph: async (commit) => {
      if (!sides.has(commit)) { const side = openSide(need('out'), commit, systemClock); sides.set(commit, side && { graph: side.graph, scans: await directoryScans(side.manifest, git) }); }
      return sides.get(commit)!;
    },
    changes: (base, head) => changesBetween(git, git.commit(base), git.commit(head)),
  }, { approved: values.approved ?? [] }));
} else if (command === 'build') {
  const git = new ReadOnlyGit({ gitDir: need('git-dir') });
  const previous = active?.artifacts['manifest.json'] ? JSON.parse(readFileSync(store.path(active.id, 'manifest.json'), 'utf8')) as Manifest : null;
  if (previous) verifyManifest(previous);
  const synced = values.offline ? null : sync(git, STUDIOOS_POLICY, previous?.commit ?? null);
  const commit = git.commit(values.commit ?? synced?.commit ?? 'HEAD');
  const { manifest } = await buildManifest({ git, policy: STUDIOOS_POLICY, commit, previous });
  // `--full` ignores every earlier result. Its digest must equal the incremental one.
  const scratch = values.full ? mkdtempSync(join(need('out'), 'full-')) : null;
  try {
    let stats: unknown;
    const generation = await store.publish(manifest.repository, commit, async (dir) => {
      writeFileSync(join(dir, 'manifest.json'), canonicalize(manifest));
      const built = await buildGraph({ manifest, source: git, clock: systemClock, outPath: join(dir, 'graph.db'), cachePath: join(scratch ?? need('out'), 'graph-cache.db'), previousPath: !values.full && active?.artifacts['graph.db'] ? store.path(active.id, 'graph.db') : null });
      stats = { ...built.info, ...built.stats };
      return [{ name: 'manifest.json', commit, contentDigest: manifest.digest }, { name: 'graph.db', commit, contentDigest: built.info.digest }];
    });
    print({ generation: generation.id, stats });
  } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
} else if (command === 'rank' || command === 'replay' || command === 'schema') {
  const git = new ReadOnlyGit({ gitDir: need('git-dir') });
  const at = (commit: string): ReturnType<typeof openSide> => openSide(need('out'), commit, systemClock);
  const started = performance.now();
  const cost = (): { ms: number; peakMemoryMb: number } => ({ ms: Math.round(performance.now() - started), peakMemoryMb: process.resourceUsage().maxRSS >> 10 });
  if (command === 'rank') {
    const [from, to] = [git.commit(rest[0] ?? ''), git.commit(rest[1] ?? '')];
    const [before, after] = [at(from), at(to)];
    if (!after) throw new Error(`no graph of ${to} has been built`);
    const ranking = rankTests(after.graph, await changesBetween(git, from, to), { scans: await directoryScans(after.manifest, git), ...(before ? { before: before.graph } : {}) });
    // The cost stays outside the report, so the same commits give the same report.
    print({ ranking, cost: cost() });
  } else if (command === 'schema') {
    const [from, to] = [at(git.commit(rest[0] ?? '')), at(git.commit(rest[1] ?? ''))];
    if (!from || !to) throw new Error('the graphs of both commits must be built');
    const report = await schemaImpact({ ...from, source: git }, { ...to, source: git }, { rules: STUDIOOS_DATABASES, everything: values.all ?? false });
    if (values.text) console.log(renderSchemaImpact(report)); else print({ report, cost: cost() });
  } else {
    const history = (JSON.parse(readFileSync(rest[0] ?? '', 'utf8')) as { pins: HistoryPin[] }).pins.find((item) => item.pin.startsWith(rest[1] ?? '?'));
    const pin = history && at(history.pin);
    if (!history || !pin) throw new Error('that pin is not in the history, or its graph has not been built');
    const { cases, skipped, set } = await replayHistory(pin.graph, pin.manifest, git, history);
    print({ pin: history.pin, set, skipped, comparison: compareArms(cases), cost: cost() });
  }
} else {
  if (!active?.artifacts['graph.db']) throw new Error('no graph has been built');
  const graph = new Graph(store.path(active.id, 'graph.db'), systemClock);
  if (values.commit) graph.at(values.commit);
  const first = rest[0] ?? '';
  switch (command) {
    case 'info': print(graph.info()); break;
    case 'definition': print(graph.definition({ name: first, ...(rest[1] ? { path: rest[1] } : {}), includeNonProduction: values.all ?? false })); break;
    case 'references': print(graph.references(first)); break;
    case 'callers': print(graph.callers(first)); break;
    case 'impact': print(graph.impactedFiles(rest)); break;
    case 'tests': print(graph.applicableTests(rest)); break;
    case 'decisions': print(graph.decisions(first)); break;
    case 'table': print(graph.tableHistory(first)); break;
    case 'page': print(graph.pages(rest[0])); break;
    case 'deployments': print(graph.deployments(rest[0])); break;
    case 'route': print(graph.route(first, rest[1] ?? '/')); break;
    default: throw new Error(`unknown command: ${command}`);
  }
}

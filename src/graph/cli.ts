/**
 * node src/graph/cli.ts build --git-dir DIR --out DIR [--commit SHA] [--offline] [--full]
 * node src/graph/cli.ts rank FROM_SHA TO_SHA --git-dir DIR --out DIR    (tests to run first after a change. The graph of either commit must be built; both are used when both are)
 * node src/graph/cli.ts schema BASE_SHA CANDIDATE_SHA --git-dir DIR --out DIR [--text] [--all]    (what a change of the D1 schema breaks. `src/workflows/map/cli.ts schema` also reads the guards)
 * node src/graph/cli.ts replay HISTORY.json PIN --git-dir DIR --out DIR   (how good the order was for past changes)
 * node src/graph/cli.ts info|definition|references|callers|impact|tests|decisions|table|route --out DIR [--commit SHA] [NAME|ID|PATH …]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalize, systemClock } from '#shared';
import { buildManifest, GenerationStore, ReadOnlyGit, STUDIOOS_POLICY, sync, verifyManifest, type Manifest } from '../mirror/index.ts';
import { buildGraph } from './build.ts';
import { Graph } from './query.ts';
import { changesBetween, replayHistory, type HistoryPin } from './history.ts';
import { rankTests } from './rank.ts';
import { scoreReplay } from './replay.ts';
import { directoryScans } from './scans.ts';
import { STUDIOOS_DATABASES } from './schema/databases.ts';
import { schemaImpact } from './schema/impact.ts';
import { renderSchemaImpact } from './schema/render.ts';
import { openSide } from './sides.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'git-dir': { type: 'string' }, out: { type: 'string' }, commit: { type: 'string' }, offline: { type: 'boolean' }, full: { type: 'boolean' }, all: { type: 'boolean' }, text: { type: 'boolean' },
} });
const need = (name: 'git-dir' | 'out'): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const print = (value: unknown): void => { console.log(JSON.stringify(value, null, 2)); };
const [command = '', ...rest] = positionals;
const store = new GenerationStore(need('out'), systemClock);
const active = store.current();

if (command === 'build') {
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
    print({ pin: history.pin, set, skipped, byPath: scoreReplay(cases.byPath), current: scoreReplay(cases.current), ranked: scoreReplay(cases.ranked), cost: cost() });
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

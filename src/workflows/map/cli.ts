/**
 * Reads one built graph and one mirror, and writes only to standard output.
 *
 *   node src/workflows/map/cli.ts trace POST /api/deals/1/export --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts standing POST /api/deals/1/export --graph graph.db --git-dir mirror.git    (built, planned and not known, and whether each statement stays with one tenant)
 *   node src/workflows/map/cli.ts cases POST /api/deals/1/export --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts analyse POST /api/deals/1/export --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts ask "who calls requireAuth" --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts check TRACE.json --graph graph.db --git-dir mirror.git     (exit code 3 when the trace is stale)
 *   node src/workflows/map/cli.ts diff BEFORE.json AFTER.json                                (exit code 3 when a guard was weakened or must be read again)
 *   node src/workflows/map/cli.ts cover 0/4 --graph graph.db --git-dir mirror.git > part-0.json    (every route of the Worker, in four parts)
 *   node src/workflows/map/cli.ts coverage part-*.json --graph graph.db                         (the parts as one report; `--lists` also names routes without a found check)
 *   node src/workflows/map/cli.ts chain POST /api/deals/1/export --graph graph.db --git-dir mirror.git     (from the page to the tests, with what is open; `--json` for the record)
 *   node src/workflows/map/cli.ts chains 0/4 200 --graph graph.db --git-dir mirror.git > chains-0.json    (a fixed sample of endpoints, in parts)
 *   node src/workflows/map/cli.ts chained chains-*.json                                      (the parts as one table)
 *   node src/workflows/map/cli.ts rows POST /api/deals/1/export --graph graph.db --git-dir mirror.git      (where the values come from that choose each changed row)
 *   node src/workflows/map/cli.ts sweep 0/4 --graph graph.db --git-dir mirror.git > rows-0.json    (the same for every changing endpoint, in four parts)
 *   node src/workflows/map/cli.ts swept rows-*.json                                          (the parts as one report; `--lists` also names endpoints)
 *   node src/workflows/map/cli.ts claims documentation/architecture/route-map/canvases/ --graph graph.db --git-dir mirror.git    (what documents say, beside what is served)
 *   node src/workflows/map/cli.ts schema BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git    (what a D1 schema change breaks, down to the guards of each route; `--json` for the record)
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import { answerQuestion, Graph, openSide, renderSchemaImpact, schemaImpact, STUDIOOS_DATABASES, type SchemaImpact } from '../../graph/index.ts';
import { ReadOnlyGit } from '../../mirror/index.ts';
import { coverRoutes, joinCoverage, platformSurface, renderCoverage, summarizeCoverage, type RouteCoverage } from './coverage.ts';
import { buildCapabilities, compareCapabilities, type CapabilitySnapshot } from './capabilities.ts';
import { analyseWorkflow, renderAnalysis } from './analyst.ts';
import { boundaryReader } from './boundary.ts';
import { checkClaims, readClaims, renderClaims, type CheckedClaim } from './claims.ts';
import type { WorkflowTrace } from './contract.ts';
import { isolationOf, standingOf } from './isolation.ts';
import { evidenceChain, renderChain, requestChain } from './chain.ts';
import { renderChainSample, sampleChains, type ChainSample } from './chains.ts';
import { rowTies } from './rows.ts';
import { joinSweeps, renderSweep, sweepRows, type Sweep } from './sweep.ts';
import { traceWorkflow } from './trace.ts';
import { assertTrace, contractCases, diffTraces, routeChecks, validateTrace } from './verify.ts';

/** Planning documents of StudioOS that name pages and requests. */
const ROUTE_MAP = 'documentation/architecture/route-map/canvases/';
const { values, positionals } = parseArgs({ allowPositionals: true, options: { graph: { type: 'string' }, out: { type: 'string' }, 'git-dir': { type: 'string' }, app: { type: 'string', default: 'cloudflare-worker/src/index.ts#app' }, json: { type: 'boolean' }, 'schema-report': { type: 'string' }, lists: { type: 'boolean' } } });
const [command = '', first = '', second = ''] = positionals;
const need = (name: 'graph' | 'git-dir' | 'out'): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const print = (value: unknown): void => { console.log(JSON.stringify(value, null, 2)); };
const load = (path: string): WorkflowTrace => { const trace = JSON.parse(readFileSync(path, 'utf8')) as WorkflowTrace; assertTrace(trace); return trace; };

/** Rows of the documents under a folder, compared with what this commit serves. */
async function claimsIn(graph: Graph, git: ReadOnlyGit, folder: string): Promise<CheckedClaim[]> {
  const tree = git.listTree(graph.info().commit);
  const documents = tree.filter((entry) => entry.path.startsWith(folder) && /\.md$/.test(entry.path) && !/README\.md$/.test(entry.path));
  const text = new Map<string, string>();
  await git.readBlobs(documents.map((entry) => entry.id), (id, content) => { text.set(id, content.toString('utf8')); });
  return checkClaims(documents.flatMap((entry) => readClaims(entry.path, text.get(entry.id) ?? '')), graph, tree.map((entry) => entry.path));
}

if (command === 'capabilities') {
  const graph = new Graph(need('graph'), systemClock);
  try {
    const source = new ReadOnlyGit({ gitDir: need('git-dir') });
    print(await buildCapabilities(JSON.parse(readFileSync(first, 'utf8')), { graph, source, clock: systemClock }));
  } finally { graph.close(); }
} else if (command === 'capability-diff') {
  const loadSnapshot = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as CapabilitySnapshot;
  const impact = values['schema-report'] ? JSON.parse(readFileSync(values['schema-report'], 'utf8')) as SchemaImpact : undefined;
  print(compareCapabilities(loadSnapshot(first), loadSnapshot(second), impact));
} else if (command === 'diff') {
  const diff = diffTraces(load(first), load(second));
  print(diff);
  if (diff.weakened.length || diff.review.length) process.exitCode = 3;
} else if (command === 'schema') {
  const git = new ReadOnlyGit({ gitDir: need('git-dir') });
  const [from, to] = [first, second].map((rev) => openSide(need('out'), git.commit(rev), systemClock));
  if (!from || !to) throw new Error('the graphs of both commits must be built');
  try {
    const report = await schemaImpact({ ...from, source: git }, { ...to, source: git }, { rules: STUDIOOS_DATABASES, boundaries: boundaryReader(to.graph, git) });
    if (values.json) print(report); else console.log(renderSchemaImpact(report));
    if (report.counts.definite) process.exitCode = 3;
  } finally { from.graph.close(); to.graph.close(); }
} else if (command === 'cover') {
  const [, part = '0', of = '1'] = /^(\d+)\/([1-9]\d*)$/.exec(first) ?? [];
  const graph = new Graph(need('graph'), systemClock);
  try { process.stdout.write(`${JSON.stringify(await coverRoutes({ graph, source: new ReadOnlyGit({ gitDir: need('git-dir') }), app: values.app, part: Number(part), of: Number(of), onRoute: (done, all) => { if (done % 100 === 0) process.stderr.write(`${done} of ${all}\n`); } }))}\n`); } finally { graph.close(); }
} else if (command === 'sweep') {
  const [, part = '0', of = '1'] = /^(\d+)\/([1-9]\d*)$/.exec(first) ?? [];
  const graph = new Graph(need('graph'), systemClock);
  try { process.stdout.write(`${JSON.stringify(await sweepRows({ graph, source: new ReadOnlyGit({ gitDir: need('git-dir') }), part: Number(part), of: Number(of), onRoute: (done, all) => { if (done % 100 === 0) process.stderr.write(`${done} of ${all}\n`); } }))}\n`); } finally { graph.close(); }
} else if (command === 'chains') {
  const [, part = '0', of = '1'] = /^(\d+)\/([1-9]\d*)$/.exec(first) ?? [];
  const graph = new Graph(need('graph'), systemClock);
  try { process.stdout.write(`${JSON.stringify(await sampleChains({ graph, source: new ReadOnlyGit({ gitDir: need('git-dir') }), clock: systemClock, size: Number(second) || 200, part: Number(part), of: Number(of) }))}\n`); } finally { graph.close(); }
} else if (command === 'chained') {
  console.log(renderChainSample(positionals.slice(1).map((path) => JSON.parse(readFileSync(path, 'utf8')) as ChainSample)));
} else if (command === 'swept') {
  const sweep = joinSweeps(positionals.slice(1).map((path) => JSON.parse(readFileSync(path, 'utf8')) as Sweep));
  console.log(renderSweep(sweep, { lists: values.lists ?? false }));
} else if (command === 'coverage') {
  const coverage = joinCoverage(positionals.slice(1).map((path) => JSON.parse(readFileSync(path, 'utf8')) as RouteCoverage));
  const graph = new Graph(need('graph'), systemClock).at(coverage.commit);
  try { const report = { summary: summarizeCoverage(coverage), surface: platformSurface(graph), requests: graph.unresolved('requests') }; if (values.json) print(report); else console.log(renderCoverage(coverage, report, { lists: values.lists ?? false })); } finally { graph.close(); }
} else if (command === 'claims') {
  const graph = new Graph(need('graph'), systemClock);
  try { const checked = await claimsIn(graph, new ReadOnlyGit({ gitDir: need('git-dir') }), first); if (values.json) print(checked); else console.log(renderClaims(checked, graph.info().commit)); } finally { graph.close(); }
} else if (['trace', 'cases', 'rows', 'chain', 'standing', 'analyse', 'ask', 'check'].includes(command)) {
  const graph = new Graph(need('graph'), systemClock);
  const source = new ReadOnlyGit({ gitDir: need('git-dir') });
  try {
    if (command === 'chain') { const chain = await evidenceChain({ method: first, path: second }, { graph, source, clock: systemClock }); if (values.json) print(chain); else console.log(renderChain(chain)); } else if (command === 'ask') print(await answerQuestion(graph, first, { checks: routeChecks(graph, source), chain: requestChain(graph, source, systemClock) }));
    else if (command === 'check') { const check = await validateTrace(load(first), graph, source); print(check); if (check.status === 'stale') process.exitCode = 3; } else {
      const trace = await traceWorkflow({ method: first, path: second }, { graph, source });
      if (command === 'rows') print(await rowTies(trace, { graph, source })); else if (command === 'standing') { const isolation = isolationOf(trace, graph); print({ standing: standingOf(trace, isolation, await claimsIn(graph, source, ROUTE_MAP)), isolation }); } else if (command === 'analyse') { const analysis = analyseWorkflow(trace, { overlap: null }); print({ analysis, reading: renderAnalysis(analysis, trace, { overlap: null }) }); } else print(command === 'trace' ? trace : contractCases(trace));
    }
  } finally { graph.close(); }
} else throw new Error('use capabilities, capability-diff, trace, cases, rows, chain, chains, chained, sweep, swept, standing, analyse, ask, check, diff, schema, cover, coverage or claims');

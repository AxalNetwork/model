/**
 * Prints a plan as JSON. It reads files and writes only to standard output.
 *
 * node src/planning/spec/cli.ts replay CASE            one case of fixtures/planning
 * node src/planning/spec/cli.ts plan --git-dir DIR --graph DB --manifest FILE --request FILE --backlog FILE --as-of TIME [--trace FILE ...]
 *   Each --trace is a workflow trace of the same commit. It tells the plan who may call that route.
 * node src/planning/spec/cli.ts outcome --git-dir DIR --graph DB --manifest FILE --outcome FILE --capabilities FILE --backlog FILE --as-of TIME
 * node src/planning/spec/cli.ts reconcile --backlog FILE --as-of TIME   what waits on what, likely duplicates and records that disagree
 * node src/planning/spec/cli.ts compare BEFORE AFTER   two saved plans
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import { Graph } from '../../graph/index.ts';
import { routeAccess, type CapabilitySnapshot, type StudioContractAudit, type WorkflowTrace } from '../../workflows/map/index.ts';
import { ReadOnlyGit, verifyManifest, type Manifest } from '../../mirror/index.ts';
import type { BacklogSnapshot, Plan, WorkRequest } from './contract.ts';
import { CONVENTION_FILES, readConventions } from './conventions.ts';
import { graphFacts, preload } from './facts.ts';
import { planOutcome } from './outcome.ts';
import { plan } from './plan.ts';
import { reconcileBacklog } from './reconcile.ts';
import { comparePlans } from './revise.ts';
import { inputOf, openWorld, readCase, readTree } from './replay.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'git-dir': { type: 'string' }, graph: { type: 'string' }, manifest: { type: 'string' }, request: { type: 'string' }, outcome: { type: 'string' }, capabilities: { type: 'string' }, 'contract-audit': { type: 'string' }, backlog: { type: 'string' }, 'as-of': { type: 'string' }, trace: { type: 'string', multiple: true, default: [] as string[] } } });
const need = (name: Exclude<keyof typeof values, 'trace'>): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const print = (value: unknown): void => { console.log(JSON.stringify(value, null, 2)); };
const [command = '', first = '', second = ''] = positionals;
if (command === 'replay') {
  const world = await openWorld(readTree());
  try { print(plan(inputOf(world, readCase(first)))); } finally { world.close(); }
} else if (command === 'plan' || command === 'outcome') {
  const manifest = json<Manifest>(need('manifest'));
  verifyManifest(manifest);
  const files = new Set<string>(CONVENTION_FILES);
  const read = await preload(manifest, new ReadOnlyGit({ gitDir: need('git-dir') }), (path) => files.has(path) || /(?:^|\/)package\.json$/.test(path));
  const graph = new Graph(need('graph'), systemClock);
  const traces = values.trace.map((path) => json<WorkflowTrace>(path));
  for (const trace of traces) if (trace.commit !== manifest.commit) throw new Error(`the trace of ${trace.entry.path} is of another commit, ${trace.commit}`);
  try {
    const options = { facts: graphFacts({ graph, manifest, read, ...(traces.length ? { guards: routeAccess(traces) } : {}) }),
      conventions: readConventions(manifest, read), backlog: json<BacklogSnapshot>(need('backlog')), asOf: need('as-of') };
    if (command === 'outcome') print(planOutcome(json<unknown>(need('outcome')), { ...options, capabilities: json<CapabilitySnapshot>(need('capabilities')),
      ...(values['contract-audit'] ? { studioAudit: json<StudioContractAudit>(values['contract-audit']) } : {}) }));
    else print(plan({ ...options, request: json<WorkRequest>(need('request')) }));
  } finally { graph.close(); }
} else if (command === 'reconcile') print(reconcileBacklog(json<BacklogSnapshot>(need('backlog')), { asOf: need('as-of') }));
else if (command === 'compare') print(comparePlans(json<Plan>(first), json<Plan>(second)));
else throw new Error('use replay, plan, outcome, reconcile or compare');

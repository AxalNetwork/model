/**
 * Reads one built graph and one mirror, and writes only to standard output.
 *
 *   node src/workflows/map/cli.ts trace POST /api/deals/1/export --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts cases POST /api/deals/1/export --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts analyse POST /api/deals/1/export --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts ask "who calls requireAuth" --graph graph.db --git-dir mirror.git
 *   node src/workflows/map/cli.ts check TRACE.json --graph graph.db --git-dir mirror.git     (exit code 3 when the trace is stale)
 *   node src/workflows/map/cli.ts diff BEFORE.json AFTER.json                                (exit code 3 when a guard was weakened or must be read again)
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import { answerQuestion, Graph } from '../../graph/index.ts';
import { ReadOnlyGit } from '../../mirror/index.ts';
import { analyseWorkflow, renderAnalysis } from './analyst.ts';
import type { WorkflowTrace } from './contract.ts';
import { traceWorkflow } from './trace.ts';
import { assertTrace, contractCases, diffTraces, routeChecks, validateTrace } from './verify.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { graph: { type: 'string' }, 'git-dir': { type: 'string' } } });
const [command = '', first = '', second = ''] = positionals;
const need = (name: 'graph' | 'git-dir'): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const print = (value: unknown): void => { console.log(JSON.stringify(value, null, 2)); };
const load = (path: string): WorkflowTrace => { const trace = JSON.parse(readFileSync(path, 'utf8')) as WorkflowTrace; assertTrace(trace); return trace; };

if (command === 'diff') {
  const diff = diffTraces(load(first), load(second));
  print(diff);
  if (diff.weakened.length || diff.review.length) process.exitCode = 3;
} else if (['trace', 'cases', 'analyse', 'ask', 'check'].includes(command)) {
  const graph = new Graph(need('graph'), systemClock);
  const source = new ReadOnlyGit({ gitDir: need('git-dir') });
  try {
    if (command === 'ask') print(await answerQuestion(graph, first, { checks: routeChecks(graph, source) }));
    else if (command === 'check') { const check = await validateTrace(load(first), graph, source); print(check); if (check.status === 'stale') process.exitCode = 3; } else {
      const trace = await traceWorkflow({ method: first, path: second }, { graph, source });
      if (command === 'analyse') { const analysis = analyseWorkflow(trace, { overlap: null }); print({ analysis, reading: renderAnalysis(analysis, trace, { overlap: null }) }); } else print(command === 'trace' ? trace : contractCases(trace));
    }
  } finally { graph.close(); }
} else throw new Error('use trace, cases, analyse, ask, check or diff');

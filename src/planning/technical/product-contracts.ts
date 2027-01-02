/** Offline source recheck. Usage: node src/planning/technical/product-contracts.ts PIN --git-dir MIRROR [--graph GRAPH_DB]. */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import { Graph } from '../../graph/index.ts';
import { ReadOnlyGit } from '../../mirror/index.ts';
import { auditStudioContracts, compareStudioContracts, type StudioContractAudit } from '../../workflows/map/index.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'git-dir': { type: 'string' }, graph: { type: 'string' } } });
if (positionals[0] === 'compare' && positionals.length === 3 && !values['git-dir'] && !values.graph) {
  const read = (file: string): StudioContractAudit => JSON.parse(readFileSync(file, 'utf8')) as StudioContractAudit;
  console.log(JSON.stringify(compareStudioContracts(read(positionals[1]!), read(positionals[2]!)), null, 2));
} else {
  if (positionals.length !== 1 || !values['git-dir']) throw new Error('an immutable commit and --git-dir are required');
  const stripe: unknown = JSON.parse(readFileSync(new URL('../../../fixtures/workflows/contracts/stripe-invoice-preview.json', import.meta.url), 'utf8'));
  const graph = values.graph ? new Graph(values.graph, systemClock) : undefined;
  try {
    const report = await auditStudioContracts({ git: new ReadOnlyGit({ gitDir: values['git-dir'] }), commit: positionals[0]!, stripe, ...(graph ? { graph } : {}) });
    console.log(JSON.stringify(report, null, 2));
  } finally { graph?.close(); }
}

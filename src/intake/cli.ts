import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildManifest, sanitizedSummary } from './manifest.ts';
import type { Authority, OpenedExport } from './export.ts';
import { privateDir, writePrivate } from './private-output.ts';
import type { Scope } from './provenance.ts';
import { reconcile } from './reconcile.ts';
import { readTab, type Tab, type TabConfig } from './register.ts';
import type { LedgerEntry } from './revocations.ts';
import type { Adjudication, Observation, RightsDecision } from './types.ts';
import { readXlsx } from './xlsx.ts';

/**
 * node src/intake/cli.ts count     --register register.xlsx --config config.json
 * node src/intake/cli.ts reconcile --register register.xlsx --config config.json --private-out <folder outside Git>
 *
 * Standard output is the sanitized summary: counts and digests. Rows, IDs and locators go to the private folder only.
 */
export type IntakeConfig = {
  asOf: string; purpose: string; scope: Scope; resource: TabConfig; evidence: TabConfig;
  observations?: Observation[]; decisions?: RightsDecision[]; adjudications?: Adjudication[]; revocations?: LedgerEntry[];
};

export function runIntake(tabs: Tab[], cfg: IntakeConfig, beforeReading = false) {
  const r = readTab(tabs, cfg.resource), e = readTab(tabs, cfg.evidence);
  const reconciliation = reconcile(r.rows, e.rows, cfg.adjudications ?? [], cfg.asOf);
  const manifest = buildManifest({ reconciliation, observations: cfg.observations ?? [], scope: cfg.scope, decisions: cfg.decisions ?? [], revocations: cfg.revocations ?? [], purpose: cfg.purpose, asOf: cfg.asOf, beforeReading });
  const summary = { ...sanitizedSummary(reconciliation, manifest), blankRows: r.blankRows + e.blankRows, unapprovedColumnsDropped: r.unapprovedColumns + e.unapprovedColumns };
  return { reconciliation, manifest, summary };
}

/** Two passes over an export: what the index and the register say decides which files are opened, and only then are digests taken. */
export function runExport(tabs: Tab[], cfg: Omit<IntakeConfig, 'observations'>, e: OpenedExport, a: Authority) {
  const first = runIntake(tabs, { ...cfg, observations: e.observations }, true), { observations, notOpened } = e.pin(first.manifest, a);
  return { ...runIntake(tabs, { ...cfg, observations }), notOpened };
}

function main(argv: string[]): number {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { register: { type: 'string' }, config: { type: 'string' }, 'private-out': { type: 'string' } } });
  const [command] = positionals;
  if (!['count', 'reconcile'].includes(command ?? '') || !values.register || !values.config || (command === 'reconcile' && !values['private-out'])) {
    console.error('usage: cli.ts count|reconcile --register <xlsx|json> --config <json> [--private-out <folder outside Git>]');
    return 2;
  }
  const out = command === 'reconcile' ? privateDir(values['private-out']!) : null;
  const bytes = readFileSync(values.register);
  const tabs: Tab[] = bytes[0] === 0x50 ? readXlsx(bytes) : JSON.parse(bytes.toString('utf8')).tabs;
  const { reconciliation, manifest, summary } = runIntake(tabs, JSON.parse(readFileSync(values.config, 'utf8')));
  if (out) { writePrivate(out, 'manifest.json', manifest); writePrivate(out, 'reconciliation.json', reconciliation); writePrivate(out, 'summary.json', summary); }
  console.log(JSON.stringify(command === 'count' ? { counts: summary.counts, everyRowHasOneDisposition: summary.everyRowHasOneDisposition } : summary, null, 2));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Messages here never quote file contents. A JSON syntax error does, so it is replaced.
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`intake failed: ${e instanceof SyntaxError ? 'input is not valid JSON' : (e as Error).message}`); process.exitCode = 1; }
}

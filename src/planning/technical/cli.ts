/**
 * Reads two built graphs and one mirror, and writes only to standard output.
 *
 *   node src/planning/technical/cli.ts change BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git     (the brief of a schema change; `--json` for the record, `--counts` for numbers that name nothing)
 *   node src/planning/technical/cli.ts drops SHA SIZE --out GRAPHS --git-dir mirror.git                     (a migration that drops columns chosen by a hash, to measure with in a scratch copy)
 */
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import { openSide, replaySchema, schemaImpact, Sources, STUDIOOS_DATABASES } from '../../graph/index.ts';
import { ReadOnlyGit } from '../../mirror/index.ts';
import { boundaryReader, changeChains } from '../../workflows/map/index.ts';
import { changeBrief, renderChangeBrief } from './change.ts';
import { dropSample, dropSql } from './drops.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, 'git-dir': { type: 'string' }, json: { type: 'boolean' }, counts: { type: 'boolean' } } });
const [command = '', first = '', second = ''] = positionals;
const need = (name: 'git-dir' | 'out'): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const git = new ReadOnlyGit({ gitDir: need('git-dir') });
const side = (rev: string): NonNullable<ReturnType<typeof openSide>> => { const found = openSide(need('out'), git.commit(rev), systemClock); if (!found) throw new Error(`no graph of ${rev} has been built`); return found; };

if (command === 'change') {
  const [base, candidate] = [side(first), side(second)];
  try {
    const started = systemClock.nowMs();
    const impact = await schemaImpact({ ...base, source: git }, { ...candidate, source: git }, { rules: STUDIOOS_DATABASES, boundaries: boundaryReader(candidate.graph, git) });
    // From new to old, what is added is what goes away, so the same report says who needs it before the migration.
    const back = await schemaImpact({ ...candidate, source: git }, { ...base, source: git }, { rules: STUDIOOS_DATABASES });
    const chains = await changeChains(impact, { back, base: { graph: base.graph, source: git }, candidate: { graph: candidate.graph, source: git }, clock: systemClock });
    const brief = changeBrief({ impact, chains });
    if (values.counts) {
      const { compatibility, rollout, dependencies, risks } = brief;
      const kinds = (list: string[]): Record<string, number> => Object.fromEntries([...new Set(list)].sort().map((name) => [name, list.filter((one) => one === name).length]));
      console.log(JSON.stringify({
        base: impact.base.commit, candidate: impact.candidate.commit, changes: kinds(impact.changes.map((one) => one.kind)), findings: impact.counts, chains: brief.chains, unjudged: chains.unjudged.length, needs: kinds(chains.needs.map((one) => one.worker)), onOld: chains.onOld.length, makes: chains.makes.length, inSchema: chains.inSchema.length, quiet: chains.quiet.length, reached: chains.reached,
        compatibility, rollout: { order: rollout.order, evidence: rollout.evidence }, parts: dependencies.counts, risks: { ...kinds(risks.map((one) => one.evidence)), notListed: brief.risksNotListed }, tests: { first: brief.tests.first.length, others: brief.tests.others, write: brief.tests.write.length + brief.tests.writeNotListed },
        digest: brief.digest, cost: { ms: systemClock.nowMs() - started, peakMemoryMb: process.resourceUsage().maxRSS >> 10 },
      }, null, 2));
    } else console.log(values.json ? JSON.stringify(brief, null, 2) : renderChangeBrief(brief));
  } finally { base.graph.close(); candidate.graph.close(); }
} else if (command === 'drops') {
  const { graph, manifest } = side(first);
  try {
    const rule = STUDIOOS_DATABASES[0]!;
    const sources = new Sources(manifest, git);
    const paths = manifest.entries.filter((entry) => (entry.path.startsWith(`${rule.migrations}/`) && entry.path.endsWith('.sql')) || entry.path === rule.baseline?.path).map((entry) => entry.path);
    await sources.load(paths);
    process.stdout.write(dropSql(dropSample(replaySchema(rule, paths.flatMap((path) => { const text = sources.text(path); return text === null ? [] : [{ path, text }]; })).schema, Number(second))));
  } finally { graph.close(); }
} else throw new Error('use change or drops');

/** Builds the cases of `fixtures/planning/schema-change.json`: one synthetic app, and one schema change for each case. */
import { readFileSync } from 'node:fs';
import { ManualClock } from '#shared';
import { schemaImpact, type DatabaseRule, type Graph, type SchemaImpact } from '../../../graph/index.ts';
import { manifestOf, type Tree, type Workbench } from '../../../graph/test/helpers.ts';
import { boundaryReader, changeChains, type ChangeChains, type ChangeOptions } from '../../../workflows/map/index.ts';
import { blobsOf, conventions } from '../../../workflows/map/test/helpers.ts';
import { changeBrief, type ChangeBrief } from '../index.ts';

const { tree: TREE, cases } = JSON.parse(readFileSync(new URL('../../../../fixtures/planning/schema-change.json', import.meta.url), 'utf8')) as { tree: Tree; cases: Record<string, { about: string; before?: Tree; change: Tree; /** What the parts put together at run time become. */ filled?: Record<string, string> }> };
export { TREE };
export const CASES = Object.keys(cases);
export const filled = (name: string): Record<string, string> => cases[name]!.filled ?? {};
export const MIGRATION = 'cloudflare-worker/sql/migrations/002_change.sql';
export const SERVICE = 'cloudflare-worker/src/services/notes.ts';
export const RULE: DatabaseRule = { database: 'notes', migrations: 'cloudflare-worker/sql/migrations', baseline: null, statedIn: 'fixture', bindings: [{ config: 'wrangler.toml', name: 'DB', sources: 'cloudflare-worker/src/' }] };
export const clock = new ManualClock('2026-12-28T00:00:00.000Z');
export interface Read { before: Tree; tree: Tree; impact: SchemaImpact; options: ChangeOptions; chains: ChangeChains; brief: ChangeBrief }

const built = new Map<string, Promise<{ graph: Graph }>>();
export async function readChange(bench: Workbench, change: string | Tree, more: Partial<ChangeOptions> = {}, start: Tree = TREE): Promise<Read> {
  const before = { ...start, ...(typeof change === 'string' ? cases[change]!.before : {}) };
  const tree = { ...before, ...(typeof change === 'string' ? cases[change]!.change : change) };
  const graphOf = async (of: Tree): Promise<Graph> => { const { commit } = manifestOf(of); if (!built.has(commit)) built.set(commit, bench.build(of, { cache: 'changes', conventions })); return (await built.get(commit)!).graph; };
  const [base, candidate] = [{ graph: await graphOf(before), source: blobsOf(before) }, { graph: await graphOf(tree), source: blobsOf(tree) }];
  const sides = [{ ...base, manifest: manifestOf(before) }, { ...candidate, manifest: manifestOf(tree) }] as const;
  const back = await schemaImpact(sides[1], sides[0], { rules: [RULE] });
  const impact = await schemaImpact(...sides, { rules: [RULE], boundaries: boundaryReader(candidate.graph, candidate.source) });
  const options: ChangeOptions = { back, base, candidate, clock, databases: [RULE], ...more };
  const chains = await changeChains(impact, options);
  return { before, tree, impact, options, chains, brief: changeBrief({ impact, chains }) };
}

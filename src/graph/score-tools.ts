/**
 * Scores tool declarations and middleware order against labels made from source.
 *   node src/graph/score-tools.ts --graph graph.db --labels fixtures/graph/tools/labels.json
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { systemClock } from '#shared';
import type { GraphQueries } from './contract.ts';
import { Graph } from './query.ts';

export interface ToolLabels {
  commit: string;
  tools: Record<string, { name: string; line: number; requires: string[] }[]>;
  middleware: { method: string; path: string; uses: { file: string; line: number }[] }[];
}
export interface ToolScore { tools: { labels: number; found: number; extra: number }; requirements: { labels: number; found: number; /** `grant:` rows, which the labels had no word for. */ outsideVocabulary: number; extra: number }; middleware: { routes: number; exact: number; noRoute: number; labels: number; found: number; extra: number }; problems: string[] }

export function scoreTools(graph: GraphQueries, labels: ToolLabels): ToolScore {
  if (graph.info().commit !== labels.commit) throw new Error(`the graph is at ${graph.info().commit}, the labels are for ${labels.commit}`);
  const score: ToolScore = { tools: { labels: 0, found: 0, extra: 0 }, requirements: { labels: 0, found: 0, outsideVocabulary: 0, extra: 0 }, middleware: { routes: 0, exact: 0, noRoute: 0, labels: 0, found: 0, extra: 0 }, problems: [] };
  const all = graph.tools().results;
  for (const [path, wanted] of Object.entries(labels.tools)) {
    const left = all.filter((view) => view.tool.ref.path === path);
    for (const label of wanted) {
      score.tools.labels += 1;
      score.requirements.labels += label.requires.length;
      // Labels point at the opening brace, the graph at the declaration, which can be the line of the name.
      const at = left.findIndex((view) => view.tool.name === label.name && Math.abs(view.tool.ref.startLine - label.line) <= 1);
      if (at < 0) { score.problems.push(`MISS tool ${path}:${label.line} ${label.name}`); continue; }
      score.tools.found += 1;
      const has = new Set(left.splice(at, 1)[0]!.requires.map((edge) => edge.to ?? edge.label));
      for (const need of label.requires) if (has.has(need)) score.requirements.found += 1; else score.problems.push(`MISS requirement ${label.name} ${need}`);
      for (const need of has) if (need.startsWith('grant:')) score.requirements.outsideVocabulary += 1; else if (!label.requires.includes(need)) { score.requirements.extra += 1; score.problems.push(`EXTRA requirement ${label.name} ${need}`); }
    }
    for (const view of left) { score.tools.extra += 1; score.problems.push(`EXTRA tool ${path}:${view.tool.ref.startLine} ${view.tool.name}`); }
  }
  for (const item of labels.middleware) {
    const view = graph.route(item.method, item.path).results.find((entry) => entry.route.status === 'production');
    if (!view) { score.middleware.noRoute += 1; continue; }
    const have = view.middleware.map((use) => `${use.ref.path}:${use.ref.startLine}`);
    const want = item.uses.map((use) => `${use.file}:${use.line}`);
    score.middleware.routes += 1;
    score.middleware.labels += want.length;
    score.middleware.found += want.filter((use) => have.includes(use)).length;
    score.middleware.extra += have.filter((use) => !want.includes(use)).length;
    if (have.join() === want.join()) score.middleware.exact += 1; else score.problems.push(`ORDER ${item.method} ${item.path}: ${have.join(' ')} instead of ${want.join(' ')}`);
  }
  return score;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { graph: { type: 'string' }, labels: { type: 'string' } } });
  const graph = new Graph(values.graph!, systemClock);
  console.log(JSON.stringify(scoreTools(graph, JSON.parse(readFileSync(values.labels!, 'utf8')) as ToolLabels), null, 2));
  graph.close();
}

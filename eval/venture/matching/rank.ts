import type { Source } from './contract.ts';
import type { Decision } from './match.ts';

// A frozen synthetic concept map. It requires no embeddings, model or external service.
const concepts = [ ['battery', 'storage', 'cells'], ['solar', 'photovoltaic'], ['payments', 'settlement'], ['freight', 'logistics'] ];
const conceptOf = (term: string) => concepts.find(group => group.includes(term))?.[0] ?? term;
export const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type Focus = { term: string; sources: Source[] };
type Features = Readonly<{ lexical: number; semantic: number; primary: number }>;
export interface Scorer { id: string; score(features: Features): number }
export const scorers: readonly Scorer[] = [
  { id: 'hard-policy', score: () => 0 },
  { id: 'lexical', score: f => f.lexical },
  { id: 'semantic-concepts', score: f => f.semantic },
  { id: 'weighted-preferences', score: f => 3 * f.primary + 2 * f.lexical + f.semantic },
  { id: 'fixed-linear-ltr', score: f => 5 * f.semantic + 2 * f.lexical + f.primary },
];

type Ranked = { routeId: string; managerId: string; vehicleId: string; score: number; features: Features;
  support: { preference: string; matched: Focus[] }[] };
export type Ranking = { scorer: string; entries: Ranked[] };

export function rank(eligible: readonly { decision: Decision; focus: Focus[] }[], preferences: string[], k: number, scorer: Scorer): Ranking {
  const scores = eligible.map(({ decision, focus }) => {
    const support = preferences.map(preference => ({ preference, matched: focus.filter(f => conceptOf(f.term) === conceptOf(preference)) }));
    const features = Object.freeze({ lexical: support.filter(s => s.matched.some(m => m.term === s.preference)).length,
      semantic: support.filter(s => s.matched.length > 0).length,
      primary: Number(Boolean(support[0]?.matched.some(m => m.term === support[0]?.preference))) });
    const score = scorer.score(features);
    if (!Number.isFinite(score)) throw new Error('invalid-scoring-result');
    const { routeId, managerId, vehicleId } = decision;
    return { routeId, managerId, vehicleId, score, features, support };
  });
  scores.sort((a, b) => b.score - a.score || compareId(a.routeId, b.routeId));
  const managers = new Set<string>();
  const entries = [];
  for (const candidate of scores) {
    if (managers.has(candidate.managerId)) continue;
    managers.add(candidate.managerId);
    entries.push(candidate);
    if (entries.length === k) break;
  }
  return { scorer: scorer.id, entries };
}

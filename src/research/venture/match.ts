import { TrigramEmbedder } from '../../retrieval/index.ts';
import { type Alias, type Candidate, type EntityView, type FeatureVector, type MatchQuery, type MatchResult, type PublicAlias } from './contract.ts';

/** These features are synthetic ranking signals, not reviewed aliases or identities. */
export const publicAlias = ({ domain: _domain, location: _location, vector: _vector, ...rest }: Alias): PublicAlias => rest;
type SeenAlias = { alias: Alias; entity: EntityView };
const MIN_SCORE = 0.3;
const MAX_CANDIDATES = 8;
const round = (score: number) => Math.round(Math.max(0, Math.min(1, score)) * 1_000_000) / 1_000_000;

function cosine(left: FeatureVector['values'] | Float32Array, right: FeatureVector['values'] | Float32Array): number {
  let dot = 0, l2 = 0, r2 = 0;
  for (const [i, a] of left.entries()) {
    const b = right[i]!;
    dot += a * b;
    l2 += a * a;
    r2 += b * b;
  }
  return l2 && r2 ? dot / Math.sqrt(l2 * r2) : 0;
}

export function inBlock(query: MatchQuery, alias: Alias): boolean {
  return (query.domain !== null && query.domain === alias.domain) ||
    (query.location !== null && query.location === alias.location);
}

/** Input is already authorized, current, kind-matched and blocked. Scoring never creates a key. */
export async function rank(query: MatchQuery, aliases: SeenAlias[]): Promise<MatchResult> {
  const best = new Map<string, Candidate>();
  const scores = query.method === 'fuzzy'
    ? await spellingScores(query.name, aliases)
    : aliases.map(({ alias }) => query.vector && alias.vector && query.vector.version === alias.vector.version
      ? cosine(query.vector.values, alias.vector.values) : 0);

  for (const [i, { alias, entity }] of aliases.entries()) {
    const score = round(scores[i]!);
    if (score < MIN_SCORE) continue;
    const was = best.get(entity.id);
    // Aliases arrive in stable id order. Equal support keeps the first evidence reference.
    if (!was || was.score < score) best.set(entity.id, { entity, alias: publicAlias(alias), score });
  }
  const candidates = [...best.values()].sort((a, b) => b.score - a.score || byId(a.entity, b.entity)).slice(0, MAX_CANDIDATES);
  if (!candidates.length) return { state: 'unavailable' };
  const ambiguous = candidates.length > 1 && candidates[0]!.score - candidates[1]!.score < 0.05;
  return { state: ambiguous ? 'ambiguous' : 'candidates', candidates };
}

async function spellingScores(name: string, aliases: SeenAlias[]): Promise<number[]> {
  const [query, ...vectors] = await new TrigramEmbedder().embed([name, ...aliases.map(one => one.alias.name)]);
  return vectors.map(one => cosine(query!, one));
}
export function byId(a: { id: string }, b: { id: string }): number { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; }

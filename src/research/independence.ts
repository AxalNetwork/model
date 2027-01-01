import { terms, type Citation } from '../retrieval/index.ts';

/** What one citation rests on: the words it quotes, and the whole passage they stand in. */
export type Rests = { citation: Citation; passage: string };

/** A run of this many equal words is hardly ever a coincidence. A shorter quotation says nothing unless it is the same as a whole. */
const RUN = 5, LONG = 8, COPIED = 0.7;
const words = (t: string) => t.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}.%]+/gu, ' ').trim().split(' ').map((w) => w.replace(/^\.+|\.+$/g, '')).filter(Boolean);
const runs = (w: string[]) => new Set(w.slice(RUN - 1).map((_, i) => w.slice(i, i + RUN).join(' ')));
/** Whether most of `a` stands word for word in `b`. */
const within = (a: string[], b: Set<string>) => { if (a.length < LONG) return false; const r = [...runs(a)]; return r.filter((x) => b.has(x)).length >= r.length * COPIED; };

/**
 * How many bodies of text stand behind these citations. The same document, the same bytes under another name, and a passage
 * that was copied are one, however each was cut. A text that retells another in its own words still counts, because
 * nothing in the words shows it. So this number is the most there can be, never a proof of independence.
 */
export function evidenceGroups(rests: readonly Rests[]): number[] {
  const all = rests.map(({ citation: c, passage }) => { const q = words(c.quote), p = words(passage); return { c, q, p, runs: runs(p), same: terms(c.quote).join(' ') }; });
  const group = all.map((_, i) => i);
  const top = (i: number): number => {
    while (group[i] !== i) { group[i] = group[group[i]!]!; i = group[i]!; }
    return i;
  };
  for (let i = 0; i < all.length; i++) for (let j = 0; j < i; j++) {
    const a = all[i]!, b = all[j]!;
    if (a.c.sourceId === b.c.sourceId || a.c.fileDigest === b.c.fileDigest || a.same === b.same || within(a.q, b.runs) || within(b.q, a.runs) || within(a.p, b.runs) || within(b.p, a.runs)) group[top(i)] = top(j);
  }
  return group.map((_, i) => top(i));
}

export const independentSources = (rests: readonly Rests[]): number => new Set(evidenceGroups(rests)).size;

export type EvidenceNovelty = { shared: number; onlyOne: number; onlySeveral: number; copiedOrRepeated: { one: number; several: number } };

export function evidenceNovelty(one: readonly Rests[], several: readonly Rests[]): EvidenceNovelty {
  const groups = evidenceGroups([...one, ...several]), a = new Set(groups.slice(0, one.length)), b = new Set(groups.slice(one.length));
  const shared = [...a].filter((group) => b.has(group)).length;
  return { shared, onlyOne: a.size - shared, onlySeveral: b.size - shared, copiedOrRepeated: { one: one.length - a.size, several: several.length - b.size } };
}

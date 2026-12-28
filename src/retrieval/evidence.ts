import { meanings, unitsOf } from './concepts.ts';
import { businessRelated } from './expand.ts';
import { fitsKind, namesNobody } from './kind.ts';
import type { Hit } from './store.ts';
import { numbers, sentences, terms, tokens } from './text.ts';

/** The statement of a passage that speaks best to a question, and how well. */
export type Evidence = {
  text: string;
  /** Share of the question that the statement speaks to, with its headings and, for less, its neighbours. */ cover: number;
  /** The heaviest part of the question that nothing there speaks to, as a share of the whole. */ miss: number;
  /** Whether it is the kind of thing that was asked for. `null` when the question does not say. */ fits: boolean | null;
  /** The question asks for a name, and neither the statement nor the ones beside it give one. */ nameless: boolean;
};
type Said = { words: Set<string>; meant: Set<number> };
const said = (text: string): Said => { const w = tokens(text); return { words: new Set(w), meant: new Set(meanings(w).map((x) => x.meaning)) }; };
/** The same word counts in full, a phrase with the same meaning almost, and a related word by half. A neighbouring statement counts for less than the statement. */
const MEANT = 0.8, RELATED = 0.5, BESIDE = 0.6;

/** Reads documents statement by statement. A passage is chosen for one statement that answers, not for many words spread over it. */
export function evidenceFor(question: string, weights: ReadonlyMap<string, number>, unseen: ReadonlySet<string> = new Set()): (h: Pick<Hit, 'title' | 'heading' | 'text'>) => Evidence {
  const units = unitsOf(question, weights), strange = (u: (typeof units)[number]) => u.words.some((w) => unseen.has(w)), known = Math.max(0, ...units.filter((u) => !strange(u)).map((u) => u.weight));
  // A word that no document has is the rarest of all. It must not outweigh everything that does match.
  if (known) for (const u of units) if (strange(u)) u.weight = Math.min(u.weight, known);
  const total = units.reduce((s, u) => s + u.weight, 0) || 1;
  const speaks = (u: (typeof units)[number], s: Said) => (u.words.every((w) => s.words.has(w)) ? 1 : u.meanings.some((m) => s.meant.has(m)) ? MEANT : u.words.length === 1 && businessRelated(u.words[0]!).some((r) => s.words.has(r)) ? RELATED : 0);
  return (h) => {
    const parts = sentences(h.text), head = parts.find((p) => p.text.startsWith('|'))?.text ?? '', around = `${h.title} ${h.heading.join(' ')}`, above = said(around), own = parts.map((p) => said(p.text));
    let best: Evidence = { text: '', cover: 0, miss: 1, fits: fitsKind(question, ''), nameless: false }, most = -1;
    for (const [i, p] of parts.entries()) {
      if (/^\|[\s:|-]+$/.test(p.text)) continue;
      const full = p.text.startsWith('|') ? said(`${head} ${p.text}`) : own[i]!, beside = [own[i - 1], own[i + 1]].filter((x) => x !== undefined);
      let cover = 0, alone = 0, miss = 0;
      for (const u of units) {
        const v = Math.max(speaks(u, full), speaks(u, above), BESIDE * Math.max(0, ...beside.map((b) => speaks(u, b))));
        cover += (u.weight * v) / total; alone += (u.weight * speaks(u, own[i]!)) / total;
        if (!v) miss = Math.max(miss, u.weight / total);
      }
      const fits = fitsKind(question, p.text, `${head} ${around}`), worth = alone + 0.5 * cover + (fits ? 0.3 : 0);
      if (worth > most) { most = worth; best = { text: p.text, cover, miss, fits, nameless: namesNobody(question, [parts[i - 1]?.text ?? '', p.text, parts[i + 1]?.text ?? '']) }; }
    }
    return best;
  };
}

/** Whether two statements say the same: the same words, or nearly so with the same figures. */
export function says(a: string, b: string): boolean {
  const x = new Set(terms(a)), y = new Set(terms(b)), both = [...x].filter((w) => y.has(w)).length, figures = (t: string) => numbers(t).sort().join(' ');
  // With the same figures, one of them may say more around it.
  return Math.min(x.size, y.size) > 1 && figures(a) === figures(b) && both >= 0.8 * (figures(a) ? Math.min(x.size, y.size) : Math.max(x.size, y.size));
}

/** What a passage gains in the ranking of documents: eight points for a statement that speaks to the whole question, and a few for the right kind. */
export const evidencePoints = (e: Evidence): number => 8 * e.cover + (e.fits === null ? 0 : e.fits ? 2.4 : -2.4);
/** How far ahead of the best other document counts as clear, in points. */
const CLEAR = 8;
/**
 * How likely the leading passage of a document is to answer. Set on development questions about two invented studios, with a penalty that keeps the
 * figures small. It is a ranking of doubts and no promise: see the measurements in docs/intake/RETRIEVAL.md.
 */
export function evidenceCertainty(e: Evidence, lead: number): number {
  return 1 / (1 + Math.exp(-(BIAS + ON.cover * e.cover + ON.lead * Math.min(1, Math.max(0, lead) / CLEAR) + ON.miss * e.miss)));
}
const BIAS = -1.4, ON = { cover: 1.4, lead: 2.9, miss: -4.8 };
/** Below this an answer from a document is refused. A statement that is not the kind of thing asked for has to match better, because the kind is read by simple rules that can miss it. */
export const MIN_EVIDENCE = 0.7, MIN_OTHER_KIND = 0.8;
export const evidenceFloor = (e: Evidence): number => (e.nameless ? Infinity : e.fits === false ? MIN_OTHER_KIND : MIN_EVIDENCE);

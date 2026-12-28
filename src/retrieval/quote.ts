import type { Locator } from '../intake/index.ts';
import { related, type Related } from './expand.ts';
import { FORMS, wants } from './rank.ts';
import { sentences, terms, type Sentence } from './text.ts';

/** Part of the key of a cached answer. Raise it when a quote is chosen in another way. */
export const QUOTES = 'quotes/2';
export type Part = Sentence & { ok: boolean };
export type Window = { from: number; to: number; focusFrom: number; focusTo: number };

const isRow = (t: string) => t.includes(' | '), isRule = (t: string | undefined) => t !== undefined && /^\|[\s:|-]+$/.test(t);
type Piece = { text: string; heading: readonly string[]; locator?: Locator };
/** Whether two passages were cut from one table. The later ones carry its column names as their last heading, and the first one has them in its text. A tab of a sheet is one table. */
export function sameTable(a: Piece, b: Piece): boolean {
  if (a.locator?.kind === 'range' && b.locator?.kind === 'range') return a.locator.tab === b.locator.tab;
  const [x, y] = [a, b].map((p) => { const h = p.heading.at(-1); return h !== undefined && isRow(h) ? h : null; });
  return x ? x === y || b.text.includes(x) : !!y && a.text.includes(y);
}
/** The column names of the table in this passage, as its other passages give them. Word files have no line under a header that would tell it from a row. */
export function columnsOf(p: Piece, others: readonly Piece[]): string | null {
  const own = p.heading.at(-1);
  if (own !== undefined && isRow(own)) return null;
  return others.map((o) => o.heading.at(-1)).find((h) => h !== undefined && isRow(h) && p.text.split('\n').includes(h)) ?? null;
}
/** The largest share of a question that a single table row of a passage holds. 0 without a table. */
export function bestRow(question: string, text: string, weights: Map<string, number>): number {
  const q = [...new Set(terms(question))];
  return Math.max(0, ...sentences(text).filter((s, i, all) => isRow(s.text) && !isRule(all[i + 1]?.text)).map((s) => { const have = new Set(terms(s.text)); return q.reduce((n, t) => n + (have.has(t) ? weights.get(t) ?? 0 : 0), 0); }));
}

/**
 * The stretch of a passage that carries the answer. A passage can be right and the quoted part of it wrong, so this is
 * chosen on its own: the run of allowed sentences that covers most of the question, holds the form the question asks for,
 * and spends the fewest characters on it.
 */
export function windowFor(question: string, parts: Part[], weights: Map<string, number>, max: number, anchor = -1, others: Related = related, columns: string | null = null): Window | null {
  const q = [...new Set(terms(question))], want = wants(question), total = q.reduce((s, t) => s + (weights.get(t) ?? 0), 0) || 1;
  const near = new Map(q.map((t) => [t, new Set(others(t))]));
  const bits: number[][] = parts.map((p) => { const have = new Set(terms(p.text)); return q.map((t) => (have.has(t) ? 1 : [...near.get(t)!].some((r) => have.has(r)) ? 0.5 : 0)); });
  // The column names belong to every row below them. They count a little less there, so that a quote takes the header in where it fits.
  for (let i = 0; i < parts.length; i++) if (parts[i]!.text === columns || isRule(parts[i + 1]?.text)) for (let j = i + (isRule(parts[i + 1]?.text) ? 2 : 1); j < parts.length && isRow(parts[j]!.text); j++) bits[j] = bits[j]!.map((v, k) => Math.max(v, 0.97 * bits[i]![k]!));
  const formed = parts.map((p) => (want ? FORMS[want].test(p.text) : false));
  const gain = (cover: number[]) => q.reduce((s, t, i) => s + cover[i]! * (weights.get(t) ?? 0), 0) / total;
  let best: Window | null = null, top = -1;
  for (let a = 0; a < parts.length; a++) {
    if (!parts[a]!.ok || (a && isRule(parts[a]!.text))) continue; // The line under a header says nothing without it.
    const cover = q.map(() => 0);
    let form = false, focus = a, lead = -1;
    for (let b = a; b < parts.length && parts[b]!.ok; b++) {
      if (b > a && parts[b]!.to - parts[a]!.from > max) break;
      bits[b]!.forEach((v, i) => { if (v > cover[i]!) cover[i] = v; });
      form ||= formed[b]!;
      const own = gain(bits[b]!) + (formed[b]! ? 0.3 : 0);
      if (own > lead) { lead = own; focus = b; }
      if (anchor >= 0 && (parts[a]!.from > anchor || parts[b]!.to <= anchor)) continue;
      const size = parts[b]!.to - parts[a]!.from;
      // What stands around the matching words is often the answer, so length costs nothing until the limit is near.
      // Two words that stand in two rows of a table name neither row, so the row that holds most of the question counts by itself.
      const s = gain(cover) + (form ? 0.25 : 0) + 0.12 * Math.min(1, size / max) + (isRow(parts[focus]!.text) ? 0.2 * lead : 0);
      if (s > top) { top = s; best = { from: parts[a]!.from, to: parts[b]!.to, focusFrom: parts[focus]!.from, focusTo: parts[focus]!.to }; }
    }
  }
  return best;
}

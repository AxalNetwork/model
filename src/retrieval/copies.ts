import type { Hit } from './store.ts';

/** How many passages of one form stay, and how far down the search is read to replace the others. */
export type Copies = { most: number; depth: number };
export const COPIES: Copies = { most: 3, depth: 1500 };
/** The words of a passage without what differs between two monthly reports: names, amounts and dates. */
const form = (h: Hit) => h.text.replace(/\p{L}*[\p{N}\p{Lu}][\p{L}\p{N}]*/gu, '').replace(/[^\p{Ll}]+/gu, ' ').trim();
/** A form with fewer letters than this says too little to call two passages copies. */
const LEAST = 40;

/**
 * Leaves the first few passages of each form and drops the later ones, in the same order. Fifty reports from one template fill a list, and the one document
 * that answers never gets into it. The first ones are those that fit the question best, so a report that is named stays. What is dropped was found and is
 * less good; nothing is said about it.
 */
export function withoutCopies(hits: readonly Hit[], limit: number, most: number): Hit[] {
  const seen = new Map<string, number>(), out: Hit[] = [];
  for (const h of hits) {
    if (out.length === limit) break;
    const f = form(h), n = seen.get(f) ?? 0;
    if (f.length >= LEAST) { if (n >= most) continue; seen.set(f, n + 1); }
    out.push(h);
  }
  return out;
}

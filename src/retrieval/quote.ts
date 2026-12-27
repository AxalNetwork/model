import { related, type Related } from './expand.ts';
import { FORMS, wants } from './rank.ts';
import { terms, type Sentence } from './text.ts';

export type Part = Sentence & { ok: boolean };
export type Window = { from: number; to: number; focusFrom: number; focusTo: number };

/**
 * The stretch of a passage that carries the answer. A passage can be right and the quoted part of it wrong, so this is
 * chosen on its own: the run of allowed sentences that covers most of the question, holds the form the question asks for,
 * and spends the fewest characters on it.
 */
export function windowFor(question: string, parts: Part[], weights: Map<string, number>, max: number, anchor = -1, others: Related = related): Window | null {
  const q = [...new Set(terms(question))], want = wants(question), total = q.reduce((s, t) => s + (weights.get(t) ?? 0), 0) || 1;
  const near = new Map(q.map((t) => [t, new Set(others(t))]));
  const bits = parts.map((p) => { const have = new Set(terms(p.text)); return q.map((t) => (have.has(t) ? 1 : [...near.get(t)!].some((r) => have.has(r)) ? 0.5 : 0)); });
  const formed = parts.map((p) => (want ? FORMS[want].test(p.text) : false));
  const gain = (cover: number[]) => q.reduce((s, t, i) => s + cover[i]! * (weights.get(t) ?? 0), 0) / total;
  let best: Window | null = null, top = -1;
  for (let a = 0; a < parts.length; a++) {
    if (!parts[a]!.ok) continue;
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
      const s = gain(cover) + (form ? 0.25 : 0) + 0.12 * Math.min(1, size / max);
      if (s > top) { top = s; best = { from: parts[a]!.from, to: parts[b]!.to, focusFrom: parts[focus]!.from, focusTo: parts[focus]!.to }; }
    }
  }
  return best;
}

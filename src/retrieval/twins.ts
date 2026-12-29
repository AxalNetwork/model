import { periodsIn, samePeriod } from './quantity.ts';
import { terms } from './text.ts';

/**
 * Two documents of one kind, such as the report of September and that of December, hold the same sentences with other amounts. That is no
 * disagreement if the question says which of them it means. Only the titles are compared, and only with the words of the question.
 */
const TWIN = 0.5, STEM = 5;
const same = (a: string, b: string) => a === b || (a.length >= STEM && b.length >= STEM && (a.startsWith(b) || b.startsWith(a)));
/** Which of two titles the question asks about: 0 or 1, or `null` if they are no twins or the question does not say. */
export function askedTwin(question: string, a: string, b: string): 0 | 1 | null {
  const x = [...new Set(terms(a))], y = [...new Set(terms(b))], shared = x.filter((w) => y.includes(w)).length;
  if (!shared || shared / Math.max(x.length, y.length) < TWIN) return null;
  // The question has to carry everything that tells one title from the other. "Results" alone does not choose between "site one: results" and "site two: note".
  const ask = terms(question), own = (l: string[], other: string[]) => l.filter((w) => !other.includes(w)), said = (w: string) => ask.some((q) => same(q, w));
  const [m, n] = [own(x, y), own(y, x)], [p, q] = [m.some(said), n.some(said)];
  if (p !== q) { if ((p ? m : n).every(said)) return p ? 0 : 1; } else if (p) return null;
  const when = periodsIn(question), fits = (t: string) => { const own = periodsIn(t); return own.length ? own.some((o) => when.some((w) => samePeriod(o, w))) : null; };
  if (!when.length) return null;
  const first = fits(a), second = fits(b);
  return first === true && second === false ? 0 : second === true && first === false ? 1 : null;
}
type InList = { hit: { lane: string; sourceId: string; title: string } };
/** The list without the documents whose twin the question asks about. Only what stands among the first `most` is compared, so the cost is fixed. */
export function withoutTwins<T extends InList>(question: string, list: readonly T[], most = 12): T[] {
  const titles = [...new Map(list.slice(0, most).filter((c) => c.hit.lane === 'research').map((c) => [c.hit.sourceId, c.hit.title])).entries()], out = new Set<string>();
  for (const [i, a] of titles.entries()) for (const b of titles.slice(i + 1)) { const t = askedTwin(question, a[1], b[1]); if (t !== null) out.add(t ? a[0] : b[0]); }
  return out.size ? list.filter((c) => c.hit.lane !== 'research' || !out.has(c.hit.sourceId)) : [...list];
}

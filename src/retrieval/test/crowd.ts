import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ask, filterOf } from '../ask.ts';
import { holds, needsOf, type CaseSet } from '../evaluate.ts';
import { find, STRATEGIES } from '../find.ts';
import { toSource } from './corpus.ts';
import { archive, questions, type VentureName } from './venture.ts';

/**
 * Whether the right passage is still found, and nothing false is said, when an archive stands among thousands of near copies.
 *
 *   node src/retrieval/test/crowd.ts <passages> [a|b|c|d] [linked|stated|spread|reranked]
 *
 * The crowd is made of the documents of the other sets, again and again, with other names and other amounts in each copy. So the sentences are the ones
 * that business documents have, and none of them answers a question of the set. The questions are published ones: this shows a trend and proves nothing.
 */
type Doc = { id: string; title: string; text: string };
const load = (set: string): Doc[] => JSON.parse(readFileSync(new URL(`../../../fixtures/intake/venture/corpus-${set}.json`, import.meta.url), 'utf8')).documents;
/** Words that always have a capital, also in the middle of a sentence, are taken for names. */
function namesIn(docs: readonly Doc[]): Set<string> {
  const lower = new Set(docs.flatMap((d) => d.text.match(/(?<![\p{L}])\p{Ll}+/gu) ?? []));
  return new Set(docs.flatMap((d) => [...`${d.title}. ${d.text}`.matchAll(/(?<=[\p{Ll},] )\p{Lu}\p{Ll}{3,}/gu)].map((m) => m[0])).filter((n) => !lower.has(n.toLowerCase())));
}
export function crowd(set: VentureName, passages: number): Doc[] {
  const others = (['a', 'b', 'c', 'd'] as const).filter((s) => s !== set).flatMap((s) => load(s).map((d) => ({ ...d, id: `${s}-${d.id}` }))), names = namesIn(others), out: Doc[] = [];
  const sizes = others.map((d) => toSource({ ...d, lane: 'research' }).chunks.length); let made = 0;
  for (let copy = 1; made < passages; copy++) {
    const other = (t: string) => t.replace(/\p{Lu}\p{Ll}{3,}/gu, (w) => (names.has(w) ? `${w.slice(0, 3)}${String.fromCharCode(97 + (copy % 26), 97 + ((copy * 7) % 26))}${w.slice(3)}` : w)).replace(/(?<![\d.,])\d{2,3}(?![\d.,-])/g, (n) => String(Number(n) + copy));
    for (const [i, d] of others.entries()) { if (made >= passages) break; made += sizes[i]!; out.push({ ...d, id: `${d.id}-${copy}`, title: other(d.title), text: other(d.text) }); }
  }
  return out;
}
export async function measure(set: VentureName, passages: number, strategy: keyof typeof STRATEGIES = 'linked') {
  const q: CaseSet = questions(set), documents = [...load(set), ...crowd(set, passages)], chunks = documents.reduce((n, d) => n + toSource({ ...d, lane: 'research' }).chunks.length, 0), a = archive(documents), ms: number[] = [], t = { first: 0, in5: 0, in20: 0, answerable: 0, right: 0, answered: 0, wrong: 0, refused: 0, none: 0 }, s = STRATEGIES[strategy];
  for (const c of q.cases) {
    const needs = needsOf(c), from = performance.now(), r = await ask(c.question, { ...a.options, strategy: s, useCache: false }); ms.push(performance.now() - from);
    const good = r.claims.some((cl) => cl.citations.some((x) => needs.some((n) => holds(n, x, cl.text))));
    if (r.status === 'answered') { t.answered++; if (!good) t.wrong++; }
    if (!needs.length) { t.none++; if (r.status !== 'answered') t.refused++; continue; }
    t.answerable++; if (good) t.right++;
    const at = (await find(c.question, filterOf(a.options), { store: a.store, strategy: s }, 20)).candidates.findIndex((x) => needs.some((n) => holds(n, x.hit, x.hit.text)));
    if (at >= 0) { t.in20++; if (at < 5) t.in5++; if (!at) t.first++; }
  }
  ms.sort((x, y) => x - y); const p = (x: number) => +ms[Math.min(ms.length - 1, Math.floor(ms.length * x))]!.toFixed(0), out = { set, strategy, chunks, ...t, p50Ms: p(0.5), p95Ms: p(0.95) };
  a.store.close(); return out;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await measure((process.argv[3] ?? 'd') as VentureName, Number(process.argv[2] ?? 10_000), (process.argv[4] ?? 'linked') as 'linked')));

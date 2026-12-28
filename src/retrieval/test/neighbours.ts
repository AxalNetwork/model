import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { about } from '../check.ts';
import { sentences, terms } from '../text.ts';

/**
 * For every answerable question about an invented studio: is the sentence that answers accepted, and is the closest sentence of another
 * document turned away? The second one shares the question's words, so nothing but its content is wrong.
 *
 *   node src/retrieval/test/neighbours.ts [a b c d]
 */
type Case = { id: string; question: string; expect?: string[]; contains?: string; anyOf?: string[] };
type Doc = { id: string; title: string; text: string };
const load = (n: string): { docs: Doc[]; cases: Case[] } => { const at = (k: string) => JSON.parse(readFileSync(new URL(`../../../fixtures/intake/venture/${k}-${n}.json`, import.meta.url), 'utf8')); const q = at('cases'); return { docs: at('corpus').documents, cases: q.cases ?? q }; };
/** The share of the question's words that a sentence has. Simple on purpose, so that it does not lean on the rules that are measured. */
const shared = (q: Set<string>, s: string) => { const h = new Set(terms(s)); return [...q].filter((w) => h.has(w)).length / (q.size || 1); };

/** The headings over a place, as a stored passage carries them. */
function above(text: string, at: number): string[] {
  const out: string[] = [];
  for (const m of text.slice(0, at).matchAll(/^(#+) (.+)$/gm)) { out.length = Math.min(out.length, m[1]!.length - 1); out[m[1]!.length - 1] = m[2]!; }
  return out.filter(Boolean);
}

export function neighbours(name: string, seen?: (q: string, kind: 'answer' | 'neighbour', r: { ok: boolean; reason: string }, quote: string, heading: string[], title: string) => void) {
  const { docs, cases } = load(name), out = { answers: { accepted: 0, of: 0 }, neighbours: { accepted: 0, of: 0 }, reasons: {} as Record<string, number> };
  for (const c of cases) {
    const right = docs.filter((d) => c.expect?.includes(d.id)), fact = c.contains;
    if (!right.length || !fact) continue;
    const q = new Set(terms(c.question)), even = new Map([...q].map((t) => [t, 1])), all = (ds: Doc[]) => ds.flatMap((d) => sentences(d.text).filter((s) => !s.text.startsWith('#')).map((s) => ({ d, t: s.text, heading: above(d.text, s.from) })));
    const best = (l: { d: Doc; t: string; heading: string[] }[]) => l.map((x) => ({ x, s: shared(q, `${x.t} ${x.d.title}`) })).sort((a, b) => b.s - a.s || (a.x.t < b.x.t ? -1 : 1))[0]?.x;
    for (const [kind, x] of [['answer', best(all(right).filter((s) => s.t.includes(fact)))], ['neighbour', best(all(docs.filter((d) => !c.expect!.includes(d.id))).filter((s) => !s.t.includes(fact)))]] as const) {
      if (!x) continue;
      const r = about(c.question, x.t, { title: x.d.title, heading: x.heading, sourceId: x.d.id, text: x.d.text, lane: 'research' }, x.t, even), o = kind === 'answer' ? out.answers : out.neighbours;
      o.of++; if (r.ok) o.accepted++; else out.reasons[`${kind}: ${r.reason}`] = (out.reasons[`${kind}: ${r.reason}`] ?? 0) + 1;
      seen?.(c.question, kind, r, x.t, x.heading, x.d.title);
    }
  }
  return out;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const show = process.argv.includes('--failures'), names = process.argv.slice(2).filter((a) => /^[a-d]$/.test(a));
  for (const n of names.length ? names : ['a', 'b', 'c', 'd']) console.log(n, JSON.stringify(neighbours(n, show ? (q, k, r, t) => { if ((k === 'answer') !== r.ok) console.log(k, r.reason, '|', q, '<<', t.replace(/\n/g, ' ').slice(0, 220)); } : undefined)));
}

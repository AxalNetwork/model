import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOf } from '../../intake/index.ts';
import { ask, filterOf } from '../ask.ts';
import { holds, needsOf, type Case } from '../evaluate.ts';
import { find, STRATEGIES, type Strategy } from '../find.ts';
import { rerankDigest } from '../rerank.ts';
import { archive } from './venture.ts';

/**
 * Compares orders of the same passages, question by question. Each folder holds one invented archive (`corpus.json`) with its questions (`cases.json`).
 *
 *   node src/retrieval/test/benchmark.ts               the published sets. A to D are development data, E and F are spent
 *   node src/retrieval/test/benchmark.ts <folder> ...  other sets. It prints counts and digests, and no question, answer or id
 *
 * "First" counts how often the first passage answers. Documents that say they are outdated or drafts are left out of all four orders first, because `ask`
 * leaves them out in any case, and a new order must not be praised for it. "As returned" is the same with them in.
 */
export const ARMS: readonly Strategy[] = [STRATEGIES.words, STRATEGIES.linked, STRATEGIES.stated, STRATEGIES.reranked];
/** Fields where a wrong figure costs most. */
const RISKY = new Set(['legal', 'fundraising', 'financial-research']);
type Result = { group: string; kind: string; risky: boolean; answerable: boolean; rank: number | null; raw: number | null; answered: boolean; claims: number; held: number; right: boolean; ms: number };
export type Input = { name: string; documents: object[]; cases: (Case & { domain: string })[] };

export async function run(sets: readonly Input[], arm: Strategy): Promise<Result[]> {
  const out: Result[] = [];
  for (const s of sets) {
    const o = archive(s.documents).options;
    for (const c of s.cases) {
      const needs = needsOf(c), ok = (h: Parameters<typeof holds>[1] & { text: string }) => needs.some((n) => holds(n, h, h.text));
      const t = performance.now(), found = (await find(c.question, filterOf(o), { store: o.store, strategy: arm }, 20)).candidates, ms = performance.now() - t;
      const a = await ask(c.question, { ...o, strategy: arm, useCache: false }), at = (l: typeof found) => { const i = l.findIndex((x) => ok(x.hit)); return i < 0 ? null : i + 1; };
      const held = a.claims.filter((cl) => cl.support.verdict === 'supported' && cl.citations.some((x) => needs.some((n) => holds(n, x, cl.text)))).length;
      out.push({ group: `${s.name}/${c.domain}`, kind: c.kind ?? 'all', risky: RISKY.has(c.domain), answerable: needs.length > 0, rank: at(found.filter((x) => o.store.standing(x.hit) === 'current')), raw: at(found), answered: a.status === 'answered', claims: a.claims.length, held, right: needs.length ? held > 0 : a.status === 'abstained', ms });
    }
  }
  return out;
}
export function summary(r: readonly Result[]) {
  const yes = r.filter((x) => x.answerable), no = r.filter((x) => !x.answerable), n = (l: readonly unknown[], of: readonly unknown[]) => [l.length, of.length] as const, sum = (f: (x: Result) => number) => r.reduce((s, x) => s + f(x), 0), t = r.map((x) => x.ms).sort((a, b) => a - b), q = (p: number) => Math.round((t[Math.min(t.length - 1, Math.floor(p * t.length))] ?? 0) * 10) / 10;
  return {
    first: n(yes.filter((x) => x.rank === 1), yes), asReturned: n(yes.filter((x) => x.raw === 1), yes), in5: n(yes.filter((x) => x.rank !== null && x.rank <= 5), yes), in20: n(yes.filter((x) => x.rank !== null), yes), mrr: Math.round((yes.reduce((s, x) => s + (x.rank ? 1 / x.rank : 0), 0) / (yes.length || 1)) * 1000) / 1000,
    /** Quoted claims that hold the fact. */ support: [sum((x) => x.held), sum((x) => x.claims)] as const, right: n(yes.filter((x) => x.right), yes), answered: n(yes.filter((x) => x.answered), yes), refused: n(no.filter((x) => x.right), no),
    /** Anything said that does not answer, where a wrong figure costs most. */ riskyWrong: n(r.filter((x) => x.risky && x.answered && !x.right), r.filter((x) => x.risky)), p50: q(0.5), p95: q(0.95),
  };
}
/** Question by question against the default. */
const pairs = (a: readonly Result[], b: readonly Result[], f: (x: Result) => boolean) => ({ gained: b.filter((x, i) => f(x) && !f(a[i]!)).length, lost: b.filter((x, i) => !f(x) && f(a[i]!)).length });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const json = (p: string) => JSON.parse(readFileSync(p, 'utf8')), folders = process.argv.slice(2).filter((x) => !x.startsWith('--')), at = (n: string) => fileURLToPath(new URL(`../../../fixtures/intake/venture/${n}.json`, import.meta.url));
  const load = (name: string, corpus: string, cases: string): Input => ({ name, documents: json(corpus).documents, cases: json(cases).cases });
  const sets = folders.length ? folders.map((f, i) => load(String(i + 1), join(f, 'corpus.json'), join(f, 'cases.json'))) : ['a', 'b', 'c', 'd', 'e', 'f'].filter((n) => existsSync(at(`corpus-${n}`))).map((n) => load(n, at(`corpus-${n}`), at(`cases-${n}`)));
  console.log(`${folders.length ? 'Sets given by folder' : 'Published sets, no evidence'}. Documents and questions ${digestOf(sets).slice(0, 23)}, second look ${rerankDigest().slice(0, 23)}\n`);
  const all = new Map<string, Result[]>();
  for (const a of ARMS) all.set(a.name, await run(sets, a));
  const p = (x: readonly [number, number]) => `${x[0]}/${x[1]}`, show = (title: string, keep: (r: Result) => boolean) => {
    console.log(`${title}\n\n| Order | First | As returned | In 5 | In 20 | MRR | Claims that hold | Right answers | Answered | Right refusals | Wrong where it costs most | p50 / p95 ms |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
    for (const [name, r] of all) { const s = summary(r.filter(keep)); console.log(`| ${name} | ${p(s.first)} | ${p(s.asReturned)} | ${p(s.in5)} | ${p(s.in20)} | ${s.mrr} | ${p(s.support)} | ${p(s.right)} | ${p(s.answered)} | ${p(s.refused)} | ${p(s.riskyWrong)} | ${s.p50} / ${s.p95} |`); }
    console.log('');
  };
  show('All questions', () => true);
  show('Questions in everyday words', (r) => r.kind === 'everyday' || r.kind === 'paraphrase');
  for (const s of sets) show(`Set ${s.name}`, (r) => r.group.startsWith(`${s.name}/`));
  const base = all.get('linked')!;
  for (const [name, r] of all) if (name !== 'linked') { const f = pairs(base, r, (x) => x.answerable && x.rank === 1), a = pairs(base, r, (x) => x.answerable && x.right), n = pairs(base, r, (x) => !x.answerable && x.right); console.log(`- ${name} against linked: first +${f.gained} -${f.lost}, right answers +${a.gained} -${a.lost}, right refusals +${n.gained} -${n.lost}`); }
  const kinds = [...new Set(base.map((r) => r.kind))].sort(), first = (l: readonly Result[], k: string) => { const y = l.filter((x) => x.kind === k); return y.some((x) => x.answerable) ? `${y.filter((x) => x.rank === 1).length}/${y.length}` : `${y.filter((x) => x.right).length}/${y.length} refused`; };
  console.log(`\n| Kind, first | ${[...all.keys()].join(' | ')} |\n| --- |${' --- |'.repeat(all.size)}`); for (const k of kinds) console.log(`| ${k} | ${[...all.values()].map((l) => first(l, k)).join(' | ')} |`);
}

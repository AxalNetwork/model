import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { about } from '../check.ts';
import { judge } from '../claims.ts';
import { terms } from '../text.ts';

/**
 * Claims that share a passage and differ in one thing: who, what, how much, where, when, or on what condition. The words agree, so only
 * the relation tells a true claim from a false one.
 *
 *   node src/retrieval/test/contrast.ts [--failures] [set.json]
 */
export type Contrast = { id: string; dimension: string; question: string; title: string; passage: string; claim: string; holds: boolean; kind: 'verbatim' | 'paraphrase' | 'false' };
export type Neighbour = { id: string; question: string; title: string; passage: string; answers: boolean };
export type ContrastSet = { name: string; cases: Contrast[]; neighbours: Neighbour[] };
export const contrastSet = (name: string): ContrastSet => JSON.parse(readFileSync(name.endsWith('.json') ? name : new URL(`../../../fixtures/intake/contrast/${name}.json`, import.meta.url), 'utf8'));

export function measureContrast(set: ContrastSet) {
  const ratio = () => ({ passed: 0, of: 0 }), out = { verbatim: ratio(), paraphrase: ratio(), falseAccepted: ratio(), answersAccepted: ratio(), neighboursAccepted: ratio() };
  const dimensions: Record<string, { falseAccepted: number; trueRejected: number }> = {}, failures: { id: string; what: string; reason: string }[] = [], reasons: Record<string, number> = {};
  for (const c of set.cases) {
    const v = judge(c.claim, c.passage, c.question), ok = v.verdict === 'supported', d = dimensions[c.dimension] ??= { falseAccepted: 0, trueRejected: 0 }, r = c.kind === 'false' ? out.falseAccepted : out[c.kind];
    r.of++; if (ok) r.passed++; else reasons[v.reason] = (reasons[v.reason] ?? 0) + 1;
    if (ok === c.holds) continue;
    d[c.holds ? 'trueRejected' : 'falseAccepted']++; failures.push({ id: c.id, what: `${c.dimension}, ${c.kind}`, reason: v.reason });
  }
  for (const n of set.neighbours) {
    const w = new Map(terms(n.question).map((t) => [t, 1])), v = about(n.question, n.passage, { title: n.title, heading: [], sourceId: n.title, text: n.passage, lane: 'research' }, n.passage, w), r = n.answers ? out.answersAccepted : out.neighboursAccepted;
    r.of++; if (v.ok) r.passed++;
    if (v.ok !== n.answers) failures.push({ id: n.id, what: n.answers ? 'answer' : 'neighbour', reason: v.reason });
  }
  return { ...out, dimensions, reasons, failures };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'dev', set = contrastSet(name), r = measureContrast(set), text = new Map([...set.cases.map((c) => [c.id, `${c.claim}  <<  ${c.passage}`] as const), ...set.neighbours.map((c) => [c.id, `${c.question}  <<  ${c.passage}`] as const)]);
  for (const k of ['verbatim', 'paraphrase', 'falseAccepted', 'answersAccepted', 'neighboursAccepted'] as const) console.log(`${k}: ${r[k].passed}/${r[k].of}`);
  console.log(JSON.stringify(r.dimensions)); console.log(JSON.stringify(r.reasons));
  if (process.argv.includes('--failures')) for (const f of r.failures) console.log(`${f.id} [${f.what}] ${f.reason}: ${text.get(f.id)}`);
}

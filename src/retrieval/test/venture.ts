import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AskOptions } from '../ask.ts';
import { diagnose, stageTable } from '../diagnose.ts';
import { evaluate, type Case, type CaseSet, type Ratio } from '../evaluate.ts';
import { STRATEGIES, type Strategy } from '../find.ts';
import { build, reader } from './corpus.ts';

/**
 * Four invented venture studios with their documents and questions. Set A was used to set the rules for documents. Sets B and D were
 * written by sessions that had seen neither the program nor another set, and each was measured once with the rules frozen. Set C
 * served to choose between methods. All four are published, so they are spent: none of them can qualify anything.
 *
 *   node src/retrieval/test/venture.ts          the report as a table
 *   node src/retrieval/test/venture.ts --stages [linked|stated|reranked]   where each failed question went wrong
 *   node src/retrieval/test/venture.ts --json   every count, with the ids of the cases that failed
 */
export type VentureName = 'a' | 'b' | 'c' | 'd';
export const SETS: readonly VentureName[] = ['a', 'b', 'c', 'd'];
type VentureCase = Case & { domain: string };
type VentureSet = Omit<CaseSet, 'cases'> & { cases: VentureCase[] };
const read = (n: string) => JSON.parse(readFileSync(new URL(`../../../fixtures/intake/venture/${n}.json`, import.meta.url), 'utf8'));
export const questions = (set: VentureName): VentureSet => read(`cases-${set}`);
export const studio = (set: VentureName) => archive(read(`corpus-${set}`).documents);
/** An index in memory over invented documents, as one reader of them sees it. */
export function archive(documents: readonly object[]) {
  const b = build(':memory:', documents.map((d) => ({ ...d, lane: 'research' })) as never);
  const options: AskOptions = { ...b.options, reader: { ...reader, scopes: ['venture'], lanes: ['research'] } };
  return { ...b, options };
}
export async function measure(set: VentureName, strategy?: Strategy) {
  const o = studio(set).options, q = questions(set), r = await evaluate(q, { ...o, ...(strategy ? { strategy } : {}) });
  const failed = new Set(r.failures.map((f) => f.id)), domains: Record<string, string> = {};
  for (const d of [...new Set(q.cases.map((c) => c.domain))].sort()) { const own = q.cases.filter((c) => c.domain === d), yes = own.filter((c) => c.expect.length), no = own.filter((c) => !c.expect.length), n = (l: Case[]) => `${l.filter((c) => !failed.has(c.id)).length}/${l.length}`; domains[d] = `${n(yes)} answered, ${n(no)} refused`; }
  return { ...r, domains };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--stages')) {
    const s = STRATEGIES[(['stated', 'reranked'] as const).find((n) => process.argv.includes(n)) ?? 'linked'];
    for (const set of SETS) { const t = await diagnose(questions(set), { ...studio(set).options, strategy: s }); console.log(`\nSet ${set.toUpperCase()}, ${s.name}\n\n${stageTable(t)}`); if (process.argv.includes('--cases')) for (const x of t) if (x.lostAt) console.log(`${x.id} ${x.kind}: ${x.lostAt}, search ${x.searchRank ?? '-'}, rank ${x.rank ?? '-'}, ${x.reason ?? 'answered'}, certainty ${x.certainty ?? '-'}, ${x.unseen}/${x.words} words unseen`); }
    process.exit(0);
  }
  const rows = [], n = (r: Ratio) => `${r.passed}/${r.of}`;
  for (const set of SETS) for (const s of Object.values(STRATEGIES)) rows.push({ letter: set.toUpperCase(), strategy: s.name, ...(await measure(set, s)) });
  if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 2));
  else {
    console.log('| Set | Search | File in 5 | Passage in 5 | Citations that hold | Right answers | Right refusals |\n| --- | --- | --- | --- | --- | --- | --- |');
    for (const r of rows) console.log(`| ${r.letter} | ${r.strategy} | ${n(r.recallAt5)} | ${n(r.passageRecallAt5)} | ${n(r.citationSupport)} | ${n(r.correctAnswers)} | ${n(r.correctAbstentions)} |`);
    for (const r of rows.filter((x) => x.strategy === 'linked' || x.strategy === 'stated')) { console.log(`\nSet ${r.letter}, ${r.strategy}, by domain and by kind of question:`); for (const [k, v] of Object.entries(r.domains)) console.log(`- ${k}: ${v}`); for (const [k, v] of Object.entries(r.byKind)) console.log(`- ${k}: ${n(v)}`); }
  }
}

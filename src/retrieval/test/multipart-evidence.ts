import { fileURLToPath } from 'node:url';
import { ask, askParts, type Answer } from '../index.ts';
import { holds, needsOf } from '../evaluate.ts';
import { archive, questions, SETS, studio } from './venture.ts';

export const docs = [
  ['alpha-q2', 'Alpha Q2', 'Alpha actual revenue was €5 million EUR in Q2 2026.'],
  ['alpha-q3', 'Alpha Q3', 'Alpha actual revenue was €9 million EUR in Q3 2026.'],
  ['alpha-use', 'Alpha forecast', 'Alpha forecast revenue was $6 million USD in Q2 2026.'],
  ['alpha-burn', 'Alpha Q2 burn', 'During Q2 2026, the cash burn Alpha actually recorded totaled €2m EUR.'],
  ['beta-runway', 'Beta runway', 'Beta has a runway of 14 months.'],
  ['beta-lead', 'Beta leadership', 'Nora Feld leads Beta.'],
  ['alpha-lead', 'Alpha leadership', 'Julian Frost leads Alpha.'],
  ['cedar', 'Cedar and Oak Partners Q2', 'Cedar and Oak Partners actual revenue was €7 million EUR in Q2 2026.'],
  ['spruce', 'Spruce Q2', 'Spruce actual revenue was €8 million EUR in Q2 2026.'],
].map(([id, title, text]) => ({ id: id!, title, text: `${text}\n`, scope: 'venture' }));

export const comparisons: readonly { id: string; question: string; expected: readonly (string | null)[] }[] = [
  { id: 'ambiguous', question: 'What was Alpha actual revenue in Q2 2026 in EUR, and what is Beta runway, and who leads it?', expected: ['alpha-q2', 'beta-runway', null] },
  { id: 'reversed', question: 'What is Beta runway, and what was Alpha actual revenue in Q2 2026 in EUR, and who leads it?', expected: ['beta-runway', 'alpha-q2', null] },
  { id: 'named-organization', question: 'What was Cedar and Oak Partners actual revenue in Q2 2026 in EUR, and what was Spruce actual revenue in Q2 2026 in EUR?', expected: ['cedar', 'spruce'] },
  { id: 'two-periods', question: 'What was Alpha actual revenue in Q2 2026 in EUR, and what was its actual revenue in Q3 2026 in EUR?', expected: ['alpha-q2', 'alpha-q3'] },
  { id: 'inherited-scope', question: 'What was Alpha actual revenue in Q2 2026 in EUR, and what was its burn?', expected: ['alpha-q2', 'alpha-burn'] },
  { id: 'currency-and-stage', question: 'What was Alpha actual revenue in Q2 2026 in EUR, and what was its forecast revenue in Q2 2026 in USD?', expected: ['alpha-q2', 'alpha-use'] },
  { id: 'changed-entity', question: 'What was Alpha actual revenue in Q2 2026 in EUR, and who leads Beta?', expected: ['alpha-q2', 'beta-lead'] },
  { id: 'unverified-scope', question: 'What is Beta runway, and what was Alpha actual revenue in Q3 2026 in USD?', expected: ['beta-runway', null] },
  { id: 'overflow', question: 'What is Beta runway, and who leads Beta, and who leads Alpha, and what was Alpha actual revenue in Q2 2026 in EUR, and what was its burn?', expected: ['beta-runway', 'beta-lead', 'alpha-lead', null] },
];

export async function replayMultipart(single = false) {
  const a = archive(docs), options = { ...a.options, useCache: false };
  try {
    const rows = [];
    for (const { id, question, expected } of comparisons) {
      const start = performance.now(), result = single ? null : await askParts(question, options);
      const answers: Answer[] = result ? result.parts.map((part) => part.answer) : [await ask(question, options)];
      const sources = answers.map((answer) => answer.claims.flatMap((c) => c.citations.map((citation) => citation.sourceId)));
      const expectedSomewhere = expected.filter((source): source is string => source !== null);
      const correct = single ? expectedSomewhere.filter((id) => sources.flat().includes(id)).length : expected.filter((id, i) => id !== null && sources[i]?.includes(id)).length;
      const wrong = answers.reduce((count, answer, index) => count + answer.claims.flatMap((claim) => claim.citations).filter((citation) => {
        const document = docs.find((doc) => doc.id === citation.sourceId);
        return !document?.text.includes(citation.quote) || (single ? !expectedSomewhere.includes(citation.sourceId) : expected[index] !== citation.sourceId);
      }).length, 0);
      const rightAbstentions = result ? expected.filter((id, i) => id === null && result.parts[i]?.answer.status === 'abstained').length : 0;
      const whole = wrong === 0 && correct === expectedSomewhere.length && rightAbstentions === expected.length - expectedSomewhere.length;
      rows.push({ id, expected, sources, correct, wrong, rightAbstentions, whole, open: result?.open ?? [], ms: performance.now() - start });
    }
    const p95Ms = rows.map((r) => r.ms).sort((a, b) => a - b)[Math.ceil(rows.length * .95) - 1];
    return { p95Ms, rows };
  } finally { a.store.close(); }
}

// The baseline report does not name its joined pairs. This replay pairs adjacent published questions
// within each set in file order. All arms use the same pairs, labels, archive and settings.
type PublicRow = { ids: string[]; correct: number; facts: number; wrong: number; wrongPart: number; open: number; correctAbstention: number; whole: boolean; ms: number };
async function replayPublic() {
  const arms = ['single', 'parts', 'separate'] as const;
  const reports = [];
  for (const name of SETS) for (const arm of arms) {
    const world = studio(name), questionsInSet = questions(name).cases, options = { ...world.options, useCache: false };
    const rows: PublicRow[] = [];
    try {
      for (let i = 0; i + 1 < questionsInSet.length; i += 2) {
        const pair = questionsInSet.slice(i, i + 2), groups = pair.map(needsOf), needs = groups.flat();
        const joined = `${pair[0]!.question.replace(/[?\s]+$/, '')}, and ${pair[1]!.question}`;
        const start = performance.now();
        const byPart = arm === 'parts' ? await askParts(joined, options) : null;
        const answers = byPart ? byPart.parts.map((p) => p.answer) : arm === 'single' ? [await ask(joined, options)] : [await ask(pair[0]!.question, options), await ask(pair[1]!.question, options)];
        const quotes = answers.flatMap((answer, at) => answer.claims.flatMap((claim) => claim.citations.map((citation) => ({ at, citation, text: claim.text }))));
        const correct = needs.filter((need) => quotes.some(({ citation, text }) => holds(need, citation, text))).length;
        const wrong = quotes.filter(({ citation }) => !needs.some((need) => holds(need, citation, citation.quote))).length;
        const wrongPart = answers.length === 2 ? quotes.filter(({ at, citation }) => !groups[at]!.some((need) => holds(need, citation, citation.quote))
          && groups[1 - at]!.some((need) => holds(need, citation, citation.quote))).length : 0;
        const open = byPart?.open.length ?? answers.filter((a) => a.status === 'abstained').length;
        const correctAbstention = answers.length === 2 ? groups.filter((need, at) => !need.length && answers[at]?.status === 'abstained').length : 0;
        const whole = arm !== 'single' && answers.length === 2 && !wrong && !wrongPart && correct === needs.length && correctAbstention === groups.filter((g) => !g.length).length;
        rows.push({ ids: pair.map((p) => p.id), correct, facts: needs.length, wrong, wrongPart, open, correctAbstention, whole, ms: performance.now() - start });
      }
      const sum = (field: 'correct' | 'facts' | 'wrong' | 'wrongPart' | 'open' | 'correctAbstention') => rows.reduce((n, row) => n + row[field], 0);
      reports.push({ name, arm, pairs: rows.length, correct: sum('correct'), facts: sum('facts'), wrongQuotes: sum('wrong'), wrongPart: sum('wrongPart'),
        open: sum('open'), whole: rows.filter((r) => r.whole).length, correctAbstentions: sum('correctAbstention'),
        p95Ms: rows.map((r) => r.ms).sort((a, b) => a - b)[Math.ceil(rows.length * .95) - 1], modelCalls: 0, rows });
    } finally { world.store.close(); }
  }
  return reports;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = process.argv.includes('--public') ? await replayPublic() : await replayMultipart(process.argv.includes('--single'));
  console.log(JSON.stringify(report, null, 2));
}

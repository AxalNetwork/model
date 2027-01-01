import { fileURLToPath } from 'node:url';
import { conflictBetween, judge, verifyClaim, type Citation } from '../claims.ts';
import { compareStatements, readStatement } from '../quantity.ts';
import type { Hit } from '../store.ts';

function source(text: string, id = 'aster', lane: Citation['lane'] = 'research'): Hit {
  return { text, chunkId: id, sourceId: id, lane, revision: '1', locator: { kind: 'lines', start: 1, end: text.split('\n').length },
    title: 'Synthetic portfolio', rightsKey: id, digest: id, fileDigest: id, reliability: 1, observedAt: '2026-07-01', heading: [], score: 1 };
}
function citation(hit: Hit, quote = hit.text): Citation {
  const { chunkId, sourceId, lane, revision, digest, rightsKey, fileDigest, locator } = hit;
  return { chunkId, sourceId, lane, revision, rightsKey, fileDigest, locator, quote, chunkDigest: digest };
}
const supports = (claim: string, passage: string, question = '') => judge(claim, passage, question).verdict === 'supported';
function quotes(text: string, quote: string, start = 1) {
  const hit = source(text);
  const c = { ...citation(hit, quote), locator: { kind: 'lines' as const, start, end: start } };
  return verifyClaim({ text: quote, citations: [c] }, () => hit).verdict === 'supported';
}
const compares = (a: string, b: string) => {
  const x = readStatement(a), y = readStatement(b);
  return [compareStatements(x, y), compareStatements(y, x)].join('/');
};
function conflict(a: string, b: string, lane: Citation['lane'] = 'research') {
  const x = citation(source(a, 'fund-a')), y = citation(source(b, 'fund-b', lane));
  const q = 'How long is the reporting period in 2026?';
  return [conflictBetween(x, y, q), conflictBetween(y, x, q)].map((c) => c?.resolution ?? 'clear').join('/');
}

type Case = { id: string; category: 'support' | 'quantity' | 'quotation'; expected: boolean | string; run: () => boolean | string };
export const bindingCases: Case[] = [
  { id: 'sign', category: 'support', expected: false, run: () => supports('Aster returned 5%.', 'Aster returned -5%.') },
  { id: 'signed-paraphrase', category: 'support', expected: true, run: () => supports('Aster returned minus 5 percent.', 'Aster returned −5%.') },
  { id: 'large-integer', category: 'support', expected: false, run: () => supports('Aster revenue was $9,007,199,254,740,992.', 'Aster revenue was $9,007,199,254,740,993.') },
  { id: 'fractional-precision', category: 'support', expected: false, run: () => supports('Aster charged 0.1%.', 'Aster charged 0.1000001%.') },
  { id: 'decimal-scale', category: 'support', expected: true, run: () => supports('Aster raised €1.5 million.', 'Aster raised €1,500,000.') },
  { id: 'unit', category: 'support', expected: false, run: () => supports('Aster gained 5%.', 'Aster gained 5 percentage points.') },
  { id: 'currency', category: 'support', expected: false, run: () => supports('Aster raised $5 million.', 'Aster raised €5 million.') },
  { id: 'actor', category: 'support', expected: false, run: () => supports('Investors may release Aster statements.', 'Advisors may release Aster statements.') },
  { id: 'actor-in-comment', category: 'support', expected: false, run: () => supports('Investors may release Aster statements.', '// Advisors may release Aster statements.') },
  { id: 'correct-actor-in-comment', category: 'support', expected: true, run: () => supports('Advisors may release Aster statements.', '// Advisors may release Aster statements.') },
  { id: 'negation', category: 'support', expected: false, run: () => supports('Advisors may release Aster statements.', 'Advisors may not release Aster statements.') },
  { id: 'permission-paraphrase', category: 'support', expected: true, run: () => supports('Advisors can release Aster statements.', 'Advisors may release Aster statements.') },
  { id: 'actual-vs-forecast', category: 'support', expected: false, run: () => supports('Aster revenue was €5 million.', 'Aster forecast revenue was €5 million.') },
  { id: 'metric', category: 'support', expected: false, run: () => supports('Aster profit was €5 million.', 'Aster revenue was €5 million.') },
  { id: 'attribution', category: 'support', expected: false, run: () => supports('Aster returned 5%.', 'Birch said Aster returned 5%.') },
  { id: 'causality', category: 'support', expected: false, run: () => supports('Aster hiring caused sales to rise.', 'Aster hiring rose as sales rose.') },
  { id: 'correct-causality', category: 'support', expected: true, run: () => supports('Aster hiring caused sales to rise.', 'Aster hiring caused sales to rise.') },
  { id: 'missing-period', category: 'support', expected: false, run: () => supports('Aster revenue was €5 million.', 'Aster revenue was €5 million for Q2 2026.') },
  { id: 'missing-month', category: 'support', expected: false, run: () => supports('Aster revenue was €5 million.', 'Aster revenue was €5 million in May.') },
  { id: 'implicit-condition', category: 'support', expected: false, run: () => supports('Aster had 5 million users.', 'Aster had 5 million users, provided it completes its acquisition.') },
  { id: 'question-period', category: 'support', expected: true, run: () => supports('Aster revenue was €5 million.', 'Aster revenue was €5 million for Q2 2026.', 'What was Aster revenue for Q2 2026?') },
  { id: 'shared-year-conflict', category: 'quantity', expected: 'unresolved/unresolved', run: () => conflict('In 2026 the reporting period lasts 30 days.', 'In 2026 the reporting period lasts 60 days.') },
  { id: 'precedence', category: 'quantity', expected: 'code_over_research/code_over_research', run: () => conflict('In 2026 the reporting period lasts 30 days.', 'In 2026 the reporting period lasts 60 days.', 'code') },
  { id: 'distinct-period', category: 'quantity', expected: 'clear/clear', run: () => conflict('In 2025 the reporting period lasts 30 days.', 'In 2026 the reporting period lasts 60 days.') },
  { id: 'rate', category: 'quantity', expected: 'none/none', run: () => compares('Aster fund revenue was €30 million per quarter.', 'Aster fund revenue was €60 million.') },
  { id: 'reordered-entities', category: 'quantity', expected: 'agree/agree', run: () => compares('Aster fund revenue was €30 million and Birch fund revenue was €60 million.', 'Birch fund revenue was €60 million and Aster fund revenue was €30 million.') },
  { id: 'reordered-dispute', category: 'quantity', expected: 'differ/differ', run: () => compares('Aster fund revenue was €30 million and Birch fund revenue was €60 million.', 'Birch fund revenue was €60 million and Aster fund revenue was €40 million.') },
  { id: 'clipped-condition', category: 'quotation', expected: false, run: () => quotes('Aster returned 8% only if Fund II closed.', 'Aster returned 8%') },
  { id: 'exact-condition', category: 'quotation', expected: true, run: () => quotes('Aster returned 8% only if Fund II closed.', 'Aster returned 8% only if Fund II closed.') },
  { id: 'wrong-location', category: 'quotation', expected: false, run: () => quotes('Aster returned 8%.\nAster reviewed forecasts.', 'Aster returned 8%.', 2) },
  { id: 'invented-quote', category: 'quotation', expected: false, run: () => quotes('Aster returned 8%.', 'Aster returned 9%.') },
  { id: 'right-location', category: 'quotation', expected: true, run: () => quotes('Aster reviewed forecasts.\nAster returned 8%.', 'Aster returned 8%.', 2) },
];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = bindingCases.map(({ id, category, expected, run }) => {
    const start = performance.now(), actual = run();
    return { id, category, expected, actual, correct: expected === actual, ms: performance.now() - start };
  });
  const latency = rows.map((r) => r.ms).sort((a, b) => a - b);
  console.log(JSON.stringify({ p95Ms: latency[Math.ceil(latency.length * .95) - 1], rows }, null, 2));
}

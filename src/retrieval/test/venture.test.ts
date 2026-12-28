import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, evaluate } from '../index.ts';
import { DEFAULT_STRATEGY, STRATEGIES } from '../find.ts';
import { closest, disagree, elsewhere, measures, periods } from '../about.ts';
import { needsLive } from '../ask.ts';
import { businessRelated, related, relatedFor } from '../expand.ts';
import { answersInForm, documentCertainty } from '../rank.ts';
import { measure, questions, SETS, studio } from './venture.ts';

const of = (text: string, title = 'Notes', heading: string[] = []) => ({ title, heading, text });

/** Quotations that hold, quotations given, right answers and right refusals. A rise is good news: record it. A fall is a regression. */
const RECORDED = {
  linked: { a: [20, 25, 20, 37], b: [24, 27, 24, 32], c: [23, 28, 23, 31], d: [27, 31, 27, 36] },
  stated: { a: [36, 37, 36, 39], b: [27, 32, 27, 31], c: [26, 28, 26, 34], d: [29, 34, 29, 35] },
} as const;
for (const set of SETS) test(`the invented studio ${set} gives its recorded results, and qualifies nothing`, async () => {
  for (const s of ['linked', 'stated'] as const) {
    const r = await measure(set, STRATEGIES[s]);
    assert.deepEqual([r.citationSupport.passed, r.citationSupport.of, r.correctAnswers.passed, r.correctAbstentions.passed], RECORDED[s][set], s);
    assert.equal(r.unauthorizedRetrievals, 0);
    assert.equal(r.qualified, false);
    assert.ok(r.blockers.includes('corpus_is_synthetic') && r.blockers.includes('no_independent_reviewer'));
  }
});

test('reading statement by statement stays a choice until it proves better on questions it has not seen', () => {
  assert.equal(DEFAULT_STRATEGY, STRATEGIES.linked);
  assert.ok(!('statements' in DEFAULT_STRATEGY));
});

test('another project sees nothing of a studio, not even as a place to look', async () => {
  const { options } = studio('a'), other = { ...options, reader: { ...options.reader, scopes: ['engineering'] } };
  const r = await evaluate(questions('a'), other);
  assert.deepEqual([r.correctAnswers.passed, r.recallAt5.passed, r.citationSupport.of], [0, 0, 0]);
  for (const c of questions('a').cases.slice(0, 20)) { const a = await ask(c.question, other); assert.deepEqual([a.claims, a.leads, a.conflicts], [[], [], []]); }
});

test('a passage about another company, fund, year, quarter or kind is not about the question', () => {
  for (const [q, c, why] of [
    ['What did Orvane pay in rent?', of('Belltide pays 900 euros in rent.'), 'another_name'], ['How large is Fund II?', of('The target is $40 million.', 'Fund III plan'), 'another_name'], ['Who led the Series A?', of('The Series B was led by Quill.'), 'another_name'],
    ['What was the churn rate in 2024?', of('Churn was 2% a month.', 'Metrics 2025'), 'another_period'], ['What was churn in Q2 2025?', of('Churn was 2%.', 'Metrics, third quarter of 2025'), 'another_period'],
    ["What is Ada Venn's salary?", of('Contact: Ada Venn.'), 'amount_missing'], ["What is Ada Venn's home town?", of('Contact: Ada Venn.'), 'attribute_missing'], ['What valuation did we agree?', of('The valuation was agreed in May.'), 'amount_missing'], ['How much memory does the job need?', of('The job needs 3 reviewers and memory.'), 'amount_missing'],
  ] as const) assert.equal(elsewhere(q, c), why, q);
  assert.equal(elsewhere('How big is the medium barrel?', of('The small barrel holds 2 litres. The large barrel holds 9 litres.'), new Set(['medium'])), 'another_kind');
  for (const [q, c] of [
    ['What did Orvane pay in rent?', of('It pays 900 euros.', 'Orvane costs')], ['How large is Fund II?', of('Target: $55 million', 'Fund II plan')], ['How many days off do UK staff get?', of('Staff in the United Kingdom get 27 days.')], ['How many days off do UK staff get?', of('British staff get 27 days.')], ['What was the NPS?', of('Net promoter score: 52')],
    ['How large is the European market?', of('In Europe it is worth 2 billion euros.')], ['What was churn in Q3 2025?', of('Churn was 2%.', 'Metrics, third quarter of 2025')], ["What is Ada Venn's salary?", of('Ada Venn: pay of 50,000 euros')], ['What was churn in 2024?', of('Churn was 2%.')],
  ] as const) assert.equal(elsewhere(q, c), null, q);
});

test('periods and amounts are read as written, and other numbers are not taken for them', () => {
  const p = periods('Q3 2025 against the second quarter of 2024. Budget: $2025, 2030 euros, 1.2024'); assert.deepEqual([[...p.years].sort(), [...p.parts].sort()], [['2024', '2025', '2030'], ['q2', 'q3']]);
  const m = measures('It cost $1.5 million, 2 billion euros, £300k, 12% and 14 days, retried 5 times'); assert.deepEqual(['$', '€', '£', '%', 'd', 'count'].map((k) => [...(m.get(k) ?? [])].join()), ['1500000', '2000000000', '300000', '12', '14', '5']);
});

test('two current documents that give different amounts disagree, and different matters do not', () => {
  const q = 'What was the average monthly burn of Orvane?', w = new Map([['averag', 1], ['month', 1], ['burn', 1], ['orvan', 1]]), a = of('Orvane had an average monthly burn of $265,000.'), b = of('| Line | Amount |\n| --- | --- |\n| Burn, monthly average | $210,000 |', 'Orvane board pack');
  assert.equal(disagree(q, a, b, w), true);
  assert.equal(disagree(q, a, of('| Line | Amount |\n| --- | --- |\n| Burn, monthly average | $265,000 |', 'Orvane board pack'), w), false);
  assert.equal(disagree(q, a, of('Orvane sold 14 sites.'), w), false);
  assert.equal(disagree(q, a, of('Orvane had an average monthly burn of 14%.'), w), false, 'money and a share are not compared');
  assert.equal(disagree(`Why ${q}`, a, b, w), false);
  assert.match(closest(q, b, w).text, /210,000/);
});

test('"currently" can ask for the rule in force or for a reading, and only a reading needs a live source', () => {
  for (const q of ['What is the smallest ticket we currently accept?', 'How soon must I file receipts under the current rules?', 'What is the current target for recovery?', 'What do we pay for travel now?']) assert.equal(needsLive(q), false, q);
  for (const q of ['How many messages are waiting at the moment?', 'What is the balance right now?', 'Who is on call right now?', 'Is the worker healthy at the moment?', 'How many tickets are open today, and should we worry?']) assert.equal(needsLive(q), true, q);
});

test('business words stand in for each other among documents only, and small numbers may be words', () => {
  assert.ok(businessRelated('churn').includes('attrition') && !related('churn').includes('attrition'));
  assert.equal(relatedFor({ commit: 'a'.repeat(40), reader: { lanes: ['code', 'research'] } }), related);
  assert.equal(relatedFor({ reader: { lanes: ['research'] } }), businessRelated);
  assert.deepEqual([answersInForm('How many people must agree?', 'Two reviewers agree.'), answersInForm('How long is it kept?', 'It is kept for eighteen months.'), answersInForm('How long is it kept?', 'It is kept 3 in all.'), answersInForm('Who agrees?', 'Two.')], [true, true, false, null]);
  assert.ok(documentCertainty({ cover: 1, lead: 7.5, form: true }) > 0.8 && documentCertainty({ cover: 0.3, lead: 0, form: false }) < 0.2);
});

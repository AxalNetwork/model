import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, askedTwin, type AskOptions } from '../index.ts';
import { withoutTwins } from '../twins.ts';
import { archive } from './venture.ts';

const both = (q: string, a: string, b: string) => { const x = askedTwin(q, a, b), y = askedTwin(q, b, a); assert.deepEqual(y, x === null ? null : 1 - x, 'the order of the titles may not matter'); return x; };
test('the question picks one of two documents of one kind', () => {
  assert.equal(both('What did a skipped visit cost in the winter survey?', 'Skipped visit survey, winter 2025', 'Skipped visit survey, summer 2025'), 0);
  assert.equal(both('How many wards were open at the end of June 2025?', 'Osprane operating report, second quarter 2025', 'Osprane operating report, third quarter 2025'), 0);
  assert.equal(both('How many growers are in the Icelandic market?', 'Market size: tomatoes in Norway', 'Market size: tomatoes in Iceland'), 1);
});
test('it does not choose if the question leaves it open or the titles are of two kinds', () => {
  assert.equal(both('What did a skipped visit cost?', 'Skipped visit survey, winter 2025', 'Skipped visit survey, summer 2025'), null);
  assert.equal(both('What did a skipped visit cost in winter and in summer?', 'Skipped visit survey, winter 2025', 'Skipped visit survey, summer 2025'), null);
  assert.equal(both('How much of Fund II is kept for later rounds?', 'Later rounds in Fund II', 'Osprane Fund II: summary of terms'), null);
  assert.equal(both('What did a skipped visit cost in winter and in summer, seen from 2025?', 'Skipped visit survey, winter 2024', 'Skipped visit survey, summer 2025'), null);
  // One word that fits is not enough when the title says more.
  assert.equal(both('What were the final results of the second trial?', 'Osprane battery trial, site one: results', 'Osprane battery trial, site two: interim note'), null);
  assert.equal(both('What is the limit?', 'Rules', 'Rules'), null);
});
const doc = (id: string, title: string, text: string) => ({ id, title, text, scope: 'venture' });
const FILL = Array.from({ length: 6 }, (_, i) => doc(`fill-${i}`, `Kitchen list ${i}`, `The kitchen orders ${i + 2} crates of plums and stores them on shelf ${i + 1}.`));
const survey = (id: string, when: string, n: number, title = `Skipped visit survey, ${when} 2025`) => doc(id, title, `We asked wards how often guests stay away, and what it costs.\n\n- A skipped visit cost the ward £${n} on average.\n- Mondays were the worst day.\n`);
const WINTER = 'How much did a skipped visit cost the ward on average in the winter survey?';
const shown = async (q: string, documents: object[], over: Partial<AskOptions> = {}) => { const a = archive(documents); try { return await ask(q, { ...a.options, ...over }); } finally { a.store.close(); } };
test('a survey of another season is no rival, and a real disagreement stays one', async () => {
  const [winter, summer] = [survey('s-winter', 'winter', 41), survey('s-summer', 'summer', 57)];
  const one = await shown(WINTER, [winter, summer, ...FILL], { minCertainty: 0.3 });
  assert.deepEqual([one.status, one.conflicts.length, one.claims.map((c) => c.citations[0]!.sourceId)], ['answered', 0, ['s-winter']]);
  for (const [q, other] of [[WINTER, survey('s-again', 'winter', 57, 'Figures of the winter 2025 survey of skipped visits')], ['How much did a skipped visit cost the ward on average?', summer]] as const) {
    const two = await shown(q, [winter, other, ...FILL], { minCertainty: 0.3 });
    assert.deepEqual([two.status, two.reason], ['abstained', 'conflicting_evidence'], q);
  }
});
test('a neighbour that is set aside does not make an answer surer', async () => {
  const beside = await shown(WINTER, [survey('s-winter', 'winter', 41), survey('s-summer', 'summer', 57), ...FILL]), alone = await shown(WINTER, [survey('s-winter', 'winter', 41), ...FILL]);
  assert.ok(beside.certainty! < alone.certainty!, `${beside.certainty} >= ${alone.certainty}`);
});
test('only documents are set aside, and only the first twelve are compared', () => {
  const at = (lane: string, sourceId: string, title: string) => ({ hit: { lane, sourceId, title } }), q = 'What does the winter survey say?', list = [at('code', 'c', 'Survey, summer'), at('research', 'a', 'Survey, winter'), at('research', 'b', 'Survey, summer')];
  assert.deepEqual(withoutTwins(q, list).map((x) => x.hit.sourceId), ['c', 'a']);
  assert.deepEqual(withoutTwins(q, [at('code', 'c', 'Survey, winter'), at('research', 'b', 'Survey, summer')]).map((x) => x.hit.sourceId), ['c', 'b']);
  assert.equal(withoutTwins(q, list, 2).length, 3);
});

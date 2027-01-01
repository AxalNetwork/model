import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, askParts, splitQuestion } from '../index.ts';
import { MOST_PARTS } from '../parts.ts';
import { withdraw } from './corpus.ts';
import { archive } from './venture.ts';
import { docs as financialDocs, replayMultipart } from './multipart-evidence.ts';

const is = (q: string, ...parts: string[]) => assert.deepEqual(splitQuestion(q), parts.length ? parts : [q]);
test('a question with two questions in it gives both', () => {
  is('How much did Osprane raise, and who led the round?', 'How much did Osprane raise?', 'Who led the round?');
  is('Which queue holds the mail? How often does the worker retry?', 'Which queue holds the mail?', 'How often does the worker retry?');
  is('Under which law was the fund set up, and in which year does it close?', 'Under which law was the fund set up?', 'In which year does it close (the fund)?');
});
test('a word that points back keeps what it points to', () => {
  is('How much did Osprane raise and what is its runway?', 'How much did Osprane raise?', 'What is its runway (Osprane)?');
  is('Which theme gets most of the money, and how big is it?', 'Which theme gets most of the money?', 'How big is it?');
});
test('two things that are compared are asked for one at a time', () => {
  is('What is the difference in burn between Osprane and Tarvo?', 'What is the burn of Osprane?', 'What is the burn of Tarvo?');
  is('What is the yearly fee of Fund I and Fund II?', 'What is the yearly fee of Fund I?', 'What is the yearly fee of Fund II?');
  is("What were Osprane's and Tarvo's sales?", "What were Osprane's sales?", "What were Tarvo's sales?");
});
test('one question stays as it is, letter for letter', () => {
  for (const q of ['Who may read and edit deals?', 'How big is the market in the Netherlands and Flanders?', 'What are the terms of the Research and Development grant?', 'What was the burn in March and April?', 'How do we test and release software?', 'Is the exporter enabled, and since when?', 'who leads osprane', 'What and who leads the Osprane fund?', 'Osprane raised a seed round and who led the Osprane round?', 'What is the fee if both Fund I and Fund II close?', 'What is the joint fee of both Fund I and Fund II?', 'How did sales differ between March and April?', 'Osprane and Tarvo: which is larger?', `What does ${'very '.repeat(420)}old rule 1 say, and what does harbour rule 2 say?`, 'What happens if both Ines and Ruben leave the fund?', '']) is(q);
});
test('the number of parts is bounded, and nothing is lost', () => {
  const many = Array.from({ length: 30 }, (_, i) => `what does harbour rule ${i} say`).join(', and '), parts = splitQuestion(many);
  assert.equal(MOST_PARTS, 4); assert.equal(parts.length, 4); assert.match(parts.at(-1)!, /rule 29 say/);
  assert.ok(splitQuestion('What is the difference between Fund I and Fund II, and what is the fee of Fund III and Fund IV, and how does Fund V differ from Fund VI?').length <= MOST_PARTS);
  const from = performance.now(); for (const t of ['and what '.repeat(200), 'A and '.repeat(300), 'Aa '.repeat(600), 'x'.repeat(1_000_000)]) splitQuestion(t); assert.ok(performance.now() - from < 2000);
});

const doc = (id: string, title: string, text: string) => ({ id, title, text, scope: 'venture' });
const DOCS = [doc('round', 'Osprane seed round', 'Osprane raised €2.6 million in its seed round.\n'), doc('leave', 'Staff handbook: holidays', 'Everyone gets 27 days of paid holiday a year.\n'), ...Array.from({ length: 6 }, (_, i) => doc(`fill-${i}`, `Kitchen list ${i}`, `The kitchen orders ${i + 2} crates of plums for shelf ${i + 1}.\n`))];
const Q = 'How much did Osprane raise in its seed round, and how many days of paid holiday does everyone get a year?';
test('every part is answered from its own source, and one that is not is named', async () => {
  const a = archive(DOCS), r = await askParts(Q, a.options), from = r.parts.map((p) => p.answer.claims[0]?.citations[0]?.sourceId);
  assert.deepEqual([r.status, from, r.open], ['answered', ['round', 'leave'], []]);
  const half = await askParts('How much did Osprane raise in its seed round, and how many boats does the harbour master own?', a.options);
  assert.equal(half.status, 'partial'); assert.deepEqual(half.open.map((x) => x.question), ['How many boats does the harbour master own?']);
  assert.equal((await askParts('How many boats does the harbour master own?', a.options)).status, 'abstained');
  a.store.close();
});
test('a reader without the right to one source gets that part refused, without a word about the source', async () => {
  const a = archive(DOCS), ledger = withdraw(a.state.ledger, 'src_leave');
  const r = await askParts(Q, { ...a.options, ledger: () => ledger });
  assert.deepEqual(r.parts.map((p) => p.answer.claims.length > 0), [true, false]); assert.ok(!JSON.stringify(r).includes('27 days') && !JSON.stringify(r).includes('src_leave')); a.store.close();
});
test('a withdrawal while the last part is asked takes back the first', async () => {
  const a = archive(DOCS), before = a.state.ledger, after = withdraw(before, 'src_round'), whole = { n: 0 };
  await askParts(Q, { ...a.options, useCache: false, ledger: () => { whole.n++; return before; } });
  let n = 0; const r = await askParts(Q, { ...a.options, useCache: false, ledger: () => (++n > whole.n - 2 ? after : before) });
  assert.equal(r.parts[0]!.answer.reason, 'evidence_withdrawn'); assert.ok(!JSON.stringify(r).includes('2.6 million')); a.store.close();
});

test('each requested financial fact keeps its entity, period, metric, currency and stage', async () => {
  const { rows } = await replayMultipart();
  for (const row of rows) assert.ok(row.whole, JSON.stringify(row));
});

test('each part preserves its original span, with a specific reason for a withheld follow-up', async () => {
  const a = archive(DOCS);
  try {
    const question = '  How much did Alpha raise, and what is the runway of Beta and who leads it?  ';
    const result = await askParts(question, a.options);
    assert.deepEqual(result.parts.map((p) => p.scope.entity), ['Alpha', 'Beta', null]);
    for (const p of result.parts) assert.equal(question.slice(p.scope.from, p.scope.to), p.source);
    assert.equal(result.parts[2]?.scope.reference, 'ambiguous');
    assert.equal(result.open.at(-1)?.reason, 'ambiguous_reference');
    const local = await askParts('What is the revenue of Alpha, and what did Beta raise in its seed round?', a.options);
    assert.equal(local.parts[1]?.scope.reference, 'explicit');
    assert.equal(local.parts[1]?.scope.entity, 'Beta');
    const joint = await askParts('Alpha and Beta: which had higher revenue?', a.options);
    assert.equal(joint.parts.length, 1);
    assert.deepEqual(joint.parts[0]?.scope.entities, ['Alpha', 'Beta']);
    assert.equal(joint.status, 'abstained');
  } finally { a.store.close(); }
});

test('a cancelled multipart operation withholds unprocessed facts', async () => {
  const a = archive(DOCS), cancel = new AbortController();
  cancel.abort();
  try {
    const answer = await askParts(Q, { ...a.options, cancel: cancel.signal });
    assert.equal(answer.status, 'abstained');
    assert.equal(answer.parts.length, 2);
    assert.deepEqual(answer.open.map((o) => o.reason), ['part_cancelled', 'part_cancelled']);
    assert.ok(answer.parts.every((p) => !p.answer.claims.length));
  } finally { a.store.close(); }
});

test('a quarter or actual cannot stand in for the requested year or forecast', async () => {
  const a = archive(financialDocs.filter((d) => ['alpha-q2', 'beta-runway'].includes(d.id)));
  try {
    for (const q of ['What was Alpha actual revenue in 2026?', 'What was Alpha forecast revenue in Q2 2026?']) {
      const single = await ask(q, a.options);
      assert.equal(single.claims[0]?.citations[0]?.sourceId, 'alpha-q2', 'the core answer proposes the near miss');
      const result = await askParts(`What is Beta runway, and ${q}`, a.options);
      assert.equal(result.status, 'partial');
      assert.deepEqual(result.parts[1]?.answer.claims, []);
      assert.deepEqual(result.open, [{ question: q, reason: 'part_scope_unverified' }]);
    }
  } finally { a.store.close(); }
});

test('a table value is checked against its own reporting column', async () => {
  const b = archive([financialDocs.find((d) => d.id === 'beta-runway')!, {
    id: 'alpha-table', title: 'Alpha actual revenue Q2 2026 EUR Q3 2026 USD', scope: 'venture',
    text: '| Account | Q2 2026 actual EUR | Q3 2026 forecast USD |\n|---|---|---|\n| Alpha revenue | €5 million | $9 million |\n| Spruce revenue | €8 million | $10 million |\n',
  }]);
  try {
    const run = (q: string) => askParts(`What is Beta runway, and ${q}`, b.options);
    assert.equal((await run('What was Alpha actual revenue in Q2 2026 in EUR?')).status, 'answered');
    assert.equal((await run('What was Alpha forecast revenue in Q3 2026 in USD?')).status, 'answered');
    const mismatched = await run('What was Alpha forecast revenue in Q2 2026 in EUR?');
    assert.equal(mismatched.status, 'partial');
    assert.equal(mismatched.open[0]?.reason, 'part_scope_unverified');
  } finally { b.store.close(); }
});

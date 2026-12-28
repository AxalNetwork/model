import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, type Judge } from '../index.ts';
import { meanings } from '../concepts.ts';
import { evidenceCertainty, evidenceFloor, evidenceFor, says } from '../evidence.ts';
import { fitsKind, kindOf, namesNobody } from '../kind.ts';
import { namesNothing } from '../about.ts';
import { filterOf } from '../ask.ts';
import { find, STRATEGIES, type Strategy } from '../find.ts';
import { tokens } from '../text.ts';
import { build, reader, withdraw } from './corpus.ts';

const doc = (id: string, title: string, text: string) => ({ id, lane: 'research' as const, title, text, scope: 'venture' });
const DOCS = [
  doc('cap', 'Founder pay', '# Founder pay\n\nThe salary of a founder is capped at 71,000 euros a year until the seed round closes.\n'),
  doc('leave', 'Leave', '# Leave\n\nEverybody gets 27 days of paid leave a year.\n'),
  doc('old', 'Leave, former rules', 'NO LONGER APPLIES. Kept for reference.\n\nEverybody gets 21 days of paid leave a year.\n'),
  doc('plan', 'DRAFT: sabbatical', 'DRAFT for comment.\n\nAfter five years a sabbatical of 60 days is paid in full.\n'),
  doc('mail', 'Outage', '# Outage\n\nThe mail provider was slow to answer last spring, so invoices went out twice.\n'),
  doc('sites', 'Sites', '# Sites\n\nOrvane runs 14 sites in Denmark. Quernbase is the database there.\n'),
];
const open = () => { const b = build(':memory:', DOCS); return { ...b, o: { ...b.options, reader: { ...reader, scopes: ['venture'], lanes: ['research' as const] }, useCache: false } }; };
const judge = (f: (p: string, q: string) => number, minSupport = 0.8): Judge => ({ local: true, model: 'stub', minSupport, support: async (q, ps) => ps.map((p) => f(p, q)) });

test('a phrase stands for its meaning as a whole, and its parts do not', () => {
  const of = (t: string) => new Set(meanings(tokens(t)).map((m) => m.meaning)), shared = (a: string, b: string) => [...of(a)].some((m) => of(b).has(m));
  for (const [a, b] of [['pull the plug', 'kill criteria'], ['money in the bank', 'cash balance'], ['time off', 'annual leave']] as const) assert.ok(shared(a, b), `${a} / ${b}`);
  assert.ok(!shared('a plug', 'kill criteria'));
});

test('the kind of answer is read from the question, and a number belongs to what stands beside it', () => {
  assert.deepEqual(['Who signs?', 'When does it start?', 'How long is the notice period?', 'How many sites are there?', 'Why was it closed?', 'Tell me about Orvane'].map(kindOf), ['person', 'date', 'time', 'count', 'reason', null]);
  assert.equal(fitsKind('How many sites does Orvane run?', 'Orvane runs 14 sites in Denmark.'), true);
  assert.equal(fitsKind('How many sites does Orvane run?', 'Orvane sold the sites after 14 months.'), false);
  assert.equal(fitsKind('How many customers does Orvane have?', 'Orvane stopped phone support for customers with fewer than 20 employees.'), false);
  assert.equal(fitsKind('How long is the notice period?', 'The notice period is written in the contract.'), false);
  assert.equal(fitsKind('How often is it retried?', 'It is retried at most 5 times.'), true);
});

test('a question for a name needs one that it did not hold itself', () => {
  const q = 'Which mail provider does Orvane use?';
  assert.equal(namesNobody(q, ['The mail provider of Orvane was slow.']), true);
  for (const t of ['Orvane sends mail through Quillby.', '| Mail provider | Quillby |', 'Quillby is the mail provider.']) assert.equal(namesNobody(q, [t]), false, t);
  assert.equal(namesNobody('How slow is it?', ['very']), false);
});

test('a region has several names, and never stands for another one', () => {
  const t = (text: string) => [{ title: 'Notes', heading: [], text }];
  assert.equal(namesNothing('What do Scandinavian teams pay?', t('Offices in Sweden pay 900 euros.')), false);
  assert.equal(namesNothing('What do Scandinavian teams pay?', t('Offices in Spain pay 900 euros.')), true);
  assert.equal(namesNothing('What was the NPS in May?', t('The net promoter score was 41.')), false);
  assert.equal(namesNothing('What did the XQZ cost?', t('It cost 900 euros.')), true);
});

test('one statement has to speak to the question, and a word nobody uses does not outweigh the rest', () => {
  const w = new Map([['orvan', 3], ['site', 2], ['denmark', 2], ['quux', 9]]), h = { title: 'Notes', heading: [], text: 'Orvane is old.\n\nOrvane runs 14 sites in Denmark.\n\nThe lift is slow.' };
  const e = evidenceFor('How many Orvane sites are in Denmark?', w)(h);
  assert.match(e.text, /14 sites/); assert.equal(e.miss, 0); assert.equal(e.fits, true);
  const strange = (unseen: Set<string>) => evidenceFor('How many Orvane sites are in Denmark quux?', w, unseen)(h).miss;
  assert.ok(strange(new Set(['quux'])) < strange(new Set()));
  assert.ok(evidenceCertainty({ ...e, cover: 1 }, 8) > evidenceCertainty({ ...e, cover: 0.3 }, 8) && evidenceCertainty(e, 8) > evidenceCertainty(e, 0) && evidenceCertainty(e, 4) > evidenceCertainty({ ...e, miss: 0.4 }, 4));
  assert.ok(evidenceFloor({ ...e, fits: false }) > evidenceFloor(e)); assert.equal(evidenceFloor({ ...e, nameless: true }), Infinity);
  assert.deepEqual([says('Snapshots expire after 20 minutes.', 'Second page: snapshots expire after 20 minutes.'), says('Snapshots expire after 20 minutes.', 'Snapshots expire after 30 minutes.'), says('Orvane sold sites', 'Orvane bought a lift')], [true, false, false]);
});

test('reading statement by statement is a search to choose, and finds one statement', async () => {
  const { o } = open(), q = 'How many sites does Orvane run in Denmark?', found = async (strategy: Strategy) => (await find(q, filterOf(o), { store: o.store, strategy })).candidates[0]!.evidence?.text;
  assert.equal(await found(STRATEGIES.linked), undefined); assert.match((await found(STRATEGIES.stated))!, /14 sites/);
  const a = await ask(q, { ...o, strategy: STRATEGIES.stated }); assert.match(a.answer, /14 sites/);
  assert.equal((await ask('Which mail provider was slow to answer last spring?', { ...o, strategy: STRATEGIES.stated })).status, 'abstained');
  // A second copy of the same statement is no rival.
  const twin = build(':memory:', [...DOCS, doc('sites-copy', 'Sites, copy', '# Sites\n\nOrvane runs 14 sites in Denmark. Quernbase is the database there.\n')]);
  assert.equal((await ask(q, { ...twin.options, reader: o.reader, useCache: false, strategy: STRATEGIES.stated })).status, 'answered');
});

test('the same file stored twice does not make its answer doubtful, and another text on the matter still does', async () => {
  const q = 'What is the management fee of Fund Alder?', fee = '# Terms of Fund Alder\n\nThe management fee of Fund Alder is 2.1% of commitments a year.\n';
  const put = (...more: ReturnType<typeof doc>[]) => ask(q, { ...build(':memory:', [...DOCS, doc('fee', 'Terms', fee), ...more]).options, reader: { ...reader, scopes: ['venture'], lanes: ['research'] }, useCache: false });
  const one = await put(), two = await put(doc('fee-copy', 'Terms, copy', fee));
  assert.deepEqual([one.status, two.status], ['answered', 'answered']); assert.ok(two.certainty! > 0.6);
  assert.equal((await put(doc('fee-other', 'Terms, other', fee.replace('2.1%', '2.4%')))).reason, 'conflicting_evidence');
});

const EVERYDAY = 'What happens to my wallet while the seed is still open?';
test('a local judge finds what shared words cannot, and without one the question is refused', async () => {
  const { o } = open(), by = judge((p) => (p.includes('capped') ? 0.95 : 0.05));
  assert.equal((await ask(EVERYDAY, o)).status, 'abstained');
  const a = await ask(EVERYDAY, { ...o, judge: by });
  assert.equal(a.status, 'answered'); assert.match(a.answer, /71,000/); assert.equal(a.claims.length, 1); assert.equal(a.certainty, 0.95);
  assert.equal((await ask(EVERYDAY, { ...o, judge: judge((p) => (p.includes('capped') ? 0.79 : 0.05)) })).reason, 'weak_evidence');
});

test('a judge that is sure of everything lifts no other refusal', async () => {
  const { o, state } = open(), seen: string[] = [], by = judge((p) => { seen.push(p); return 1; });
  assert.ok(!/60 days|21 days/.test((await ask('How many days of sabbatical are paid after five years?', { ...o, judge: by })).answer));
  assert.ok(seen.every((p) => !p.includes('21 days') && !p.includes('sabbatical')), 'it is not shown drafts or replaced documents');
  assert.equal((await ask('How many sites does Belltide run in Denmark?', { ...o, judge: by })).status, 'abstained');
  assert.equal((await ask(EVERYDAY, { ...o, reader: { ...o.reader, scopes: ['other'] }, judge: by })).status, 'abstained');
  // A withdrawal that comes in while the model runs counts.
  const late: Judge = { ...by, support: async (_, ps) => { state.ledger = withdraw(state.ledger, 'src_cap'); return ps.map(() => 1); } };
  const a = await ask('What is the salary of a founder capped at?', { ...o, judge: late });
  assert.ok(!JSON.stringify(a).includes('71,000'));
});

test('a judge that fails leaves the word rules in charge, and its failure is not remembered', async () => {
  const { o } = open(), q = 'How many days of paid leave does everybody get a year?', plain = await ask(q, o);
  assert.match(plain.answer, /27 days/);
  const broken: Judge[] = [{ ...judge(() => 1), support: async () => { throw new Error('gone'); } }, judge(() => NaN), judge(() => 2), judge(() => -1), judge(() => 1, 0.2), { ...judge(() => 1), support: async () => [1] }, { ...judge(() => 1), support: async () => 'yes' as never }];
  for (const b of broken) { const a = await ask(q, { ...o, judge: b }); assert.equal(a.answer, plain.answer); assert.deepEqual(a.notes, [...plain.notes, 'local_model_failed_so_word_rules_decided'].sort()); }
  const cached = { ...o, useCache: true };
  await ask(q, { ...cached, judge: broken[0]! });
  assert.ok(!(await ask(q, { ...cached, judge: judge((p) => (p.includes('27 days') ? 1 : 0)) })).notes.includes('local_model_failed_so_word_rules_decided'));
  // Nor is an answer kept that a model decided: its approval can end.
  const by = judge((p) => (p.includes('27 days') ? 1 : 0)); let calls = 0;
  const counted: Judge = { ...by, support: async (a, b) => { calls++; return by.support(a, b); } };
  for (let i = 0; i < 2; i++) await ask(q, { ...cached, judge: counted });
  assert.equal(calls, 2);
});

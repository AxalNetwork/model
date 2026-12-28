import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conflictBetween, type Citation } from '../index.ts';
import { terms } from '../text.ts';
import { compareStatements, readStatement, samePeriod } from '../quantity.ts';

let n = 0;
const cite = (quote: string, over: Partial<Citation> = {}): Citation => ({ chunkId: `c${++n}`, sourceId: `s${n}`, lane: 'research', revision: '1', locator: { kind: 'lines', start: 1, end: 1 }, quote, chunkDigest: 'd', rightsKey: 'r', fileDigest: `f${n}`, ...over });
const Q = 'How long is the reporting period of the fund, and what are its fee, burn, revenue, limit, logs, users, notice and investors?';
/** The answer has to be the same whichever source comes first. */
function verdict(a: string, b: string, q = Q) { const [x, y] = [cite(a), cite(b)], one = conflictBetween(x, y, q), two = conflictBetween(y, x, q); assert.equal(one?.kind, two?.kind, `${a} <> ${b}`); return one; }
const differ = (...l: [string, string][]) => { for (const [a, b] of l) { const c = verdict(a, b); assert.equal(c?.kind, 'number', `${a} <> ${b}`); assert.equal(c?.resolution, 'unresolved'); } };
const clear = (...l: [string, string][]) => { const q = Q; for (const [a, b] of l) {
  assert.equal(verdict(a, b), null, `${a} <> ${b}`);
  // Clear because of what the amounts mean, and not because the sentences have too little in common to be looked at.
  const [x, y] = [a, b].map((t) => new Set(terms(t).filter((w) => !/^\d/.test(w)))) as [Set<string>, Set<string>], shared = [...x].filter((w) => y.has(w)).length;
  assert.ok(terms(q).filter((w) => x.has(w) && y.has(w)).length >= 2, `not asked: ${a} <> ${b}`);
  assert.ok(shared >= 3 && shared / Math.min(x.size, y.size) >= 0.75, `not alike: ${a} <> ${b}`);
} };

test('the pair of #221: a shared year does not hide 30 against 60 days', () => {
  differ(['The reporting period lasts 30 days.', 'The reporting period lasts 60 days.'], ['In 2026 the reporting period lasts 30 days.', 'In 2026 the reporting period lasts 60 days.'], ['The reporting period lasts 30 days in 2026.', 'In 2026, the reporting period lasts 60 days.']);
  clear(['The reporting period lasts 30 days.', 'The reporting period lasts 30 days.'], ['In 2025 the reporting period lasts 30 days.', 'In 2026 the reporting period lasts 60 days.'], ['The seed fund reporting period lasts 30 days.', 'The seed fund notice period lasts 60 days.']);
});
test('an id, a count or another amount that both share hides nothing', () => {
  differ(
    ['The seed fund keeps logs for 30 days for 12 users.', 'The seed fund keeps logs for 60 days for 12 users.'], ['Under Article 7 the seed fund keeps logs for 30 days.', 'Under Article 7 the seed fund keeps logs for 60 days.'],
    ['The seed fund keeps logs for 30 days and reports for 90 days.', 'The seed fund keeps logs for 60 days and reports for 90 days.'], ['The seed fund fee is 2% on commitments of €50 million.', 'The seed fund fee is 3% on commitments of €50 million.'],
    ['Fund 2 charges all investors a yearly fee of 2%.', 'Fund 2 charges all investors a yearly fee of 3%.'], ['The seed fund limit is 30 users on 12 March 2026.', 'The seed fund limit is 60 users on 12 March 2026.'],
  );
});
test('two amounts that change places are two differences', () => {
  differ(['The seed fund keeps logs for 30 days and reports for 90 days.', 'The seed fund keeps logs for 90 days and reports for 30 days.']);
  clear(['The seed fund keeps logs for 30 days and reports for 90 days.', 'The seed fund keeps reports for 90 days and logs for 30 days.']);
});
test('the same value written differently is the same value, exactly', () => {
  clear(
    ['The seed fund revenue was €1,500,000.', 'The seed fund revenue was €1.5 million.'], ['The seed fund revenue was 1.5 million euros.', 'The seed fund revenue was €1.50m.'], ['The seed fund limit is 2 hours.', 'The seed fund limit is 120 minutes.'], ['The seed fund limit is 2,000 users.', 'The seed fund limit is 2000 users.'],
    ['The seed fund limit is five users.', 'The seed fund limit is 5 users.'], ['The seed fund limit is 1 week.', 'The seed fund limit is 7 days.'], ['The seed fund revenue was €0.3 million.', 'The seed fund revenue was €300,000.'], ['The seed fund limit is 1 month.', 'The seed fund limit is 30 days.'], ['The seed fund limit is 1 GB.', 'The seed fund limit is 1024 MB.'],
  );
  differ(['The seed fund revenue was €9,007,199,254,740,993.', 'The seed fund revenue was €9,007,199,254,740,992.'], ['The seed fund fee is 0.1%.', 'The seed fund fee is 0.100001%.'], ['The seed fund limit is 12 months.', 'The seed fund limit is 30 days.'], ['The seed fund limit is 2 hours.', 'The seed fund limit is 90 minutes.']);
});
test('digits finer than the comparison are left alone rather than misread', () => { clear(['The seed fund fee is 0.1%.', 'The seed fund fee is 0.1000001%.']); });
test('if two pairings are equally likely, the one without a dispute is taken', () => { assert.equal(compareStatements(readStatement('Limits: 30 days, 90 days.'), readStatement('Limits: 90 days, 30 days.')), 'agree'); });
test('one word of the question in common is chance', () => {
  assert.equal(verdict('Legal costs paid by the company are at most €25,000.', 'Legal costs paid by the company are at most €35,000.', 'What does the company make?'), null);
  assert.equal(verdict('Legal costs paid by the company are at most €25,000.', 'Legal costs paid by the company are at most €35,000.', 'Which legal costs does the company pay?')?.kind, 'number');
});
test('two sheets of one form are not compared as a whole', () => {
  const sheet = (name: string, raised: string, stake: number) => `${name} makes tools for harbours. This sheet says what was signed.\n\n| Item | Value |\n| --- | --- |\n| Amount raised | ${raised} |\n| Stake after the round | ${stake}% |\n`;
  assert.equal(verdict(sheet('Osprane', '€2.6m', 31), sheet('Tarvo', '€1.9m', 36), 'What amount was raised, what stake was left and what was signed?'), null);
});
test('percent, percentage points and currencies are not converted', () => {
  clear(['The seed fund fee rose by 2%.', 'The seed fund fee rose by 3 percentage points.'], ['The seed fund fee rose by 2%.', 'The seed fund fee rose by 3 % points.'], ['The seed fund fee is $500 a year.', 'The seed fund fee is €600 a year.'], ['The seed fund limit is 30 requests per day.', 'The seed fund limit is 60 requests per week.']);
  differ(['The seed fund fee rose by 2 percentage points.', 'The seed fund fee rose by 3 percentage points.'], ['The seed fund limit is 30 requests per day.', 'The seed fund limit is 60 requests per day.']);
});
test('the sign counts', () => {
  differ(['The seed fund revenue change was -5%.', 'The seed fund revenue change was 5%.'], ['The seed fund revenue change was −€5 million.', 'The seed fund revenue change was €5 million.'], ['The seed fund revenue change was minus 5%.', 'The seed fund revenue change was 5%.']);
  clear(['The seed fund revenue change was -5%.', 'The seed fund revenue change was minus 5 percent.']);
  // A hyphen in a range or a name is no sign.
  assert.deepEqual(readStatement('It takes 3-5 days.').quantities.map((q) => [q.low, q.high].map((v) => v / 86_400_000_000_000n)), [[3n, 5n]]);
});
test('another time, stage, fund or company is another fact', () => {
  clear(
    ['The seed fund burn was €180,000 in Q3 2025.', 'The seed fund burn was €210,000 in Q4 2025.'], ['The seed fund burn was €180,000 in May 2025.', 'The seed fund burn was €210,000 in June 2025.'], ['The planned seed fund burn is €180,000.', 'The seed fund burn is €210,000.'], ['The seed fund burn was €180,000.', 'The seed fund burn is forecast at €210,000.'],
    ['Investors committed €50 million to the seed fund.', 'Investors paid in €20 million to the seed fund.'], ['Fund 1 charges all investors a yearly fee of 2%.', 'Fund 2 charges all investors a yearly fee of 3%.'], ['Fund I charges all investors a yearly fee of 2%.', 'Fund II charges all investors a yearly fee of 3%.'], ['Tarvo keeps old fund logs for 30 days.', 'Lindqual keeps old fund logs for 60 days.'],
    ['The seed fund burn was €900,000 in 2025.', 'The seed fund burn was €210,000 in Q3 2025.'], ['The seed fund keeps logs for 30 days in staging.', 'The seed fund keeps logs for 60 days in production.'],
  );
  differ(['The seed fund burn was €180,000 in Q3 2025.', 'The seed fund burn was €210,000 in Q3 2025.'], ['The planned seed fund burn is €180,000.', 'The planned seed fund burn is €210,000.']);
});
test('several periods in one statement are each compared with their own', () => {
  differ(['The seed fund burn was €180,000 in 2024 and €210,000 in 2025.', 'The seed fund burn was €180,000 in 2024 and €250,000 in 2025.']);
  clear(['The seed fund burn was €180,000 in 2024 and €210,000 in 2025.', 'The seed fund burn was €210,000 in 2025 and €180,000 in 2024.'], ['The seed fund burn was €180,000 in 2024 and €210,000 in 2025.', 'The seed fund burn was €210,000 in 2025.']);
});
test('ranges conflict only where they cannot meet', () => {
  clear(['The seed fund limit is 3 to 5 days.', 'The seed fund limit is 5 days.'], ['The seed fund limit is 3-5 days.', 'The seed fund limit is 4 to 9 days.']);
  differ(['The seed fund limit is 3 to 5 days.', 'The seed fund limit is 6 days.']);
});
test('a statement whose value is a date or a version', () => {
  differ(['The seed fund reporting period ends in 2025.', 'The seed fund reporting period ends in 2026.'], ['The seed fund reporting tool runs version 3.', 'The seed fund reporting tool runs version 4.']);
  clear(['The seed fund reporting period ends in 2026.', 'The seed fund reporting period ends in March 2026.'], ['Fund 1 is closed to all new users.', 'Fund 2 is closed to all new users.']);
});
test('periods hold each other', () => {
  for (const [a, b, same] of [['2026', '2026-03', true], ['2026/Q1', '2026-03', true], ['2026/Q2', '2026-03', false], ['*-03', '2026-03', true], ['2025', '2026', false], ['2026-03-01', '2026-03-02', false], ['2026/Q1', '2026/Q1', true]] as const) { assert.equal(samePeriod(a, b), same, `${a} ${b}`); assert.equal(samePeriod(b, a), same, `${b} ${a}`); }
});
test('a longer passage is compared statement by statement', () => {
  differ(['The seed fund keeps its records in Oslo. The seed fund reporting period lasts 30 days.', 'Every partner reads the seed fund handbook twice. The seed fund reporting period lasts 60 days.']);
  assert.equal(verdict('The seed fund keeps its records in Oslo. The seed fund reporting period lasts 30 days.', 'Every partner reads the seed fund handbook 2 times. The seed fund reporting period lasts 30 days.'), null);
});
test('what the code or a live observation settles stays settled, and one source is not two', () => {
  const doc = cite('The seed fund log limit is 30 days in 2026.'), code = cite('The seed fund log limit is 60 days in 2026.', { lane: 'code' }), live = cite('The seed fund log limit is 90 days in 2026.', { lane: 'live' });
  assert.equal(conflictBetween(doc, code, Q)?.resolution, 'code_over_research'); assert.equal(conflictBetween(code, live, Q)?.resolution, 'live_over_config');
  assert.equal(conflictBetween(doc, { ...code, chunkId: doc.chunkId }, Q), null);
});
test('any order of the amounts gives the same verdict', () => {
  const facts = ['logs for 30 days', 'reports for 90 days', 'backups for 7 days', 'mail for 365 days'], other = ['logs for 30 days', 'reports for 90 days', 'backups for 14 days', 'mail for 365 days'];
  const orders = (l: string[]): string[][] => (l.length < 2 ? [l] : l.flatMap((x, i) => orders([...l.slice(0, i), ...l.slice(i + 1)]).map((r) => [x, ...r])));
  const say = (l: string[]) => readStatement(`The seed fund keeps ${l.join(', ')}.`), base = say(facts);
  for (const o of orders(facts)) { assert.equal(compareStatements(base, say(o)), 'agree', o.join()); assert.equal(compareStatements(say(o), base), 'agree'); }
  for (const o of orders(other)) { assert.equal(compareStatements(base, say(o)), 'differ', o.join()); assert.equal(compareStatements(say(o), base), 'differ'); }
});
test('the work for one pair is bounded', () => {
  const long = cite(`The seed fund keeps ${Array.from({ length: 5000 }, (_, i) => `item${i} for ${i + 2} days`).join(', ')}.`), many = cite(Array.from({ length: 2000 }, (_, i) => `The seed fund logs last ${i + 1} days.`).join(' ')), from = performance.now();
  assert.ok(readStatement(long.quote).quantities.length <= 16);
  conflictBetween(long, many, Q); conflictBetween(many, long, Q);
  for (const t of ['1'.repeat(100_000), '1,'.repeat(50_000), '- '.repeat(50_000), 'may '.repeat(25_000), `${'9'.repeat(400)} days`]) readStatement(t);
  assert.ok(performance.now() - from < 3000, `${performance.now() - from}`);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judge, verifyClaim, type Citation, type Hit } from '../index.ts';
import { contrastSet, measureContrast } from './contrast.ts';
import { neighbours } from './neighbours.ts';

/** Each claim uses the words of its quote and says something else. */
const WRONG: [claim: string, quote: string][] = [
  ['Tarvo bought Lindqual in May','Tarvo will buy Lindqual in May.'], ['The old key is accepted','The old key was accepted.'], ['Tarvo bought Lindqual','Did Tarvo buy Lindqual?'], ['Staff may smoke','In Norway staff may smoke.'], ['Staff may smoke','Staff may smoke in Norway.'],
  ['Revenue doubled','According to the founder, revenue doubled.'], ['Revenue doubled','The founder says revenue doubled.'], ['Tarvo had 40 staff','Tarvo acquired Lindqual in May. It had 40 staff.'], ['Tarvo invests in health','Tarvo invests in energy and Lindqual in health.'],
  ['Brisco led the round','Neither Tarvo nor Brisco led the round.'], ['Tarvo bought Osprane','Tarvo bought Lindqual and Osprane bought Brisco.'], ['Tarvo bought Osprane','Tarvo bought Lindqual and Osprane was bought by Brisco.'], ['The limit is 5 days','The limit is 3 to 5 days.'], ['The limit is 3 days','The limit is 3 to 5 days.'],
  ['Reviewers may approve payments','Reviewers and the board together may approve payments.'], ['Tarvo raised 5 million euros','Tarvo tried to raise 5 million euros.'], ['Tarvo raised 5 million euros','Tarvo almost raised 5 million euros.'], ['Tarvo raised 5 million euros','Tarvo raised less than 5 million euros.'], ['The job deletes files','The job deletes temporary files.'], ['The job deletes files','The job never deletes files.'], ['The job deletes files older than 9 days','The job deletes files older than 9 hours.'],
  ['Founders get a seat','Founders get a seat or a fee.'], ['Tarvo is a rival of Osprane','Tarvo bought Lindqual, a rival of Osprane.'], ['The fund pays the partners','The partners pay the fund.'], ['Ada hired Bob','Ada was hired by Bob.'], ['The service stops the queue','The queue stops the service.'], ['Backups run before the deploy','The deploy runs before backups.'],
  ['The fee is 2%','The fee is 2% for the first year.'], ['The fee is 2%','The fee was 2% until March.'], ['Admins can delete workspaces','Admins can delete workspaces when the owner agrees.'], ['Admins can delete workspaces','Admins can request to delete workspaces.'], ['The API returns 5 rows','The API returns 5 rows per page.'], ['The API returns 5 rows','The API returned 5 rows.'], ['Costs fell by 13%','Costs fell to 13%.'], ['Costs rose by 13%','Costs fell by 13%.'], ['Costs fell from 9 to 5 million','Costs fell from 5 to 9 million.'],
  ['The board approved the plan','The board approved the plan of the seed fund.'], ['The board approved the plan','The board nearly approved the plan.'], ['Tarvo owns Lindqual','Tarvo owns 18% of Lindqual.'], ['Tarvo owns 80% of Lindqual','Tarvo owns 80% of the voting rights in Lindqual.'], ['The queue is full','The queue is full if the worker stops.'], ['Only admins may read logs','Admins may read logs.'], ['All admins may read logs','Admins may read logs.'], ['The cache is enabled','If the cache is enabled, reads are fast.'], ['Reads are fast','If the cache is enabled, reads are fast.'], ['The cache is enabled','When the cache is enabled reads are fast.'], ['Tarvo did not pay','Tarvo did not pay the fee.'], ['The report is ready','The report is ready to be reviewed.']
];
const RIGHT: [claim: string, quote: string][] = [
  ['The queue retries at most 5 times','The queue retries no more than five times.'], ['Lindqual was bought by Tarvo','Tarvo bought Lindqual.'], ['The API returns 5 rows per page','Per page the API returns 5 rows.'], ['Costs fell by 13 percent','Costs fell by 13%.'], ['The fee is €1.5m','The fee is 1.5 million euros.'], ['Admins cannot delete logs','Admins are not allowed to delete logs.'], ['The lease lasts two hours','The lease lasts 2 hours.'], ['The job runs daily','The job runs every day.'], ['Rows are deleted after 90 days','After 90 days rows are deleted.'], ['The token expires after 15 min','The token expires after 15 minutes, and a new one is issued.']
];

test('a claim that shares its words with the quote and not its meaning is refused', () => {
  for (const [claim, quote] of WRONG) assert.notEqual(judge(claim, quote).verdict, 'supported', `${claim} << ${quote}`);
});
test('what limits a statement counts wherever it stands', () => {
  const no = (claim: string, quote: string, question = '') => assert.notEqual(judge(claim, quote, question).verdict, 'supported', `${claim} << ${quote}`);
  no('Staff may smoke', 'In Norway, staff may smoke.');
  no('Tarvo agrees', 'Unless the board objects and Tarvo agrees, nothing is paid.');
  no('Logs are kept for 30 days', 'Logs are kept for 30 days in staging.');
  no('Guests can open the report', 'Only guests can open the report.', 'Can only guests open the report?');
  no('The file is deleted after a day', 'The file is written by the job. It is deleted after a day.');
  no('The job stops', 'The job reads files; the worker waits and stops.');
  no('The job stops', 'The job reads files, while the worker waits and stops.');
  const plans = '| Plan | Seats |\n| --- | --- |\n| Harbour | 14 |\n| Quay | 30 |';
  no('Harbour has 14', plans); no('Harbour has 30 seats', plans);
  assert.equal(judge('Harbour has 14 seats', plans).verdict, 'supported');
});
test('a claim that denies its quote is told apart from one that is only not shown', () => {
  assert.equal(judge('The nightly job deletes files', 'The nightly job never deletes files.').verdict, 'contradicted');
  assert.equal(judge('The nightly job deletes files', 'The nightly job never deletes files. The queue does not stop.').verdict, 'contradicted');
  assert.equal(judge('Analysts may export the list', 'Analysts must not export the list. Partners are not asked.').verdict, 'contradicted');
  assert.equal(judge('The nightly job deletes files', 'The nightly job deletes temporary files.').verdict, 'unsupported');
});
test('the cases that the rehearsal of #141 found: another person in the same sentence', () => {
  const no = (claim: string, quote: string) => assert.equal(judge(claim, quote).verdict, 'unsupported', claim), yes = (claim: string) => assert.equal(judge(claim, `${claim}.`).verdict, 'supported', claim);
  no('Only an investor of the deal may read its status', 'Only a sponsor of the deal may read its status.');
  no('The founder approves the release and the sponsor signs the deal', 'The sponsor approves the release and the founder signs the deal.');
  no('An investor may read the status of the deal after the sponsor confirms', 'A sponsor may read the status of the deal after the investor confirms.');
  yes('Only a sponsor of the deal may read its status'); yes('The sponsor approves the release and the founder signs the deal');
});
test('many repeated words do not make the check slow', () => {
  const from = performance.now();
  judge(`${'job and '.repeat(14)}stops`, `The ${'job and '.repeat(60)}waits.`);
  assert.ok(performance.now() - from < 2000);
});
test('an honest rewording is accepted', () => {
  for (const [claim, quote] of RIGHT) assert.deepEqual([judge(claim, quote).verdict, claim], ['supported', claim]);
});
test('every statement of a claim has to hold, and a long line is read to its end', () => {
  const quote = 'Tarvo bought Lindqual in May. Osprane sold its office.';
  assert.equal(judge('Tarvo bought Lindqual. Osprane sold its office.', quote).verdict, 'supported');
  assert.equal(judge('Tarvo bought Lindqual. Osprane bought its office.', quote).verdict, 'unsupported');
  const long = `${Array.from({ length: 400 }, (_, i) => `The worker${i} reads queue${i}.`).join(' ')} Tarvo bought Lindqual.`, from = performance.now();
  assert.equal(judge('Tarvo bought Lindqual', long).verdict, 'supported');
  assert.equal(judge('Lindqual bought Tarvo', long).verdict, 'unsupported');
  assert.ok(performance.now() - from < 5000);
});
test('what the question names need not be said again, and only that', () => {
  const quote = 'Staff in Norway get 25 days of leave.';
  assert.equal(judge('Staff get 25 days of leave', quote).verdict, 'unsupported');
  assert.equal(judge('Staff get 25 days of leave', quote, 'How much leave do staff in Norway get?').verdict, 'supported');
  assert.equal(judge('Staff get 25 days of leave', quote, 'How much leave do staff in Spain get?').verdict, 'unsupported');
  // A limit is never taken as said, because a question often names it without knowing.
  assert.equal(judge('The queue retries 5 times', 'The queue retries at most 5 times.', 'Does the queue retry at most 5 times?').verdict, 'unsupported');
});
test('two sources do not add up to one claim', () => {
  const hit = (id: string, text: string): Hit => ({ chunkId: id, sourceId: id, lane: id === 'code' ? 'code' : 'research', title: id, heading: [], text, locator: { kind: 'lines', start: 1, end: 1 }, digest: `d-${id}`, rightsKey: 'r', fileDigest: 'f', revision: '1' }) as unknown as Hit;
  const hits = new Map([hit('memo', 'Tarvo keeps logs for 30 days.'), hit('code', 'export const KEEP_DAYS = 14;')].map((h) => [h.chunkId, h])), cite = (h: Hit): Citation => ({ chunkId: h.chunkId, sourceId: h.sourceId, lane: h.lane, revision: h.revision, locator: h.locator, quote: h.text, chunkDigest: h.digest, rightsKey: h.rightsKey, fileDigest: h.fileDigest });
  const both = [...hits.values()].map(cite), say = (text: string) => verifyClaim({ text, citations: both }, (id) => hits.get(id) ?? null).verdict;
  assert.notEqual(say('Tarvo keeps logs for 14 days'), 'supported');
  assert.equal(say('Tarvo keeps logs for 30 days'), 'supported');
});

/** Pinned, so that a change to a rule shows what it wins and what it costs. No wrong claim may pass in either set. */
test('contrast sets: what is accepted among claims that differ in one thing', () => {
  const of = (n: string) => { const r = measureContrast(contrastSet(n)); return [r.verbatim, r.paraphrase, r.falseAccepted, r.answersAccepted, r.neighboursAccepted].map((x) => `${x.passed}/${x.of}`); };
  assert.deepEqual(of('dev'), ['49/52', '41/52', '0/104', '12/12', '5/12']);
  assert.deepEqual(of('b'), ['51/65', '0/65', '0/130', '27/30', '21/30']);
  assert.deepEqual(of('c'), ['29/52', '0/52', '0/104', '18/20', '14/20']);
});
test('the closest sentence of another document is turned away more often than before, and the answer is not', () => {
  const sum = (['a', 'b', 'c', 'd'] as const).map((n) => neighbours(n)).reduce((s, r) => [s[0]! + r.answers.accepted, s[1]! + r.answers.of, s[2]! + r.neighbours.accepted, s[3]! + r.neighbours.of], [0, 0, 0, 0]);
  // Before: 176 of 267 answers and 193 of 270 neighbours.
  assert.deepEqual(sum, [190, 267, 117, 270]);
});

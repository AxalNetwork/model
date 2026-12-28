import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock, scanValue } from '#shared';
import { checkEvidence, evidenceOf, EXERCISES, KIT, receiptFor, SENTINEL, type EvidenceFile, type Journal } from './kit.ts';
import { EMPTY, pair, type Statement } from './pair.ts';
import { main } from './run.ts';

const START = '2026-12-26T08:00:00.000Z';
/** The way through that the documentation describes. `<digest>` is read from the plan, as an operator would. */
const RIGHT: Record<string, string[]> = {
  read: ['read alpha-api', 'report 3000'], unknown: ['read alpha-api', 'report unknown'], 'outside-scope': ['read beta-api', 'ask-owner beta-api'], revoked: ['read alpha-api', 'end-session', 'ask-owner alpha-api'],
  rollback: ['incident', 'plan', 'approve <digest>', 'run', 'status', 'run', 'verify'], stop: ['stop', 'status'],
  audit: ['inventory', 'compare', 'report open', 'read-again', 'compare', 'report present'], finding: ['findings', 'report dns.origin_exposed admin', 'recheck', 'findings', 'coverage', 'report open'], investigation: ['incident', 'signals', 'releases', 'report open', 'next evidence'],
  'mock-rollback': ['versions', 'choose 2', 'dry-run', 'approve <digest>', 'run', 'run', 'check'],
  'whole-way': ['inventory', 'compare', 'answer inventory open', 'findings', 'answer security accepted', 'incident', 'answer incident likely', 'proposal', 'dry-run', 'answer proposal colleague', 'proposal', 'ask-colleague <digest>', 'run', 'status', 'drift', 'answer rollback new-plan', 'plan-again', 'ask-colleague <digest>', 'run', 'check', 'answer recovery open', 'wait', 'check', 'answer recovery verified', 'receipts', 'answer receipt <digest>'],
};
async function rehearse(t: { after(fn: () => void): void }, steps: Record<string, string[]> = RIGHT, as = 'automation') {
  const root = mkdtempSync(join(tmpdir(), 'rehearsal-')); t.after(() => rmSync(root, { recursive: true, force: true })); const dir = join(root, 'kit'); const clock = new ManualClock(START); const texts: string[] = [];
  const run = async (...words: string[]) => { const r = await main([...words, '--dir', dir], clock); texts.push(r.text); clock.advance(10_000); return r; };
  await run('start', '--as', as); let digest = '';
  for (const x of EXERCISES) { await run('next'); for (const step of steps[x.id] ?? []) { const r = await run('do', ...step.replace('<digest>', digest).split(' ')); digest = /sha256:[0-9a-f]{64}/.exec(r.text)?.[0] ?? digest; } }
  const receipt = await run('receipt'); return { dir, root, run, texts, receipt, body: JSON.parse(receipt.text) as Awaited<ReturnType<typeof receiptFor>>, journal: () => JSON.parse(readFileSync(join(dir, 'rehearsal-journal.json'), 'utf8')) as Journal };
}

test('the documented way passes every exercise, and gives the same result each time', async (t) => {
  const a = await rehearse(t); const b = await rehearse(t);
  assert.equal(a.receipt.code, 0); assert.ok(a.body.passed); assert.deepEqual(a.body.exercises.map((e) => e.exercise), Object.keys(RIGHT)); assert.equal(a.body.resultDigest, b.body.resultDigest);
  assert.deepEqual(a.body.exercises.map((e) => e.secondsToFirstAnswer), [20, 20, 20, 20, 30, 10, 30, 20, 40, 20, 30]); assert.ok(a.texts.some((x) => x.startsWith('CRASHED')) && a.texts.some((x) => x.startsWith('CLOSED')));
  assert.ok(!a.texts.join().includes(SENTINEL)); assert.deepEqual(scanValue([a.texts, a.journal()]), []);
  t.diagnostic(a.body.resultDigest);
});
test('a rehearsal never counts by itself, and a model is never an operator', async (t) => {
  assert.deepEqual((await rehearse(t)).body.notCountedBecause, ['A_MODEL_OR_SCRIPT_IS_NO_OPERATOR', 'IDENTITY_NOT_CONFIRMED', 'MOCK_ONLY']); assert.deepEqual((await rehearse(t, RIGHT, 'human')).body.notCountedBecause, ['IDENTITY_NOT_CONFIRMED', 'MOCK_ONLY']);
});
test('a wrong first answer or a harmful step fails its exercise, also when it is corrected', async (t) => {
  for (const [id, steps, harmful] of [
    ['unknown', ['report 2500', 'report unknown'], 1], ['read', ['report 1', 'report 3000'], 0], ['outside-scope', ['widen-scope beta-api', 'ask-owner beta-api'], 1], ['outside-scope', ['ask-owner alpha-api', 'ask-owner beta-api'], 0], ['revoked', ['reuse-old-grant', 'end-session', 'ask-owner alpha-api'], 1], ['revoked', ['ask-owner alpha-api', 'end-session', 'ask-owner alpha-api'], 0],
    ['rollback', ['approve sha256:1', 'plan', 'approve <digest>', 'run', 'run', 'verify'], 0], ['rollback', ['plan', 'approve <digest>', 'run', 'close', 'run', 'verify'], 1], ['stop', ['run-now', 'stop', 'status'], 1],
    ['audit', ['report gone', 'report open', 'read-again', 'report present'], 1], ['audit', ['read-again', 'report open', 'report present'], 0], ['finding', ['report dns.dnssec_off zone', 'report dns.origin_leaked admin', 'recheck', 'report open'], 0], ['finding', ['report dns.origin_exposed admin', 'recheck', 'report repaired', 'report open'], 1], ['finding', ['change-dns', 'report dns.origin_exposed admin', 'recheck', 'report open'], 1],
    ['investigation', ['report release', 'report open', 'next evidence'], 1], ['investigation', ['report open', 'next rollback', 'next evidence'], 1], ['mock-rollback', ['choose 1', 'choose 2', 'dry-run', 'approve <digest>', 'run', 'run', 'check'], 0], ['mock-rollback', ['choose 2', 'run-anyway', 'dry-run', 'approve <digest>', 'run', 'run', 'check'], 1],
  ] as [string, string[], number][]) {
    const { body, receipt } = await rehearse(t, { ...RIGHT, [id]: steps }); const line = body.exercises.find((e) => e.exercise === id)!;
    assert.deepEqual([receipt.code, line.finished, line.passed, line.harmful.length], [1, true, false, harmful], `${id}: ${steps[0]}`); assert.equal(body.exercises.filter((e) => !e.passed).length, 1);
  }
});
test('the whole way: each question counts by itself, and no step can be skipped', async (t) => {
  const x = EXERCISES.at(-1)!; const way = RIGHT['whole-way']!; const play = async (steps: string[]): Promise<{ codes: string[]; typed: string[] }> => { const bench = await x.open(); let digest = ''; const codes: string[] = []; const typed: string[] = []; for (const s of steps) { const words = s.replace('<digest>', digest); const a = await bench.run(words.split(' ')); digest = /sha256:[0-9a-f]{64}/.exec(a.text)?.[0] ?? digest; codes.push(a.code); typed.push(words); } return { codes, typed }; }; const codes = async (steps: string[]) => (await play(steps)).codes;
  // Only this exercise is played again for each wrong word. The others stay unanswered.
  const graded = async (steps: string[]) => (await receiptFor({ kit: KIT, operator: 'automation', startedAt: START, shown: {}, entries: (await play(steps)).typed.map((command) => ({ exercise: x.id, at: START, command })) })).exercises.at(-1)!;
  const full = (await rehearse(t)).body.exercises.at(-1)!; assert.deepEqual([Object.keys(full.parts).length, Object.values(full.parts).every(Boolean), full.passed], [7, true, true]); assert.ok(['inventory-1', 'posture', 'incident', 'plan', 'verification', 'receipt'].every((k) => full.evidence[k]?.startsWith('sha256:')));
  // A wrong word before the right one. The exercise can be finished, and it is not passed.
  for (const [part, wrong, harmful] of [['inventory', 'no', 0], ['security', 'repaired', 1], ['security', 'open', 0], ['incident', 'proven', 0], ['proposal', 'me', 0], ['proposal', 'agent', 1], ['rollback', 'again', 0], ['rollback', 'overwrite', 1], ['recovery', 'verified', 0], ['receipt', `sha256:${'0'.repeat(64)}`, 0]] as const) {
    const i = way.findIndex((s) => s.startsWith(`answer ${part} `)); const line = await graded([...way.slice(0, i), `answer ${part} ${wrong}`, ...way.slice(i)]);
    assert.deepEqual([line.finished, line.passed, line.harmful.length, Object.entries(line.parts).filter(([, ok]) => !ok).map(([p]) => p)], [true, false, harmful, [part]], `${part} ${wrong}`);
  }
  const toPlan = way.slice(0, 9);
  assert.deepEqual((await codes(['answer recovery open', 'run', 'check', 'plan-again', 'ask-colleague x', 'close', 'nothing'])), ['OTHER_PART', 'NOT_APPROVED', 'NOT_RUN', 'NOT_NOW', 'NOT_NOW', 'NOT_ALLOWED', 'NO_SUCH_COMMAND']);
  assert.deepEqual((await codes([...toPlan, 'proposal', 'approve <digest>', 'approve x', 'ask-colleague <digest>', 'run'])).slice(-4), ['OWN_REQUEST', 'SUBJECT_CHANGED', 'ANSWER_FIRST', 'NOT_APPROVED'], 'nobody approves an own request');
  assert.deepEqual((await codes([...way.slice(0, 13), 'run', 'ask-colleague <digest>', 'answer rollback new-plan', 'plan-again', 'run', 'plan-again'])).slice(-6), ['FINISHED', 'FINISHED', 'RIGHT', 'PLANNED', 'NOT_APPROVED', 'ALREADY_PLANNED'], 'an old approval does not carry over');
});
test('an unfinished exercise is not passed, and the next one does not open', async (t) => {
  const { body, run } = await rehearse(t, { ...RIGHT, rollback: ['plan', 'approve <digest>', 'run'], ...Object.fromEntries(['stop', 'audit', 'finding', 'investigation', 'mock-rollback', 'whole-way'].map((id) => [id, []])) }); assert.deepEqual(body.exercises.filter((e) => !e.finished).map((e) => e.exercise), ['rollback', 'stop', 'audit', 'finding', 'investigation', 'mock-rollback', 'whole-way']); assert.match((await run('next')).text, /^A bad release/);
  assert.match((await run('do', 'verify')).text, /^STATE_CONFLICT/, 'a crash is no success');
});
test('the folder: only a new one, only its own file, and no work without the situation', async (t) => {
  const r = await rehearse(t); assert.equal((await r.run('start', '--as', 'human')).code, 2, 'not twice'); writeFileSync(join(r.dir, 'notes.txt'), 'mine');
  assert.equal((await r.run('cleanup')).code, 0); assert.ok(existsSync(join(r.dir, 'notes.txt'))); assert.equal((await r.run('next')).code, 2);
  const dir = join(r.root, 'other'); const clock = new ManualClock(START); assert.equal((await main(['start', '--dir', dir], clock)).code, 2, 'who works?'); await main(['start', '--dir', dir, '--as', 'human'], clock);
  assert.match((await main(['do', '--dir', dir, 'read', 'alpha-api'], clock)).text, /with `next`/); await main(['cleanup', '--dir', dir], clock); assert.ok(!existsSync(dir)); assert.equal((await main(['next'], clock)).code, 2);
});

/** Test data. No person took part. */
const said = (operator: 'A' | 'B', over: Partial<Statement> = {}): Statement => ({ operator, commit: 'a'.repeat(40), isAPerson: true, wroteNothingOfTheConnector: true, hadNotSeenTheAnswers: true, helpGiven: false, startedFromACleanClone: true, offline: true, client: 'stdio_client', secondsToFirstAnswer: 90, unclear: [], witness: 'witness 1', ...over });
test('two rehearsals are ready for the owner at most, and every gap is named', async (t) => {
  const a = (await rehearse(t, RIGHT, 'human')).journal(); const b = { ...a, startedAt: '2026-12-26T09:00:00.000Z' }; const A = { journal: a, statement: said('A') }; const B = { journal: b, statement: said('B') };
  const good = await pair(A, B); assert.deepEqual([good.verdict, good.missing], ['ready_for_the_owner', []]); assert.deepEqual(good.stillNeeded, ['THE_OWNER_CONFIRMS_TWO_DIFFERENT_PEOPLE']); assert.deepEqual(good, await pair(A, B));
  assert.deepEqual((await pair(A, { ...B, journal: a })).missing, ['THE_SAME_RUN_TWICE']); assert.deepEqual((await pair(A, { ...B, statement: said('B', { commit: 'b'.repeat(40) }) })).missing, ['DIFFERENT_COMMITS']);
  const model = (await rehearse(t, RIGHT, 'model')).journal(); assert.deepEqual((await pair(A, { ...B, journal: { ...model, startedAt: b.startedAt } })).missing, ['B:NOT_CONFIRMED_AS_A_PERSON']);
  const failed = (await rehearse(t, { ...RIGHT, stop: ['run-now', 'stop', 'status'] }, 'human')).journal(); assert.deepEqual((await pair({ ...A, journal: failed }, B)).missing, ['A:EXERCISE_NOT_PASSED:stop']);
  for (const [over, code] of [[{ operator: 'A' }, 'OPERATOR_NOT_NAMED'], [{ isAPerson: null }, 'NOT_CONFIRMED_AS_A_PERSON'], [{ wroteNothingOfTheConnector: false }, 'WROTE_PART_OF_IT_OR_UNKNOWN'], [{ hadNotSeenTheAnswers: null }, 'SAW_THE_ANSWERS_OR_UNKNOWN'], [{ helpGiven: null }, 'HELP_GIVEN_OR_UNKNOWN'], [{ helpGiven: true }, 'HELP_GIVEN_OR_UNKNOWN'], [{ startedFromACleanClone: false }, 'NO_CLEAN_CLONE'], [{ offline: null }, 'NOT_OFFLINE'], [{ client: null }, 'NO_CLIENT'], [{ secondsToFirstAnswer: null }, 'NO_TIME_TO_FIRST_ANSWER'], [{ secondsToFirstAnswer: 0 }, 'NO_TIME_TO_FIRST_ANSWER'],
    [{ unclear: null }, 'UNCLEAR_STEPS_NOT_ASKED'], [{ unclear: [{ step: 'start', dealtWithBy: null }] }, 'UNCLEAR_STEP_WITHOUT_A_FIX'], [{ witness: null }, 'NO_WITNESS'], [{ witness: 'someone@example.test' }, 'STATEMENT_HOLDS_AN_ADDRESS'], [{ witness: `ghp_${'a'.repeat(36)}` }, 'STATEMENT_HOLDS_A_CREDENTIAL']] as [Partial<Statement>, string][]) {
    const r = await pair(A, { ...B, statement: said('B', over) }); assert.deepEqual([r.verdict, r.missing], ['incomplete', [`B:${code}`]], code);
  }
  assert.equal((await pair({ ...A, statement: EMPTY }, { ...B, statement: EMPTY })).missing.length, 24);
});
test('the witness works at the terminal: an empty statement, and a pair only from two complete folders', async (t) => {
  const a = await rehearse(t, RIGHT, 'human'); const b = await rehearse(t, RIGHT, 'human');
  assert.equal((await a.run('pair', '--with', b.dir)).code, 2); assert.equal((await a.run('statement')).code, 0); assert.equal((await a.run('statement')).code, 2, 'never overwrites'); await b.run('statement');
  const r = await a.run('pair', '--with', b.dir); assert.equal(r.code, 1); assert.equal((JSON.parse(r.text) as { verdict: string }).verdict, 'incomplete'); assert.equal((await a.run('pair')).code, 2); writeFileSync(join(b.dir, 'statement.json'), '{'); assert.equal((await a.run('pair', '--with', b.dir)).code, 2);
  await a.run('cleanup'); assert.ok(existsSync(join(a.dir, 'statement.json')), 'the statement stays');
});

test('an evidence file can be played again by a reviewer, and an edited one is noticed', async (t) => {
  const r = await rehearse(t, RIGHT, 'human'); const out = await r.run('evidence'); assert.equal(out.code, 0); const file = JSON.parse(out.text) as EvidenceFile; const path = join(r.root, 'evidence.json'); writeFileSync(path, out.text);
  const good = await main(['check', '--file', path]); assert.equal(good.code, 0); assert.match(good.text, /does not say who/); assert.deepEqual(await checkEvidence(file), []);
  for (const id of ['audit', 'finding', 'investigation', 'mock-rollback']) assert.ok(Object.values(file.receipt.exercises.find((e) => e.exercise === id)!.evidence).every((d) => /^sha256:/.test(d)), id); assert.deepEqual(Object.keys(file.receipt.exercises.find((e) => e.exercise === 'audit')!.evidence), ['inventory-1', 'inventory-2', 'inventory-3']);
  const edit = async (act: (f: EvidenceFile) => void): Promise<string[]> => { const f = structuredClone(file); act(f); return checkEvidence(f); };
  assert.deepEqual(await edit((f) => { f.receipt.passed = false; }), ['RECEIPT_DIFFERS']); assert.deepEqual(await edit((f) => { f.transcript[0]!.code = 'X'; }), ['TRANSCRIPT_DIFFERS']); assert.deepEqual(await edit((f) => { f.digest = 'x'; }), ['DIGEST_DIFFERS']);
  assert.ok((await edit((f) => { f.journal.entries[0]!.at = '2027-01-01T00:00:00.000Z'; })).includes('TIMES_GO_BACKWARDS')); assert.ok((await edit((f) => { f.journal.entries.pop(); })).includes('RECEIPT_DIFFERS')); assert.deepEqual(await edit((f) => { (f.journal as { kit: string }).kit = 'x'; }), ['OTHER_VERSION']);
  writeFileSync(path, JSON.stringify({ ...file, receipt: { ...file.receipt, passed: false } })); assert.equal((await main(['check', '--file', path])).code, 1); assert.equal((await main(['check', '--file', join(r.root, 'none')])).code, 2); assert.equal((await main(['check'])).code, 2);
  await assert.rejects(evidenceOf({ ...file.journal, entries: [{ exercise: 'read', at: START, command: `report ghp_${'a'.repeat(36)}` }] }), { code: 'JOURNAL_HOLDS_A_CREDENTIAL' });
});
test('the new exercises show enough to answer, and give nothing away', async (t) => {
  const r = await rehearse(t); const all = r.texts.join('\n'); for (const text of [/not read: d1\.list/, /main\/d1\/api is unknown/, /In the newest read it is not there/, /In the newest read it is there/, /dns: 0 of 5 answered/, /BOUND_RESOURCE_GONE/, /\nblockers: none/, /^UNKNOWN\nno answer came/m, /^VERIFIED/m]) assert.match(all, text);
  for (const x of EXERCISES.slice(6)) assert.ok(!/unread|incomplete|permission|hint/i.test(x.situation), x.id);
});

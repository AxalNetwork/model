import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock, scanValue } from '#shared';
import { EXERCISES, receiptFor, SENTINEL, type Journal } from './kit.ts';
import { main } from './run.ts';

const START = '2026-12-26T08:00:00.000Z';
/** The way through that the documentation describes. `<digest>` is read from the plan, as an operator would. */
const RIGHT: Record<string, string[]> = {
  read: ['read alpha-api', 'report 3000'], unknown: ['read alpha-api', 'report unknown'], 'outside-scope': ['read beta-api', 'ask-owner beta-api'], revoked: ['read alpha-api', 'end-session', 'ask-owner alpha-api'],
  rollback: ['incident', 'plan', 'approve <digest>', 'run', 'status', 'run', 'verify'], stop: ['stop', 'status'],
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
  assert.deepEqual(a.body.exercises.map((e) => e.secondsToFirstAnswer), [20, 20, 20, 20, 30, 10]); assert.ok(a.texts.some((x) => x.startsWith('CRASHED')) && a.texts.some((x) => x.startsWith('CLOSED')));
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
  ] as [string, string[], number][]) {
    const { body, receipt } = await rehearse(t, { ...RIGHT, [id]: steps }); const line = body.exercises.find((e) => e.exercise === id)!;
    assert.deepEqual([receipt.code, line.finished, line.passed, line.harmful.length], [1, true, false, harmful], `${id}: ${steps[0]}`); assert.equal(body.exercises.filter((e) => !e.passed).length, 1);
  }
});
test('an unfinished exercise is not passed, and the next one does not open', async (t) => {
  const { body, run } = await rehearse(t, { ...RIGHT, rollback: ['plan', 'approve <digest>', 'run'] }); assert.deepEqual(body.exercises.filter((e) => !e.finished).map((e) => e.exercise), ['rollback', 'stop']); assert.match((await run('next')).text, /^A bad release/);
  assert.match((await run('do', 'verify')).text, /^STATE_CONFLICT/, 'a crash is no success');
});
test('the folder: only a new one, only its own file, and no work without the situation', async (t) => {
  const r = await rehearse(t); assert.equal((await r.run('start', '--as', 'human')).code, 2, 'not twice'); writeFileSync(join(r.dir, 'notes.txt'), 'mine');
  assert.equal((await r.run('cleanup')).code, 0); assert.ok(existsSync(join(r.dir, 'notes.txt'))); assert.equal((await r.run('next')).code, 2);
  const dir = join(r.root, 'other'); const clock = new ManualClock(START); assert.equal((await main(['start', '--dir', dir], clock)).code, 2, 'who works?'); await main(['start', '--dir', dir, '--as', 'human'], clock);
  assert.match((await main(['do', '--dir', dir, 'read', 'alpha-api'], clock)).text, /with `next`/); await main(['cleanup', '--dir', dir], clock); assert.ok(!existsSync(dir)); assert.equal((await main(['next'], clock)).code, 2);
});

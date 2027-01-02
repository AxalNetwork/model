import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf, nowUtc, type Task } from '#shared';
import { actor, POLICY } from '#test-support/records';
import type { BudgetLedger } from '../index.ts';
import { approve, newLedger, opened, requestOf, taskOf } from './support.ts';

const WORKER = fileURLToPath(new URL('./worker.ts', import.meta.url));

/** Starts every worker, waits until all are ready, then lets them go together. */
async function race(path: string, jobs: readonly (readonly [mode: string, name: string])[]): Promise<string[][]> {
  const children = jobs.map(([mode, name]) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', WORKER, path, mode, name], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; if (out.startsWith('ready\n')) resolve(); });
      child.on('error', reject);
      child.on('close', () => reject(new Error('the worker ended before it was ready')));
    });
    const done = new Promise<string[]>((resolve) => child.on('close', () => { const [, result] = out.split('\n'); resolve(result ? JSON.parse(result) as string[] : []); }));
    return { child, ready, done };
  });
  await Promise.all(children.map((c) => c.ready));
  for (const c of children) c.child.stdin.write('go\n');
  return Promise.all(children.map((c) => c.done));
}
function shared(t: TestContext): { path: string; ledger: BudgetLedger; clock: ReturnType<typeof newLedger>['clock']; task: Task } {
  const dir = mkdtempSync(join(tmpdir(), 'axal-ledger-'));
  const path = join(dir, 'ledger.sqlite');
  const { ledger, db, clock } = newLedger({ path });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, ledger, clock, task: opened(ledger, 'shared', { maxCostMicros: 5550 }) };
}

test('six processes race for one balance and only the affordable reservations win', async (t) => {
  const { path, ledger, task } = shared(t);
  const results = (await race(path, Array.from({ length: 6 }, (_, i) => ['race', `worker-${i}`] as const))).flat();
  // The budget is exactly five reservations of 1110.
  assert.equal(results.filter((r) => r === 'ok').length, 5);
  assert.equal(results.filter((r) => r === 'BUDGET_EXCEEDED').length, 19);
  assert.equal(ledger.account(task.id).available.costMicros, 0);
  ledger.verify();
});

test('separate roots and processes share one programme envelope even without a worker-side flag', async (t) => {
  const { path, ledger, clock } = shared(t);
  for (const name of ['root-a', 'root-b']) opened(ledger, name);
  ledger.configureProgramme({ revision: 1, currency: 'USD', startsAt: nowUtc(clock), endsAt: '2027-01-01T00:00:00.000Z', maxMicros: 100, policyVersion: POLICY });
  assert.deepEqual((await race(path, [['programme', 'root-a'], ['programme', 'root-b']])).flat().sort(), ['PROGRAMME_EXCEEDED', 'ok']);
  assert.deepEqual([ledger.programme()?.pendingMicros, ledger.programme()?.unusedMicros], [60, 40]);
  ledger.verify();
});

test('a parent and its children race in separate processes and the family never exceeds the parent', async (t) => {
  const { path, ledger, task } = shared(t);
  for (const name of ['child-a', 'child-b']) { const child = taskOf(name, { parent: task.id, maxCostMicros: 2220, maxOutputTokens: 4000, maxInputTokens: 10_000, maxWallMs: 100_000 }); ledger.open({ task: child, decision: approve(child), maxCalls: 8 }); }
  const [a1, a2, b1, b2, p1, p2] = await race(path, ['child-a', 'child-a', 'child-b', 'child-b', 'parent-1', 'parent-2'].map((n) => ['race', n] as const));
  const won = (...results: (string[] | undefined)[]): number => results.flat().filter((r) => r === 'ok').length;
  // Both processes of one child use the same keys, so an attempt that both ask for runs once.
  assert.deepEqual([won(a1, a2), won(b1, b2), won(p1, p2)], [2, 2, 1]);
  assert.equal(ledger.account(task.id).available.costMicros, 0);
  assert.equal(ledger.attempts(ledger.family([task.id]).taskIds).filter((r) => r.state === 'reserved').reduce((n, r) => n + r.reservedMicros, 0), 5 * 1110);
  ledger.verify();
});

test('five processes race for the same attempt and one of them runs it', async (t) => {
  const { path, ledger, task } = shared(t);
  const results = (await race(path, Array.from({ length: 5 }, () => ['same', 'x'] as const))).flat().sort();
  assert.deepEqual(results, ['ALREADY_STARTED', 'ALREADY_STARTED', 'ALREADY_STARTED', 'ALREADY_STARTED', 'ok']);
  assert.equal(ledger.attempts([task.id]).length, 1);
});

test('five processes settle the same attempt and it is billed once', async (t) => {
  const { path, ledger, task } = shared(t);
  const { id } = ledger.start(ledger.reserve(requestOf(task)).reservation.id);
  const results = (await race(path, Array.from({ length: 5 }, () => ['settle', id] as const))).flat().sort();
  assert.deepEqual(results, ['duplicate', 'duplicate', 'duplicate', 'duplicate', 'settled']);
  assert.equal(ledger.account(task.id).used.costMicros, 595);
});

test('a process killed after start leaves an unknown charge that blocks a retry until it is reconciled', async (t) => {
  const { path, ledger, clock, task } = shared(t);
  assert.deepEqual(await race(path, [['crash', 'x']]), [[]]);
  const { reservation, status } = ledger.reserve(requestOf(task));
  assert.deepEqual([status, reservation.state, reservation.startedAt !== null], ['existing', 'reserved', true]);
  assert.throws(() => ledger.start(reservation.id), { code: 'ALREADY_STARTED' });
  assert.throws(() => ledger.reserve(requestOf(task, { attempt: 2 })), { code: 'ATTEMPT_BLOCKED' });
  clock.advance(70_000);
  assert.deepEqual(ledger.recover().unresolved, [reservation.id]);
  assert.throws(() => ledger.reserve(requestOf(task, { attempt: 2 })), { code: 'ATTEMPT_BLOCKED' });
  ledger.reconcile(reservation.id, actor('human', 'operator-1'), { result: 'not_charged' }, digestOf('runtime log'));
  assert.equal(ledger.reserve(requestOf(task, { attempt: 2 })).status, 'created');
});

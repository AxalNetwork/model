/** Real processes that die between two steps of one paid tool call. What they leave behind must add up. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock, openDatabase } from '#shared';
import { TASK_ID } from '../../security/testing.ts';
import { reconcileHolds, type HoldReport } from '../../src/operations/index.ts';
import { paidWorld, type CrashPoint } from './paid-world.ts';

const START = '2026-12-24T12:00:00.000Z';
const [READ, WRITE] = ['repo.read_file', 'test.request_run'];
const EMPTY: HoldReport = { released: [], waiting: [], unexplained: [] };
type Left = { calls: number; waiting: number; recovered: { released: number; unknown: number }; used: number; reserved: number; again: string };

/** Runs the child until it dies, then opens its database as the next process would. */
function crash(t: TestContext, point: CrashPoint, tool: string) {
  const dir = mkdtempSync(join(tmpdir(), 'axal-crash-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'state.sqlite');
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./crash-child.ts', import.meta.url)), path, point, tool], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const w = paidWorld((clock) => openDatabase(path, { clock }), new ManualClock(START));
  t.after(() => { w.t.world.db.close(); });
  return w;
}
const sweep = (w: ReturnType<typeof paidWorld>): HoldReport => reconcileHolds({ db: w.t.world.db, clock: w.t.world.clock, ledger: w.ledger, engine: w.t.world.engine, broker: w.t.broker });

/** A read reserves two attempts of 5 micros, a write only one. */
const cases: [CrashPoint, string, Left][] = [
  ['authorized', READ, { calls: 0, waiting: 0, recovered: { released: 0, unknown: 0 }, used: 0, reserved: 0, again: 'OK' }],
  ['authorized', WRITE, { calls: 0, waiting: 0, recovered: { released: 0, unknown: 0 }, used: 0, reserved: 0, again: 'OK' }],
  ['listing', READ, { calls: 1, waiting: 1, recovered: { released: 1, unknown: 0 }, used: 0, reserved: 0, again: 'OK' }],
  ['listing', WRITE, { calls: 1, waiting: 1, recovered: { released: 1, unknown: 0 }, used: 0, reserved: 0, again: 'OK' }],
  // The server may have charged for these, so the money stays held and only a person can release it.
  ['sent', READ, { calls: 1, waiting: 1, recovered: { released: 1, unknown: 0 }, used: 0, reserved: 1, again: 'OK' }],
  ['sent', WRITE, { calls: 1, waiting: 1, recovered: { released: 0, unknown: 1 }, used: 0, reserved: 1, again: 'RECONCILIATION_REQUIRED' }],
  ['settling', WRITE, { calls: 1, waiting: 1, recovered: { released: 0, unknown: 1 }, used: 0, reserved: 1, again: 'RECONCILIATION_REQUIRED' }],
  ['answered', READ, { calls: 1, waiting: 0, recovered: { released: 0, unknown: 0 }, used: 5, reserved: 0, again: 'REPLAYED' }],
  ['answered', WRITE, { calls: 1, waiting: 0, recovered: { released: 0, unknown: 0 }, used: 5, reserved: 0, again: 'REPLAYED' }],
];
for (const [point, tool, expected] of cases) test(`a process killed at "${point}" during ${tool} leaves nothing unexplained`, async (context) => {
  const w = crash(context, point, tool);
  const { t, ledger } = w;
  const account = () => ledger.account(TASK_ID);
  const holds = ledger.attempts();
  const before = sweep(w);
  assert.deepEqual([before.released, before.unexplained], [[], []], 'an interrupted call belongs to the broker');
  const recovered = t.broker.recover();
  const after = account();
  const seen: Left = { calls: holds.length, waiting: before.waiting.length, recovered, used: after.used.costMicros, reserved: after.reserved.costMicros > 0 ? 1 : 0, again: '' };
  assert.deepEqual(t.broker.recover(), { released: 0, unknown: 0 }, 'recovery can be repeated');
  assert.deepEqual(sweep(w), EMPTY);
  assert.deepEqual(account(), after, 'and changes no money the second time');
  t.world.clock.advance(1);
  const again = await t.broker.call(t.call(tool, { key: 'crash:0001' }));
  seen.again = !again.ok ? again.code : again.replayed ? 'REPLAYED' : 'OK';
  assert.deepEqual(seen, expected);
  const paid = again.ok && !again.replayed ? 5 : 0;
  assert.deepEqual([account().used.costMicros, account().reserved.costMicros], [after.used.costMicros + paid, after.reserved.costMicros]);
  assert.equal(ledger.verify().events > 0, true);
});

test('money held for a sandbox run or a model call that never began goes back after the grace period', () => {
  const w = paidWorld((clock) => openDatabase(':memory:', { clock }), new ManualClock(START));
  const { world } = w.t;
  const cost = { currency: 'USD', micros: 7 };
  const run = world.issue('agent:writer-1', { capabilities: ['sandbox.exec'], resources: [{ type: 'command', id: 'node.test' }], dataClasses: ['task_state'] }).grant;
  const model = world.issue('agent:reader-1', { capabilities: ['inference.local'], resources: [{ type: 'model', id: 'local-a' }], dataClasses: ['public_source'] }).grant;
  const keys = [
    world.engine.authorize(world.signed(run, 'sandbox.exec', { type: 'command', id: 'node.test', dataClass: 'task_state' }, { fence: 1, cost })),
    world.engine.authorize(world.signed(model, 'inference.local', { type: 'model', id: 'local-a', dataClass: 'public_source' }, { cost })),
  ].map((v) => { assert.ok(v.allowed, v.allowed ? '' : v.code); return v.budgetKey; });
  // Nothing in the policy engine explains this one, so nobody may decide that it was unused.
  w.ledger.hold({ key: 'manual:0001', taskId: TASK_ID, currency: 'USD', micros: 3 });
  assert.deepEqual(sweep(w), { released: [], waiting: keys, unexplained: ['manual:0001'] });
  world.clock.advance(600_000);
  assert.deepEqual(sweep(w), { released: keys, waiting: [], unexplained: ['manual:0001'] });
  assert.equal(w.ledger.account(TASK_ID).reserved.costMicros, 3);
  // The owner was only slow. It settles again with the same answer, and no money moves.
  for (const key of keys) w.budget.settle(String(key), 0);
  assert.deepEqual(sweep(w), { released: [], waiting: [], unexplained: ['manual:0001'] });
});

test('two processes that recover the same crash settle it once', (context) => {
  const w = crash(context, 'listing', READ);
  const other = paidWorld((clock) => openDatabase(w.t.world.db.path, { clock }), new ManualClock(START));
  context.after(() => { other.t.world.db.close(); });
  assert.deepEqual([w.t.broker.recover(), other.t.broker.recover()], [{ released: 1, unknown: 0 }, { released: 0, unknown: 0 }]);
  assert.deepEqual([sweep(w), sweep(other)], [EMPTY, EMPTY]);
  assert.equal(other.ledger.account(TASK_ID).reserved.costMicros, 0);
  assert.deepEqual(w.ledger.verify(), other.ledger.verify());
});

/** Real worker processes that die while they run a plan. The next process must not repeat or lose a change. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPlan } from '../../src/planner/index.ts';
import { ASSIGN, decide, harness, request, SyntheticExecutor } from '../../src/planner/testing.ts';

const PATH = 'cloudflare-worker/src/routes/example.ts';

/** Runs the worker until it dies, then opens its database as the next process would, after every lease ended. */
function crash(t: TestContext, at: string) {
  const dir = mkdtempSync(join(tmpdir(), 'axal-crash-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const [path, log] = [join(dir, 'state.sqlite'), join(dir, 'work.log')];
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./planner-crash-child.ts', import.meta.url)), path, log, at], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const begun = readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split(':'));
  const h = harness({}, path);
  t.after(() => { h.db.close(); });
  const proposed = h.engine.propose(request());
  assert.ok(proposed.ok);
  const plan = proposed.value;
  h.clock.advance(120_000);
  const step = (key: string) => plan.steps.find((s) => s.key === key)!.task.id;
  const last = begun.at(-1)!;
  return { h, plan, step, begun: begun.map(([key, attempt]) => `${key}:${attempt}`), lost: { taskId: step(last[0]!), fence: Number(last[2]) }, executor: new SyntheticExecutor(h, plan) };
}
const go = (w: ReturnType<typeof crash>) => runPlan(w.h.engine, w.plan.id, w.executor, { ttlMs: 60_000, runId: 'run-1' });
const writes = (w: ReturnType<typeof crash>): string[] => [...w.begun, ...w.executor.log].filter((x) => x.startsWith('change-worker'));

test('a killed reader is tried again, and the plan completes', async (t) => {
  const w = crash(t, 'map working');
  assert.deepEqual(w.h.engine.recover().map((s) => [s.key, s.state]), [['map', 'authorized']]);
  assert.deepEqual(w.h.engine.recover(), [], 'recovery can be repeated');
  assert.equal((await go(w)).code, 'complete');
  assert.deepEqual(writes(w), ['change-worker:1']);
});

for (const moment of ['working', 'finished']) test(`a writer killed while ${moment} is not repeated until a person has looked`, async (t) => {
  const w = crash(t, `change-worker ${moment}`);
  const { engine, clock } = w.h;
  const dead = { ...w.lost, actorId: ASSIGN.writer };
  assert.equal(engine.writeRefusal({ ...dead, path: PATH }), 'LEASE_EXPIRED');
  assert.deepEqual(engine.recover().map((s) => [s.key, s.state]), [['change-worker', 'unknown']]);
  assert.equal(engine.writeRefusal({ ...dead, path: PATH }), 'STALE_FENCE');
  assert.equal((await go(w)).reason, 'blocked');
  assert.deepEqual(w.executor.log, [], 'the next process starts nothing by itself');

  const settled = engine.reconcile({ requestId: 'reconcile', taskId: w.lost.taskId, result: 'discarded', decision: decide(w.h, w.plan, ['step.reconcile']) });
  assert.equal(settled.ok && settled.value.state, 'proposed');
  clock.advance(1);
  assert.ok(engine.authorize({ requestId: 'again', planId: w.plan.id, decision: decide(w.h, w.plan, ['plan.run']) }).ok);
  assert.equal((await go(w)).code, 'complete');
  assert.deepEqual(writes(w), ['change-worker:1', 'change-worker:2']);
});

test('a result that was recorded before the kill is kept, and the change is not made again', async (t) => {
  const w = crash(t, 'change-worker submitted');
  assert.deepEqual(w.h.engine.recover(), []);
  assert.equal((await go(w)).code, 'complete');
  assert.deepEqual(writes(w), ['change-worker:1']);
});

test('a plan that was cancelled or halted after the kill stays stopped', async (t) => {
  for (const stop of ['cancel', 'halt'] as const) {
    const w = crash(t, 'change-worker working');
    const { engine } = w.h;
    if (stop === 'halt') engine.halt({ actorId: 'human:operator-1', reason: 'Synthetic stop.' });
    else assert.ok(engine.cancel({ requestId: 'cancel', planId: w.plan.id, actorId: 'human:approver-1' }).ok);
    engine.recover();
    await go(w);
    assert.deepEqual(writes(w), ['change-worker:1'], stop);
    assert.notEqual(engine.writeRefusal({ ...w.lost, actorId: ASSIGN.writer, path: PATH }), null);
  }
});

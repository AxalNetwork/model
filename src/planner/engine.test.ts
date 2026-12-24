import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, ManualClock, openDatabase, toUtc } from '#shared';
import { actor, T0, T2 } from '#test-support/records';
import type { BudgetGate, Outcome, StepLease } from './engine.ts';
import { Leases } from './leases.ts';
import type { Plan, PlanStep } from './plan.ts';
import { runPlan } from './runner.ts';
import { approvedPlan, ASSIGN, decide, failure, harness, receiptFor, request, reviewFor, rootTask, steps, SyntheticExecutor, type Harness } from './testing.ts';

const code = (o: Outcome<unknown>): string => (o.ok ? 'OK' : o.code);
const value = <T>(o: Outcome<T>): T => { if (!o.ok) throw new Error(`${o.code}: ${o.message}`); return o.value; };
const step = (plan: Plan, key: string): PlanStep => { const s = plan.steps.find((x) => x.key === key); if (!s) throw new Error(key); return s; };
const states = (h: Harness, plan: Plan) => Object.fromEntries(h.engine.status(plan.id).map((s) => [s.key, s.state]));
let requests = 0;
const start = (h: Harness, plan: Plan, key: string, over = {}) => h.engine.start({ requestId: `start-${++requests}`, taskId: step(plan, key).task.id, actorId: step(plan, key).assignee, ttlMs: 60_000, ...over });
const submit = (h: Harness, plan: Plan, key: string, lease: StepLease, over = {}) => { const s = step(plan, key); return h.engine.submit({ requestId: `submit-${++requests}`, taskId: s.task.id, actorId: s.assignee, fence: lease.fence, receipt: receiptFor(h, s, lease), usage: { inputTokens: 1, outputTokens: 1 }, ...over }); };
const pass = (h: Harness, plan: Plan, key: string): void => { value(submit(h, plan, key, value(start(h, plan, key)))); };
const run = (h: Harness, plan: Plan, script = {}) => { const x = new SyntheticExecutor(h, plan, script); return runPlan(h.engine, plan.id, x, { ttlMs: 60_000, runId: `run-${++requests}` }).then((end) => ({ end, log: x.log })); };

test('an approved plan runs in order to completion', async () => {
  const h = harness();
  const plan = approvedPlan(h);
  const { end, log } = await run(h, plan);
  assert.deepEqual(end, { reason: 'finished', steps: 4, code: 'complete' });
  assert.deepEqual(log, ['map:1', 'change-worker:1', 'test-worker:1', 'review-worker:1']);
  assert.deepEqual(h.engine.events(plan.id).filter((e) => e.taskId === step(plan, 'change-worker').task.id).map((e) => e.to), ['authorized', 'running', 'awaiting_review', 'complete']);
});

test('failing tests and requested changes go back to the writer, within its attempts', async () => {
  const h = harness();
  const plan = approvedPlan(h);
  const { end, log } = await run(h, plan, { 'test-worker:1': (s: PlanStep, l: StepLease) => ({ receipt: receiptFor(h, s, l, failure('ASSERTION')), usage: { inputTokens: 0, outputTokens: 0 } }) });
  assert.equal(end.code, 'complete');
  assert.deepEqual(log, ['map:1', 'change-worker:1', 'test-worker:1', 'change-worker:2', 'test-worker:2', 'review-worker:1']);

  const h2 = harness();
  const plan2 = approvedPlan(h2);
  const changes = (s: PlanStep, l: StepLease) => reviewFor(h2, plan2, s, l, { verdict: 'changes_requested' });
  const second = await run(h2, plan2, { 'review-worker:1': changes, 'review-worker:2': changes });
  assert.equal(second.end.code, 'refused');
  assert.equal(second.log.filter((l) => l.startsWith('change')).length, 2);
});

test('nothing starts without a current decision on the exact plan', () => {
  const h = harness();
  const plan = value(h.engine.propose(request()));
  assert.equal(code(start(h, plan, 'map')), 'NOT_AUTHORIZED');
  const authorize = (over = {}, subject: { id: string; digest: string } = plan, actions = ['plan.run']) => code(h.engine.authorize({ requestId: `auth-${++requests}`, planId: plan.id, decision: decide(h, subject, actions, over) }));
  assert.equal(authorize({}, { id: plan.id, digest: digestOf('another plan') }), 'SUBJECT_CHANGED');
  assert.equal(authorize({}, plan, ['plan.read']), 'ACTION_NOT_GRANTED');
  assert.equal(authorize({ actor: actor('human', 'stranger') }), 'NOT_ALLOWED');
  assert.equal(authorize({ policyVersion: 'policy-old' }), 'POLICY_CHANGED');
  assert.equal(authorize({ requestedBy: 'agent:other' }), 'SCOPE_MISMATCH');
  assert.equal(authorize({ expiresAt: '2026-12-24T12:10:00.000Z' }), 'OK');
  h.clock.advance(600_000);
  assert.equal(code(start(h, plan, 'map')), 'EXPIRED');
  assert.equal(authorize(), 'OK');
  const lease = value(start(h, plan, 'map'));
  h.authority.revoked.add(decide(h, plan, ['plan.run']).id);
  assert.equal(code(submit(h, plan, 'map', lease)), 'OK');
  assert.deepEqual(h.engine.status(plan.id)[0], { ...h.engine.status(plan.id)[0], state: 'refused', reason: 'NOT_AUTHENTIC' });
});

test('a denial refuses the plan, and a broken authority grants nothing', () => {
  const h = harness();
  const plan = value(h.engine.propose(request()));
  value(h.engine.authorize({ requestId: 'deny', planId: plan.id, decision: decide(h, plan, [], { outcome: 'denied', expiresAt: null }) }));
  assert.equal(h.engine.planState(plan.id), 'refused');
  const broken = harness({ authority: { mayDecide: () => true, isAuthentic: () => { throw new Error('offline'); } } });
  const p = value(broken.engine.propose(request()));
  assert.equal(code(broken.engine.authorize({ requestId: 'a', planId: p.id, decision: decide(broken, p, ['plan.run']) })), 'NOT_AUTHENTIC');
  const approver = harness({ authority: { mayDecide: () => true, isAuthentic: () => true } });
  const q = value(approver.engine.propose(request(rootTask(), { steps: steps(rootTask()).map((s) => (s.key === 'map' ? { ...s, assignee: 'human:approver-1' } : s)) })));
  assert.equal(code(approver.engine.authorize({ requestId: 'a', planId: q.id, decision: decide(approver, q, ['plan.run']) })), 'SEPARATION_OF_DUTIES');
});

test('duplicate requests change nothing, and a reused id is refused', () => {
  const h = harness();
  const plan = approvedPlan(h);
  assert.equal(value(h.engine.propose(request())).digest, plan.digest);
  assert.equal(code(h.engine.propose(request(rootTask(), { rollback: 'Another way.' }))), 'IDEMPOTENCY_CONFLICT');
  const first = value(start(h, plan, 'map', { requestId: 'same' }));
  assert.deepEqual(value(start(h, plan, 'map', { requestId: 'same' })), first);
  assert.equal(code(start(h, plan, 'map', { requestId: 'same', ttlMs: 5 })), 'IDEMPOTENCY_CONFLICT');
  const receipt = receiptFor(h, step(plan, 'map'), first);
  value(submit(h, plan, 'map', first, { requestId: 'done', receipt }));
  value(submit(h, plan, 'map', first, { requestId: 'done', receipt }));
  assert.equal(h.engine.status(plan.id)[0]?.attempt, 1);
  assert.equal(code(submit(h, plan, 'map', first)), 'STALE_FENCE');
});

test('only the assignee starts, in dependency order, one step at a time', () => {
  const h = harness();
  const plan = approvedPlan(h);
  assert.equal(code(start(h, plan, 'map', { actorId: 'agent:intruder' })), 'NOT_ASSIGNED');
  assert.equal(code(start(h, plan, 'change-worker')), 'DEPENDENCY_PENDING');
  assert.equal(code(start(h, plan, 'map', { taskId: 'task_missing001' })), 'NOT_FOUND');
  pass(h, plan, 'map');
  value(start(h, plan, 'change-worker'));
  assert.equal(code(start(h, plan, 'change-worker')), 'NOT_AUTHORIZED');
  assert.equal(code(start(h, plan, 'test-worker')), 'DEPENDENCY_PENDING');
  const question = approvedPlan(h, rootTask('q', { taskType: 'question', writePaths: [] }));
  value(start(h, question, 'answer'));
});

test('two plans cannot change the same path at once', () => {
  const h = harness();
  const a = approvedPlan(h, rootTask('a'));
  const b = approvedPlan(h, rootTask('b'));
  pass(h, a, 'map'); pass(h, b, 'map');
  pass(h, a, 'change-worker');
  assert.equal(code(start(h, b, 'change-worker')), 'WRITE_PATH_BUSY');
  value(h.engine.cancel({ requestId: 'c', planId: a.id, actorId: 'agent:coordinator-1' }));
  value(start(h, b, 'change-worker'));
});

test('a write needs the current fence, an unexpired lease, a valid decision and a granted path', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  const [granted] = step(plan, 'change-worker').task.writePaths;
  const write = (over = {}) => h.engine.writeRefusal({ taskId: lease.taskId, actorId: ASSIGN.writer, fence: lease.fence, path: granted ?? '', ...over });
  assert.equal(write(), null);
  assert.equal(write({ path: 'wrangler.toml' }), 'PATH_NOT_GRANTED');
  assert.equal(write({ fence: lease.fence - 1 }), 'STALE_FENCE');
  assert.equal(write({ actorId: 'agent:intruder' }), 'STALE_FENCE');
  const id = h.db.get('SELECT decision_id FROM planner_plans')?.['decision_id'];
  h.authority.revoked.add(String(id));
  assert.equal(write(), 'NOT_AUTHENTIC');
  h.authority.revoked.clear();
  h.clock.advance(60_000);
  assert.equal(write(), 'LEASE_EXPIRED');
});

test('a lost writer is unknown until a newer decision settles it, and its old lease stays dead', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map');
  const old = value(start(h, plan, 'change-worker'));
  const early = decide(h, plan, ['plan.run', 'step.reconcile']);
  h.clock.advance(61_000);
  assert.equal(code(h.engine.renew({ taskId: old.taskId, actorId: ASSIGN.writer, fence: old.fence, ttlMs: 1000 })), 'LEASE_EXPIRED');
  assert.deepEqual(h.engine.recover().map((s) => [s.key, s.state, s.reason]), [['change-worker', 'unknown', 'LEASE_EXPIRED']]);
  assert.equal(code(submit(h, plan, 'change-worker', old)), 'STALE_FENCE');
  const reconcile = (decision = decide(h, plan, ['step.reconcile'])) => h.engine.reconcile({ requestId: `rec-${++requests}`, taskId: old.taskId, result: 'discarded', decision });
  assert.equal(code(reconcile(early)), 'REAUTHORIZATION_REQUIRED');
  assert.equal(value(reconcile()).state, 'proposed');
  assert.equal(code(h.engine.authorize({ requestId: 'old', planId: plan.id, decision: early })), 'REAUTHORIZATION_REQUIRED');
  h.clock.advance(1);
  value(h.engine.authorize({ requestId: 'new', planId: plan.id, decision: decide(h, plan, ['plan.run']) }));
  const next = value(start(h, plan, 'change-worker'));
  assert.ok(next.fence > old.fence);
  assert.equal(h.engine.writeRefusal({ taskId: old.taskId, actorId: ASSIGN.writer, fence: old.fence, path: 'cloudflare-worker/src/routes/example.ts' }), 'STALE_FENCE');
});

test('a lost reader tries again, then runs out of attempts', () => {
  const h = harness();
  const plan = approvedPlan(h);
  for (const expected of ['authorized', 'refused']) {
    value(start(h, plan, 'map'));
    h.clock.advance(61_000);
    assert.equal(h.engine.recover()[0]?.state, expected);
  }
  assert.deepEqual(new Set(Object.values(states(h, plan))), new Set(['refused']));
});

test('uncertain effects are never retried automatically', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  const s = step(plan, 'change-worker');
  const receipt = receiptFor(h, s, lease, { status: 'unknown', effect: 'unknown', outputDigest: null, finishedAt: null, exitCode: null, evidenceState: 'unavailable', error: { code: 'CRASHED', message: 'No answer.', retryable: true } });
  assert.equal(value(submit(h, plan, 'change-worker', lease, { receipt })).state, 'unknown');
  assert.deepEqual(h.engine.ready(plan.id), []);
});

test('receipts and reviews must match the attempt they claim', () => {
  const h = harness();
  const plan = approvedPlan(h);
  const other = approvedPlan(h, rootTask('other'));
  const lease = value(start(h, plan, 'map'));
  const s = step(plan, 'map');
  for (const receipt of [receiptFor(h, step(other, 'map'), lease), receiptFor(h, s, { ...lease, fence: 9 }), receiptFor(h, s, { ...lease, attempt: 2 }), receiptFor(h, s, lease, { sourceSha: 'b'.repeat(40) })]) assert.equal(code(submit(h, plan, 'map', lease, { receipt })), 'RECEIPT_MISMATCH');
  assert.equal(code(submit(h, plan, 'map', lease, { receipt: { ...receiptFor(h, s, lease), exitCode: 7 } })), 'RECEIPT_INVALID');
  value(submit(h, plan, 'map', lease));
  pass(h, plan, 'change-worker');
  const own = h.engine.records.listByTask('OperationReceipt', step(plan, 'change-worker').task.id)[0];
  const oldMap = h.engine.records.listByTask('OperationReceipt', s.task.id)[0];
  assert.ok(own && oldMap);
  pass(h, plan, 'test-worker');
  const r = step(plan, 'review-worker');
  const l = value(start(h, plan, 'review-worker'));
  const good = reviewFor(h, plan, r, l);
  const hand = (over: Parameters<typeof reviewFor>[4], evidence = good.evidence) => code(submit(h, plan, 'review-worker', l, { ...reviewFor(h, plan, r, l, over), evidence }));
  const cite = (x: { id: string; digest: string }) => ({ checks: [{ name: 'c', status: 'passed' as const, receipt: { rel: 'receipt' as const, kind: 'OperationReceipt' as const, id: x.id, digest: x.digest } }] });
  assert.equal(hand({ actor: actor('agent', 'someone') }), 'REVIEW_INVALID');
  assert.equal(hand({ authorId: 'agent:nobody' }), 'REVIEW_INVALID');
  assert.equal(hand({ subject: { ...good.review.subject, digest: digestOf('older output') } }), 'SUBJECT_CHANGED');
  assert.equal(hand({}, []), 'EVIDENCE_MISSING');
  assert.equal(hand(cite({ id: 'rcp_invented001', digest: digestOf('x') })), 'EVIDENCE_MISSING');
  assert.equal(hand(cite(own)), 'EVIDENCE_NOT_INDEPENDENT');
  // A replay counts its own attempts and holds no lease, but it belongs to this step, this attempt and another person.
  const replay = (over: Parameters<typeof receiptFor>[3]) => { const e = receiptFor(h, r, l, { operation: 'trial.oracle', attempt: 4, fence: null, ...over }); return hand(cite(e), [e]); };
  assert.equal(replay({ effect: 'confirmed' }), 'RECEIPT_MISMATCH');
  assert.equal(replay({ fence: 999 }), 'RECEIPT_MISMATCH');
  assert.equal(replay({ taskId: s.task.id }), 'RECEIPT_MISMATCH');
  assert.equal(replay({ sourceSha: 'b'.repeat(40) }), 'RECEIPT_MISMATCH');
  assert.equal(replay({ authorization: null }), 'RECEIPT_MISMATCH');
  assert.equal(replay({ startedAt: toUtc(h.clock.nowMs() - 1) }), 'EVIDENCE_STALE');
  assert.equal(replay({ actor: actor('agent', 'writer-1') }), 'EVIDENCE_NOT_INDEPENDENT');
  assert.equal(code(submit(h, plan, 'review-worker', l, { review: undefined })), 'REVIEW_INVALID');
  assert.equal(code(submit(h, plan, 'review-worker', l, good)), 'OK');
  assert.equal(h.engine.planState(plan.id), 'complete');
});

test('budgets stop a step, and an unknown charge counts in full', () => {
  const h = harness();
  const plan = approvedPlan(h);
  const lease = value(start(h, plan, 'map'));
  value(submit(h, plan, 'map', lease, { usage: { inputTokens: 1_000_000, outputTokens: 0 } }));
  assert.equal(h.engine.status(plan.id)[0]?.reason, 'BUDGET_EXHAUSTED');
  assert.equal(h.engine.planState(plan.id), 'refused');

  const h2 = harness();
  const p2 = approvedPlan(h2);
  const unknownCharge = { cost: { currency: 'USD', state: 'unresolved' as const, reservedMicros: 750_000, billedMicros: null } };
  const l2 = value(start(h2, p2, 'map'));
  assert.equal(l2.budget.costMicros, 750_000);
  value(submit(h2, p2, 'map', l2, { receipt: receiptFor(h2, step(p2, 'map'), l2, { ...failure('PROVIDER_LOST', true), ...unknownCharge }) }));
  assert.equal(value(start(h2, p2, 'map')).budget.costMicros, 750_000);
  assert.equal(h2.db.get('SELECT spent_cost AS n FROM planner_steps WHERE position = 0')?.['n'], 750_000);
});

test('the external ledger can refuse a start, and one that fails covers nothing', () => {
  const asked: object[] = [];
  let answer: () => string | null = () => 'BALANCE_TOO_LOW';
  const budget: BudgetGate = { refusal: (r) => { asked.push(r); return answer(); } };
  const h = harness({ budget });
  const plan = approvedPlan(h);
  assert.equal(code(start(h, plan, 'map')), 'BALANCE_TOO_LOW');
  answer = () => { throw new Error('offline'); };
  assert.equal(code(start(h, plan, 'map')), 'BUDGET_UNAVAILABLE');
  answer = () => undefined as never;
  assert.equal(code(start(h, plan, 'map')), 'BUDGET_UNAVAILABLE');
  assert.deepEqual([h.engine.status(plan.id)[0]?.state, h.engine.status(plan.id)[0]?.attempt], ['authorized', 0]);
  answer = () => null;
  const lease = value(start(h, plan, 'map'));
  assert.deepEqual(asked.at(-1), { taskId: step(plan, 'map').task.id, currency: 'USD', micros: lease.budget.costMicros });
});

test('the authority sees the whole decision, so a copied id does not help', () => {
  const genuine = new Set<string>();
  const h = harness({ authority: { mayDecide: () => true, isAuthentic: (d) => genuine.has(d.digest) } });
  const plan = value(h.engine.propose(request()));
  const harmless = decide(h, { id: 'art_harmless01', digest: digestOf('harmless') }, ['grant.issue']);
  genuine.add(harmless.digest);
  const forged = decide(h, plan, ['plan.run'], { id: harmless.id });
  assert.equal(code(h.engine.authorize({ requestId: 'forged', planId: plan.id, decision: forged })), 'NOT_AUTHENTIC');
});

test('cancellation is final, and a running writer needs reconciliation', () => {
  const h = harness();
  const plan = approvedPlan(h);
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  assert.equal(code(h.engine.cancel({ requestId: 'x', planId: plan.id, actorId: 'agent:writer-1' })), 'NOT_ALLOWED');
  value(h.engine.cancel({ requestId: 'y', planId: plan.id, actorId: 'agent:coordinator-1' }));
  assert.deepEqual(states(h, plan), { map: 'complete', 'change-worker': 'unknown', 'test-worker': 'refused', 'review-worker': 'refused' });
  assert.equal(code(submit(h, plan, 'change-worker', lease)), 'STALE_FENCE');
  h.clock.advance(1);
  assert.equal(code(h.engine.authorize({ requestId: 'z', planId: plan.id, decision: decide(h, plan, ['plan.run']) })), 'CANCELLED');
  assert.equal(value(h.engine.reconcile({ requestId: 'r', taskId: lease.taskId, result: 'discarded', decision: decide(h, plan, ['step.reconcile']) })).state, 'refused');
});

test('a halt ends every lease at once, and lifting it resumes nothing', () => {
  const h = harness();
  const plan = approvedPlan(h);
  const reader = approvedPlan(h, rootTask('q', { taskType: 'question', writePaths: [] }));
  pass(h, plan, 'map');
  const lease = value(start(h, plan, 'change-worker'));
  value(start(h, reader, 'answer'));
  const halt = h.engine.halt({ actorId: 'agent:anyone', reason: 'Drill.' });
  assert.deepEqual(h.engine.halt({ actorId: 'agent:other', reason: 'Again.' }), halt);
  assert.equal(h.engine.writeRefusal({ taskId: lease.taskId, actorId: ASSIGN.writer, fence: lease.fence, path: 'cloudflare-worker/src/routes/example.ts' }), 'HALTED');
  assert.equal(code(submit(h, plan, 'change-worker', lease)), 'STALE_FENCE');
  assert.deepEqual([states(h, plan)['change-worker'], states(h, reader)['answer']], ['unknown', 'proposed']);
  assert.equal(code(h.engine.authorize({ requestId: 'h1', planId: reader.id, decision: decide(h, reader, ['plan.run']) })), 'HALTED');
  assert.equal(code(h.engine.clearHalt({ requestId: 'h2', decision: decide(h, halt, ['plan.run']) })), 'ACTION_NOT_GRANTED');
  assert.equal(code(h.engine.clearHalt({ requestId: 'h3', decision: decide(h, halt, ['planner.resume'], { actor: actor('policy', 'auto') }) })), 'NOT_ALLOWED');
  value(h.engine.clearHalt({ requestId: 'h4', decision: decide(h, halt, ['planner.resume']) }));
  assert.equal(code(start(h, reader, 'answer')), 'NOT_AUTHORIZED');
  h.clock.advance(1);
  value(h.engine.authorize({ requestId: 'h5', planId: reader.id, decision: decide(h, reader, ['plan.run']) }));
  value(start(h, reader, 'answer'));
});

test('a passed deadline refuses the rest of the plan', () => {
  const h = harness();
  const plan = approvedPlan(h);
  h.clock.advance(Date.parse(T2) - Date.parse(T0));
  h.engine.recover();
  assert.equal(h.engine.status(plan.id)[0]?.reason, 'DEADLINE_PASSED');
  assert.equal(h.engine.planState(plan.id), 'refused');
});

test('state survives a restart, and an edited plan is refused', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-planner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = harness({}, join(dir, 'p.sqlite'));
  const plan = approvedPlan(a);
  pass(a, plan, 'map');
  a.db.close();
  const b = harness({}, join(dir, 'p.sqlite'));
  assert.deepEqual(b.engine.ready(plan.id).map((s) => s.key), ['change-worker']);
  assert.throws(() => b.db.run('DELETE FROM planner_events'), /append-only/);
  b.db.run("UPDATE planner_plans SET body = replace(body, 'agent:writer-1', 'agent:writer-9')");
  assert.throws(() => b.engine.status(plan.id), { code: 'STORAGE_CORRUPT' });
  b.db.close();
});

test('100 interleaved lease attempts over two connections: only the current fence can write', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = new ManualClock(T0);
  const h = harness({ clock }, join(dir, 'l.sqlite'));
  const dbs = [h.db, openDatabase(join(dir, 'l.sqlite'), { clock })];
  const actors = dbs.flatMap((db, i) => [0, 1].map((j) => ({ name: `agent:w${i}${j}`, leases: new Leases(db, clock) })));
  const granted: { name: string; fence: number }[] = [];
  let seed = 42;
  const random = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  let refusals = 0;
  for (let i = 0; i < 100; i += 1) {
    const who = actors[random(actors.length)] ?? actors[0]!;
    try { granted.push({ name: who.name, fence: who.leases.acquire('tree:x', who.name, 50).fence }); } catch (e) { assert.equal((e as { code: string }).code, 'LEASE_HELD'); refusals += 1; }
    const writers = granted.filter((g) => actors.every((a) => a.leases.refusal('tree:x', g.name, g.fence) === null));
    assert.ok(writers.length <= 1);
    if (writers[0]) assert.equal(writers[0].fence, Math.max(...granted.map((g) => g.fence)));
    clock.advance(random(40));
  }
  assert.ok(granted.length > 10 && refusals > 10, `${granted.length} granted, ${refusals} refused`);
  assert.deepEqual(granted.map((g) => g.fence), granted.map((_, i) => i + 1));
  for (const db of dbs) db.close();
});

test('a lease holds until the exact millisecond it expires', () => {
  const h = harness();
  const first = h.engine.leases.acquire('tree:x', 'agent:a', 100);
  h.clock.advance(99);
  assert.throws(() => h.engine.leases.acquire('tree:x', 'agent:b', 100), { code: 'LEASE_HELD' });
  assert.equal(h.engine.leases.refusal('tree:x', 'agent:a', first.fence), null);
  h.clock.advance(1);
  assert.equal(h.engine.leases.refusal('tree:x', 'agent:a', first.fence), 'LEASE_EXPIRED');
  assert.equal(h.engine.leases.acquire('tree:x', 'agent:b', 100).fence, 2);
});

test('after an uncertain effect, even unrelated steps of the plan need a new decision', () => {
  const h = harness();
  const root = rootTask();
  const list = steps(root);
  const map = list.find((s) => s.key === 'map')!;
  const tests = list.find((s) => s.key === 'test-worker')!;
  tests.dependsOn.push('notes');
  const small = { ...map.budget, maxCostMicros: 0, maxInputTokens: 10, maxOutputTokens: 10, maxWallMs: 10 };
  for (const s of list) { s.budget.maxInputTokens -= 10; s.budget.maxOutputTokens -= 10; s.budget.maxWallMs -= 10; }
  const plan = value(h.engine.propose(request(root, { steps: [...list, { ...map, key: 'notes', budget: small }] })));
  value(h.engine.authorize({ requestId: 'a', planId: plan.id, decision: decide(h, plan, ['plan.run']) }));
  pass(h, plan, 'map');
  value(start(h, plan, 'change-worker'));
  h.clock.advance(61_000);
  h.engine.recover();
  assert.equal(code(start(h, plan, 'notes')), 'REAUTHORIZATION_REQUIRED');
});

test('no policy can lift a halt, even one the authority trusts', () => {
  const h = harness({ authority: { mayDecide: () => true, isAuthentic: () => true } });
  const halt = h.engine.halt({ actorId: 'human:operator', reason: 'Drill.' });
  assert.equal(code(h.engine.clearHalt({ requestId: 'h', decision: decide(h, halt, ['planner.resume'], { actor: actor('policy', 'auto') }) })), 'NOT_ALLOWED');
  assert.equal(h.engine.haltId(), halt.id);
});

test('a review of a new attempt cannot cite the tests of the old one', () => {
  const h = harness();
  const plan = approvedPlan(h);
  for (const key of ['map', 'change-worker', 'test-worker']) pass(h, plan, key);
  const old = h.engine.records.listByTask('OperationReceipt', step(plan, 'test-worker').task.id)[0]!;
  const r = step(plan, 'review-worker');
  const l1 = value(start(h, plan, 'review-worker'));
  value(submit(h, plan, 'review-worker', l1, reviewFor(h, plan, r, l1, { verdict: 'changes_requested' })));
  for (const key of ['change-worker', 'test-worker']) pass(h, plan, key);
  const l2 = value(start(h, plan, 'review-worker'));
  const stale = reviewFor(h, plan, r, l2, { checks: [{ name: 'tests', status: 'passed', receipt: { rel: 'receipt', kind: 'OperationReceipt', id: old.id, digest: old.digest } }] });
  assert.equal(code(submit(h, plan, 'review-worker', l2, stale)), 'EVIDENCE_STALE');
});

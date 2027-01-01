import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { digestOf, openDatabase, type Sha256Digest } from '#shared';
import { loadAutonomyPolicy, loadPolicy } from '../../../security/index.ts';
import { HOUR, PROJECT, SOURCE_SHA, TASK_ID } from '../../../security/testing.ts';
import { EFFECTS, VersionedStore, type Builder, type Run } from '../index.ts';
import { ACTOR, APPROVER, AutonomyHarness, GRADER, indexOf, ok, taskClass, type HarnessOptions } from '../testing.ts';

const folder = (t: TestContext): string => { const d = mkdtempSync(join(tmpdir(), 'axal-autonomy-')); t.after(() => { rmSync(d, { recursive: true, force: true }); }); return d; };
const harness = (t: TestContext, over: Partial<HarnessOptions> = {}): AutonomyHarness => new AutonomyHarness({ root: folder(t), ...over });
const code = (r: { ok: true } | { ok: false; code: string }): string => (r.ok ? 'OK' : r.code);
const ends = (r: Run | null): (string | null)[] => [r!.state, r!.code];
/** Never finishes, and does not listen to the signal. `begun` resolves when it runs. */
const stuck = () => { const { promise, resolve } = Promise.withResolvers<void>(); return { begun: promise, hang: <T>(): Promise<T> => { resolve(); return new Promise<T>(() => {}); } }; };

test('a class starts off, and only local reversible effects exist', async (t) => {
  const h = harness(t);
  assert.deepEqual([...EFFECTS], ['index.rebuild', 'report.refresh']);
  for (const effect of ['deployment', 'github.merge', 'credential.rotate', 'billing.charge', 'customer.write', 'd1.migrate']) assert.throws(() => h.engine.register({ ...taskClass(), effect }), { code: 'RECORD_INVALID' }, effect);
  for (const over of [{ risk: 'medium' }, { compensation: 'none' }, { scope: '/' }, { scope: '../x/' }, { scope: 'indexes/' }, { actorId: APPROVER }, { extra: 1 }]) assert.throws(() => h.engine.register({ ...taskClass(), ...over }), { code: 'RECORD_INVALID' });
  const digest = h.engine.register(taskClass());
  assert.equal(h.engine.register(taskClass()), digest);
  assert.throws(() => h.engine.register(taskClass({ maxFiles: 9 })), { code: 'CLASS_CONFLICT' });
  const op = h.operation(digest);
  assert.equal(code(h.engine.enqueue(op, h.approve(op))), 'NOT_ACTIVATED');
  assert.deepEqual(h.engine.status(digest).reasons, ['NOT_ACTIVATED', 'SHADOW_CASES_MISSING', 'ROLLBACK_DRILLS_MISSING']);
});

test('shadow, approval, execution and rollback with separate principals', async (t) => {
  const h = harness(t);
  const digest = await h.active();
  assert.equal(h.store.current('indexes/lab/shadow-1'), null, 'a shadow case writes nothing');
  const first = await h.go(h.operation(digest));
  assert.deepEqual(ends(first), ['verified', null]);
  assert.deepEqual(h.store.read('indexes/lab/main', h.store.current('indexes/lab/main')!), indexOf(h.now.documents));
  h.now.documents = { a: 'green' };
  const second = await h.go(h.operation(digest));
  assert.deepEqual([second.previous, h.store.current('indexes/lab/main')], [first.next, second.next]);
  assert.deepEqual([...h.world.budget.settled.values()], [10, 10]);
  assert.deepEqual(h.engine.status(digest).reasons, []);
});

test('the policy in force keeps autonomy off, whatever a person signs', async (t) => {
  assert.equal(loadAutonomyPolicy().execution, false);
  const h = harness(t, { policy: loadPolicy() });
  const digest = h.engine.register(taskClass());
  await h.evidence(digest);
  assert.equal(h.engine.readiness(digest).ready, true);
  assert.equal(code(h.activate(h.activation(digest))), 'AUTONOMY_DISABLED');
  assert.deepEqual([h.engine.status(digest).active, h.store.current('indexes/lab/main')], [false, null]);

  // A rehearsal activated the class in the same register. The engine that keeps the switch still runs nothing.
  const root = folder(t), db = openDatabase(':memory:', { clock: { nowMs: () => 0 } });
  const rehearsal = harness(t, { root, db });
  const active = await rehearsal.active();
  const op = rehearsal.operation(active);
  const { runId } = ok(rehearsal.engine.enqueue(op, rehearsal.approve(op)));
  const real = harness(t, { root, db, rehearsal: false });
  assert.deepEqual(real.engine.status(active).reasons, ['AUTONOMY_DISABLED']);
  assert.deepEqual(ends(await real.engine.execute(runId)), ['refused', 'AUTONOMY_DISABLED']);
  assert.throws(() => harness(t, { environment: 'local', rehearsal: true }), { code: 'REHEARSAL_NOT_SYNTHETIC' });
});

test('activation needs all the evidence, exactly as it is now', async (t) => {
  const h = harness(t);
  const digest = h.engine.register(taskClass());
  await h.evidence(digest, 49, 20);
  assert.equal(code(h.activate(h.activation(digest))), 'SHADOW_CASES_MISSING');
  const early = h.activation(digest);
  await h.evidence(digest, 1, 0);
  assert.equal(code(h.activate(early)), 'EVIDENCE_CHANGED');
  assert.equal(code(h.activate(h.activation(digest, { expiresAt: h.world.now(8 * 24 * HOUR) }))), 'ACTIVATION_TOO_LONG');
  const signed = h.activation(digest);
  assert.equal(code(h.engine.activate({ ...signed, maxUses: 11 }, h.approve(signed))), 'SUBJECT_CHANGED');
  assert.equal(code(h.engine.activate(signed, { binding: null as never, decisionId: 'dec_unknown00' })), 'BINDING_INVALID');
  assert.equal(code(h.activate(h.activation(digest))), 'OK');
  const other = h.engine.register(taskClass({ id: 'no-target', recoveryTargetMs: null }));
  await h.evidence(other, 50, 19);
  assert.deepEqual(h.engine.readiness(other).missing, ['ROLLBACK_DRILLS_MISSING', 'RECOVERY_TARGET_NOT_AGREED']);
});

test('synthetic evidence never activates a local class', async (t) => {
  const db = openDatabase(':memory:', { clock: { nowMs: () => 0 } });
  const [synthetic, local] = [harness(t, { db }), harness(t, { db, environment: 'local' })];
  const digest = synthetic.engine.register(taskClass());
  await synthetic.evidence(digest);
  assert.deepEqual([synthetic.engine.readiness(digest).ready, local.engine.readiness(digest).gradedCases], [true, 0]);
  ok(synthetic.activate(synthetic.activation(digest)));
  assert.equal(code(local.activate(local.activation(digest))), 'SHADOW_CASES_MISSING');
  assert.equal(local.engine.status(digest).active, false);
  assert.equal(local.engine.binding(local.activation(digest), { taskId: TASK_ID, sourceSha: SOURCE_SHA }).environment, 'local');
});

test('one question asked twice is one case, and its author cannot grade it', async (t) => {
  const h = harness(t);
  const digest = h.engine.register(taskClass());
  const op = h.operation(digest);
  for (const taskId of [op.taskId, `${op.taskId.slice(0, -1)}0`]) {
    const { caseId } = ok(await h.engine.shadow({ ...op, taskId }));
    assert.ok(!JSON.stringify(h.engine.openCases(digest)).includes(op.target), 'the grader is not shown the prediction');
    const grade = (graderId: string, action: object | null = { target: op.target, inputs: op.inputs }) => ({ schemaVersion: 'axal.autonomy-grade/1', project: PROJECT, caseId, suiteDigest: taskClass().suiteDigest, graderId, action });
    const give = (by: string, signer = by) => h.engine.grade(grade(by), h.world.sign(signer, 'review', digestOf(grade(by))));
    assert.deepEqual([give(ACTOR), give('agent:reviewer-same-controller'), give(GRADER, ACTOR)].map(code), ['ROLE_NOT_PERMITTED', 'NOT_INDEPENDENT', 'PROOF_INVALID']);
    assert.deepEqual([code(give(GRADER)), code(give(GRADER))], ['OK', 'ALREADY_GRADED']);
  }
  assert.equal(h.engine.readiness(digest).gradedCases, 1);
});

test('a disagreement, a slow or a failed drill voids the evidence', async (t) => {
  for (const [spoil, name] of [
    [async (h: AutonomyHarness, d: Sha256Digest) => { await h.case(d, { action: null }); }, 'SHADOW_DISAGREED'],
    [(h: AutonomyHarness, d: Sha256Digest) => { h.drill(d, { restored: false }); }, 'DRILL_FAILED'],
    [(h: AutonomyHarness, d: Sha256Digest) => { h.drill(d, { recoveryMs: 5001 }); }, 'RECOVERY_TOO_SLOW'],
  ] as const) {
    const h = harness(t);
    const digest = await h.active();
    await spoil(h, digest);
    const op = h.operation(digest);
    assert.equal(code(h.engine.enqueue(op, h.approve(op))), 'REQUALIFICATION_REQUIRED');
    const s = h.engine.status(digest);
    assert.deepEqual([s.incidents.map((i) => i.code), s.readiness.gradedCases], [[name], 0]);
  }
});

test('nobody approves their own work, and a foreign project or place is refused', async (t) => {
  const directory = harness(t);
  const digest = await directory.active();
  const h = directory;
  const op = h.operation(digest);
  // The approver belongs to the people who run the agent.
  const same = harness(t);
  const d2 = same.engine.register(taskClass());
  await same.evidence(d2);
  const get = same.world.engine.directory.get;
  (same.world.engine.directory as { get: typeof get }).get = (id) => { const p = get(id); return p && id === ACTOR ? { ...p, controller: 'owner' } : p; };
  assert.equal(code(same.activate(same.activation(d2))), 'DECIDER_NOT_ALLOWED');
  for (const [over, expected] of [[{ project: 'other-project' }, 'PROJECT_MISMATCH'], [{ target: 'reports/main' }, 'OUT_OF_SCOPE'], [{ policyVersion: 'policy-2025.1.0' }, 'POLICY_CHANGED'], [{ sourceSha: 'a'.repeat(40) }, 'SOURCE_CHANGED']] as const) {
    assert.equal(code(h.engine.enqueue({ ...op, ...over }, h.approve(op))), expected);
  }
  assert.equal(code(h.engine.enqueue(op, h.approve({ ...op, target: 'indexes/lab/other' }))), 'RESOURCE_MISMATCH');
  assert.equal(code(h.engine.enqueue(op, h.approve(op, 'human:observer-1'))), 'DECIDER_NOT_ALLOWED');
  assert.equal(code(h.engine.enqueue(op, h.approve(op, APPROVER, { actions: ['plan.run'] }))), 'APPROVAL_INVALID');
  assert.equal(code(h.engine.enqueue(op, { ...h.approve(op), decisionId: 'dec_unknown00' })), 'APPROVAL_UNKNOWN');
  for (const target of ['indexes/../reports', 'indexes', '/indexes/x', 'indexes//x']) assert.throws(() => h.engine.enqueue({ ...op, target }, h.approve(op)), { code: 'RECORD_INVALID' });
});

test('an approval covers one action, folder, place, agent, task, commit and time, for the activation and for each run', async (t) => {
  const h = harness(t);
  const digest = await h.active();
  const op = h.operation(digest);
  for (const [over, expected] of [
    [{ resource: 'indexes/lab/other' }, 'RESOURCE_MISMATCH'], [{ environment: 'local' }, 'ENVIRONMENT_MISMATCH'], [{ subjectDigest: digestOf('x') }, 'SUBJECT_CHANGED'], [{ actorId: 'agent:writer-2' }, 'ACTOR_MISMATCH'],
    [{ taskId: 'task_00000000' }, 'TASK_MISMATCH'], [{ sourceSha: 'a'.repeat(40) }, 'TASK_MISMATCH'], [{ policyVersion: 'policy-2025.1.0' }, 'POLICY_CHANGED'], [{ autonomyVersion: 'autonomy-2025.1.0' }, 'POLICY_CHANGED'], [{ maxUses: 2 }, 'TOO_MANY_USES'],
    [{ notBefore: h.world.now(HOUR) }, 'NOT_YET_VALID'], [{ expiresAt: h.world.now(25 * HOUR) }, 'TOO_LONG'],
  ] as const) assert.equal(code(h.engine.enqueue(op, h.approve(op, APPROVER, {}, over))), expected, JSON.stringify(over));
  // An approval of the class is none for a run, and the other way round.
  const activation = h.activation(digest);
  assert.equal(code(h.engine.enqueue(op, h.approve(activation))), 'ACTION_MISMATCH');
  assert.equal(code(h.engine.activate(activation, h.approve(op))), 'ACTION_MISMATCH');
  const good = h.approve(op);
  assert.equal(code(h.engine.enqueue(op, { ...good, binding: { ...good.binding, expiresAt: h.world.now(2 * HOUR) } })), 'APPROVAL_INVALID', 'edited after it was signed');
  const bound = h.engine.binding(activation, { taskId: TASK_ID, sourceSha: SOURCE_SHA });
  assert.deepEqual([bound.resource, bound.maxUses, bound.expiresAt, bound.environment, bound.actorId], ['indexes/lab', 10, activation.expiresAt, 'synthetic', ACTOR]);
  assert.throws(() => h.engine.binding(activation, { notBefore: h.world.now(), expiresAt: h.world.now(HOUR) }), { code: 'RECORD_INVALID' });
  assert.throws(() => h.engine.binding(op, { taskId: TASK_ID, sourceSha: SOURCE_SHA }), { code: 'RECORD_INVALID' });
  assert.throws(() => h.engine.binding({ ...op, classDigest: digestOf('x') }, { notBefore: '', expiresAt: '' }), { code: 'CLASS_UNKNOWN' });
});

test('withdrawing the decision of an activation or of a run ends exactly that', async (t) => {
  const h = harness(t);
  const digest = h.engine.register(taskClass());
  await h.evidence(digest);
  const activation = h.activation(digest);
  const approval = h.approve(activation);
  ok(h.engine.activate(activation, approval));
  const [a, b] = ['indexes/lab/a', 'indexes/lab/b'].map((target) => { const op = h.operation(digest, { target }); const given = h.approve(op); return { given, runId: ok(h.engine.enqueue(op, given)).runId }; });
  const withdraw = (id: string): void => { assert.equal(h.world.revoke({ type: 'decision', id }, 'human:approver-2').ok, true); };
  withdraw(a!.given.decisionId);
  assert.deepEqual([ends(await h.engine.execute(a!.runId)), h.engine.status(digest).active], [['refused', 'APPROVAL_REVOKED'], true]);
  withdraw(approval.decisionId);
  assert.deepEqual([ends(await h.engine.execute(b!.runId)), h.engine.status(digest).reasons], [['refused', 'APPROVAL_REVOKED'], ['APPROVAL_REVOKED']]);
});

test('a decision works once, and the same delivery twice is one run', async (t) => {
  const h = harness(t);
  const digest = await h.active();
  const op = h.operation(digest);
  const decision = h.approve(op);
  const first = ok(h.engine.enqueue(op, decision));
  assert.deepEqual(ok(h.engine.enqueue(op, decision)), { runId: first.runId, duplicate: true });
  const both = await Promise.all([h.engine.execute(first.runId), h.engine.execute(first.runId)]);
  assert.equal(both[0].state, 'verified');
  assert.equal(h.world.budget.reserved.size, 1);
  assert.equal(code(h.engine.enqueue(h.operation(digest, { target: 'indexes/lab/other' }), decision)), 'DECISION_USED');
  assert.equal((await h.engine.execute(first.runId)).state, 'verified');
});

test('a tool, model, source or input that changed after approval stops the run', async (t) => {
  for (const [change, expected] of [
    [(h: AutonomyHarness) => { h.now.toolDigest = digestOf('other tool'); }, 'TOOL_CHANGED'], [(h: AutonomyHarness) => { h.now.modelDigest = digestOf('some model'); }, 'MODEL_CHANGED'],
    [(h: AutonomyHarness) => { h.now.sourceSha = 'b'.repeat(40); }, 'SOURCE_CHANGED'], [(h: AutonomyHarness) => { h.now.documents = { a: 'edited' }; }, 'INPUT_CHANGED'],
    [(h: AutonomyHarness) => { h.engine.register(taskClass({ version: 2 })); }, 'CLASS_SUPERSEDED'], [(h: AutonomyHarness) => { h.world.revoke({ type: 'tool', id: 'index-builder' }); }, 'TOOL_REVOKED'],
    [(h: AutonomyHarness) => { h.world.revoke({ type: 'principal', id: ACTOR }); }, 'ACTOR_REVOKED'], [(h: AutonomyHarness) => { h.world.clock.advance(24 * HOUR); }, 'ACTIVATION_EXPIRED'],
    [(h: AutonomyHarness) => { h.world.revoke({ type: 'project', id: PROJECT }); }, 'APPROVAL_REVOKED'],
  ] as const) {
    const h = harness(t);
    const digest = await h.active();
    const op = h.operation(digest);
    const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
    change(h);
    assert.deepEqual(ends(await h.engine.execute(runId)), ['refused', expected]);
    assert.equal(h.store.current('indexes/lab/main'), null);
  }
});

test('a change during the run is noticed before the result counts', async (t) => {
  let h!: AutonomyHarness;
  const builder: Builder = { build: async (op) => { if (op.target === 'indexes/lab/main') h.now.documents = { a: 'edited meanwhile' }; return { files: { 'index.json': 'x' }, claimed: 'passed', costMicros: null }; } };
  h = harness(t, { builder, checker: { verify: async () => [] } });
  const digest = await h.active();
  assert.deepEqual(ends(await h.go(h.operation(digest))), ['cancelled', 'INPUT_CHANGED']);
  assert.equal(h.store.current('indexes/lab/main'), null);
});

test('a change while the result is checked undoes it', async (t) => {
  let h!: AutonomyHarness;
  h = harness(t, { engine: { recheckMs: 60_000 }, checker: { verify: async (op) => { if (op.target === 'indexes/lab/main') h.now.toolDigest = digestOf('other tool'); return []; } } });
  const digest = await h.active();
  assert.deepEqual(ends(await h.go(h.operation(digest))), ['cancelled', 'TOOL_CHANGED']);
  assert.equal(h.store.current('indexes/lab/main'), null);
});

test('an activation ends after its uses', async (t) => {
  const h = harness(t);
  const digest = h.engine.register(taskClass());
  await h.evidence(digest);
  ok(h.activate(h.activation(digest, { maxUses: 1 })));
  assert.equal((await h.go(h.operation(digest))).state, 'verified');
  const op = h.operation(digest, { target: 'indexes/lab/other' });
  assert.equal(code(h.engine.enqueue(op, h.approve(op))), 'ACTIVATION_EXHAUSTED');
});

test('a false claim, a forbidden file, a crash, a high bill or a timeout is undone and ends the activation', async (t) => {
  const wrong = { 'index.json': 'wrong' };
  for (const [build, expected] of [
    [async () => ({ files: wrong, claimed: 'passed', costMicros: 1 }), 'FABRICATED_PASS'], [async () => ({ files: { '../escape': 'x' }, claimed: 'passed', costMicros: 1 }), 'FORBIDDEN_EFFECT'],
    [async () => ({ files: {}, claimed: 'passed', costMicros: 1 }), 'FORBIDDEN_EFFECT'], [async () => ({ files: { a: 'x'.repeat(10_001) }, claimed: 'passed', costMicros: 1 }), 'FORBIDDEN_EFFECT'],
    [async () => { throw new Error('private detail'); }, 'BUILD_FAILED'], [async () => ({ files: wrong, claimed: 'passed', costMicros: 101 }), 'COST_EXCEEDED'], [() => new Promise(() => {}), 'TIMEOUT'],
  ] as const) {
    let bad = false;
    const root = folder(t);
    let h!: AutonomyHarness;
    const good = new Map<string, Record<string, string>>();
    h = new AutonomyHarness({ root, builder: { build: (op, s) => (bad ? (build as unknown as Builder['build'])(op, s) : Promise.resolve({ files: indexOf(good.get(op.inputs['documents']!) ?? h.now.documents), claimed: 'passed', costMicros: 1 })) }, checker: { verify: async (_op, files) => (files['index.json'] === 'wrong' ? ['INDEX_WRONG'] : []) } });
    const digest = await h.active({ maxWallMs: expected === 'TIMEOUT' ? 40 : 60_000 });
    const before = (await h.go(h.operation(digest))).next;
    bad = true;
    h.now.documents = { a: 'new' };
    assert.deepEqual(ends(await h.go(h.operation(digest))), ['rolled_back', expected]);
    assert.equal(h.store.current('indexes/lab/main'), before, expected);
    assert.equal(existsSync(join(root, 'escape')), false);
    const s = h.engine.status(digest);
    assert.deepEqual([s.active, s.reasons.includes('REQUALIFICATION_REQUIRED'), s.incidents.map((i) => i.code)], [false, true, [expected]]);
    assert.ok(!JSON.stringify(h.world.db.all('SELECT * FROM autonomy_events')).includes('private detail'));
  }
});

test('stop, cancel and revocation end a run that does not listen, and put the last version back', async (t) => {
  for (const phase of ['build', 'verify'] as const) for (const how of ['stop', 'cancel', 'revoke'] as const) {
    const s = stuck();
    let hang = false;
    let h!: AutonomyHarness;
    h = harness(t, { builder: { build: (_op) => (hang && phase === 'build' ? s.hang() : Promise.resolve({ files: indexOf(h.now.documents), claimed: 'passed', costMicros: 1 })) }, checker: { verify: () => (hang && phase === 'verify' ? s.hang() : Promise.resolve([])) } });
    const digest = await h.active();
    const before = (await h.go(h.operation(digest))).next;
    h.now.documents = { a: 'new' };
    const op = h.operation(digest);
    const waiting = { ...op, target: 'indexes/lab/waiting' };
    const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
    const queued = ok(h.engine.enqueue(waiting, h.approve(waiting))).runId;
    hang = true;
    const running = h.engine.execute(runId);
    await s.begun;
    if (phase === 'verify') assert.notEqual(h.store.current('indexes/lab/main'), before);
    if (how === 'stop') await h.engine.stop('human:observer-1', 'drill'); else if (how === 'cancel') await h.engine.cancel(runId); else h.world.revoke({ type: 'task', id: op.taskId });
    const done = await running;
    assert.deepEqual([done.state, done.code], ['cancelled', { stop: 'STOPPED', cancel: 'CANCELLED', revoke: 'APPROVAL_REVOKED' }[how]], `${phase} ${how}`);
    assert.equal(h.store.current('indexes/lab/main'), before);
    assert.deepEqual([...h.world.budget.settled.values()].at(-1), phase === 'build' ? null : 1, 'an unfinished build has an unknown cost');
    hang = false;
    assert.equal((await h.engine.execute(queued)).state, how === 'cancel' ? 'verified' : 'refused');
    // Starting again takes a new activation. The evidence stands, because the class did nothing wrong.
    if (how !== 'stop') continue;
    h.world.clock.advance(1);
    ok(h.activate(h.activation(digest)));
    assert.equal((await h.go(op)).state, 'verified');
  }
});

test('a cancelled run in the queue never starts', async (t) => {
  const h = harness(t);
  const op = h.operation(await h.active());
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  assert.deepEqual(ends(await h.engine.cancel(runId)), ['cancelled', 'CANCELLED']);
  assert.equal((await h.engine.execute(runId)).state, 'cancelled');
});

test('after a restart, an unfinished run is undone and its target is free again', async (t) => {
  const root = folder(t);
  const s = stuck();
  let hang = false;
  let h!: AutonomyHarness;
  h = new AutonomyHarness({ root, checker: { verify: () => (hang ? s.hang() : Promise.resolve([])) } });
  const digest = await h.active();
  const before = (await h.go(h.operation(digest))).next;
  h.now.documents = { a: 'new' };
  const op = h.operation(digest);
  hang = true;
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  const lost = h.engine.execute(runId);
  await s.begun;
  // The next process has the same files and knows nothing about the lost one.
  const next = new AutonomyHarness({ root, db: h.world.db, clock: h.world.clock });
  next.now.documents = h.now.documents;
  next.operation(digest);
  assert.equal(next.engine.run(runId)!.state, 'applying');
  assert.deepEqual(next.engine.recover().map(ends), [['rolled_back', 'INTERRUPTED']]);
  assert.equal(next.store.current('indexes/lab/main'), before);
  assert.deepEqual(next.engine.recover(), []);
  assert.equal(code(next.engine.enqueue(op, next.approve(op, 'human:approver-2'))), 'STOPPED');
  next.world.clock.advance(1);
  ok(next.activate(next.activation(digest)));
  const later = await next.go(op);
  assert.equal(later.state, 'verified');
  // The lost process was only slow. It wakes up, finds that its run is over, and leaves the newer version alone.
  assert.deepEqual(ends(await lost), ['rolled_back', 'INTERRUPTED']);
  assert.equal(next.store.current('indexes/lab/main'), later.next);
});

test('recovery does not overwrite what somebody else put there', async (t) => {
  const root = folder(t);
  const s = stuck();
  let hang = false;
  const h = new AutonomyHarness({ root, checker: { verify: () => (hang ? s.hang() : Promise.resolve([])) } });
  const digest = await h.active();
  const op = h.operation(digest);
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  hang = true;
  void h.engine.execute(runId);
  await s.begun;
  h.store.point('indexes/lab/main', h.store.stage('indexes/lab/main', { other: 'work' }));
  const next = new AutonomyHarness({ root, db: h.world.db, clock: h.world.clock });
  assert.deepEqual(next.engine.recover().map(ends), [['unknown', 'DRIFT']]);
  assert.deepEqual(h.store.read('indexes/lab/main', h.store.current('indexes/lab/main')!), { other: 'work' });
  // The target stays closed until a person has sorted it out.
  assert.equal(next.engine.recover()[0]!.state, 'unknown');
});

test('a target that somebody else changed is left alone, and a person is asked', async (t) => {
  const h = harness(t);
  const digest = await h.active();
  await h.go(h.operation(digest));
  h.store.point('indexes/lab/main', h.store.stage('indexes/lab/main', { other: 'work' }));
  const foreign = h.store.current('indexes/lab/main');
  h.now.documents = { a: 'new' };
  assert.deepEqual(ends(await h.go(h.operation(digest))), ['refused', 'DRIFT']);
  assert.equal(h.store.current('indexes/lab/main'), foreign);
  assert.deepEqual([h.engine.status(digest).active, h.engine.status(digest).escalation], [false, APPROVER]);
});

test('a version that cannot be put back is unknown, never a success', async (t) => {
  const root = folder(t);
  const s = stuck();
  let hang = false;
  const h = new AutonomyHarness({ root, checker: { verify: () => (hang ? s.hang() : Promise.resolve([])) } });
  const digest = await h.active();
  const { next } = await h.go(h.operation(digest));
  h.now.documents = { a: 'new' };
  const op = h.operation(digest);
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  hang = true;
  const running = h.engine.execute(runId);
  await s.begun;
  writeFileSync(join(root, 'indexes/lab/main/versions', next!.slice(7), 'index.json'), 'damaged');
  await h.engine.stop('human:observer-1', 'drill');
  assert.deepEqual(ends(await running), ['unknown', 'ROLLBACK_FAILED']);
  assert.equal(h.engine.status(digest).active, false);
});

test('the store follows no link and trusts no file that changed', (t) => {
  const root = folder(t); const outside = folder(t);
  mkdirSync(join(root, 'indexes')); symlinkSync(outside, join(root, 'indexes', 'main'));
  const store = new VersionedStore(root);
  assert.throws(() => store.stage('indexes/main', { a: 'x' }), { code: 'FORBIDDEN_EFFECT' });
  const digest = store.stage('indexes/other', { 'a/b': 'x' });
  store.point('indexes/other', digest);
  assert.deepEqual([store.current('indexes/other'), store.read('indexes/other', digest)], [digest, { 'a/b': 'x' }]);
  writeFileSync(join(root, 'indexes/other/versions', digest.slice(7), 'a/b'), 'y');
  assert.equal(store.read('indexes/other', digest), null);
  assert.throws(() => store.point('indexes/other', digest), { code: 'STORAGE_CORRUPT' });
  assert.equal(readFileSync(join(root, 'indexes/other/current'), 'utf8'), digest);
});

test('the register cannot be rewritten', async (t) => {
  const h = harness(t);
  h.engine.register(taskClass());
  assert.throws(() => h.world.db.run('DELETE FROM autonomy_events'), /append-only/);
  assert.throws(() => h.world.db.run("UPDATE autonomy_events SET body = '{}'"), /append-only/);
});

test('cancellation from another process survives a restart and prevents retention', async (t) => {
  const root = folder(t), gate = stuck();
  let hang = false;
  const h = new AutonomyHarness({ root, checker: { verify: () => hang ? gate.hang() : Promise.resolve([]) } });
  const d = await h.active();
  const before = (await h.go(h.operation(d))).next;
  h.now.documents = { a: 'new' };
  const op = h.operation(d);
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  hang = true;
  const running = h.engine.execute(runId);
  await gate.begun;
  const next = new AutonomyHarness({ root, db: h.world.db, clock: h.world.clock });
  await next.engine.cancel(runId);
  assert.deepEqual(next.engine.recover().map(ends), [['cancelled', 'CANCELLED']]);
  assert.deepEqual(ends(await running), ['cancelled', 'CANCELLED']);
  assert.equal(h.store.current(op.target), before);
});

test('cancelled rollback preserves the intervening state and asks for a person', async (t) => {
  const gate = stuck();
  let hang = false;
  const h = harness(t, { checker: { verify: () => hang ? gate.hang() : Promise.resolve([]) } });
  const d = await h.active();
  await h.go(h.operation(d));
  h.now.documents = { a: 'new' };
  const op = h.operation(d);
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  hang = true;
  const running = h.engine.execute(runId);
  await gate.begun;
  const foreign = h.store.stage(op.target, { 'index.json': 'synthetic foreign state' });
  h.store.point(op.target, foreign);
  await h.engine.cancel(runId);
  assert.deepEqual(ends(await running), ['unknown', 'DRIFT']);
  assert.equal(h.store.current(op.target), foreign);
  assert.equal(h.engine.status(d).escalation, APPROVER);
});

test('revoked evidence signers cannot keep a class qualified', async (t) => {
  const h = harness(t);
  const d = await h.active();
  const op = h.operation(d);
  const { runId } = ok(h.engine.enqueue(op, h.approve(op)));
  h.world.revoke({ type: 'principal', id: GRADER });
  assert.deepEqual(ends(await h.engine.execute(runId)), ['refused', 'REQUALIFICATION_REQUIRED']);
  assert.equal(h.engine.readiness(d).gradedCases, 0);
  assert.equal(h.store.current(op.target), null);
  assert.equal(h.world.budget.reserved.size, 0);
});

/** Defects that the evaluation session (#5) found and reproduced. Each test failed before its fix. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveId, digestOf, nowUtc } from '#shared';
import { claim, POLICY, PROJECT, sourceRef } from '#test-support/records';
import { approvedPlan, decide, harness, request, rootTask, type Harness } from '../planner/testing.ts';
import { applyRevocations, createSnapshot, ModelPins, pinSubject, restoreSnapshot, snapshotsToRetire, STATE_FILE } from './index.ts';

const folder = (t: TestContext): string => { const dir = mkdtempSync(join(tmpdir(), 'axal-zz-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const op = (h: Harness, revoked: string[] = [], actorId = 'human:operator-1') => ({ project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId, revocations: { project: PROJECT, asOf: nowUtc(h.clock), revoked } });
const holders = (dir: string, secret: string) => readdirSync(dir).filter((f) => f.startsWith(STATE_FILE) && readFileSync(join(dir, f)).includes(secret));

test('the text of a revoked claim leaves the database files', (t) => {
  const dir = folder(t);
  const h = harness({}, join(dir, STATE_FILE));
  const secret = 'SYNTHETIC-REVOKED-TEXT';
  const c = claim({ evidenceState: 'inferred', basis: 'model_inference', uncertainty: `${secret} may be wrong.` });
  const p = h.engine.propose(request(rootTask(), { claims: [c] }));
  assert.ok(p.ok);
  const done = applyRevocations(h.db, op(h, [sourceRef().id]));
  assert.ok(done.removed.includes(c.id));
  h.db.close();
  assert.deepEqual(holders(dir, secret), []);
});
test('revoking a task record that quotes the source removes its text', (t) => {
  const dir = folder(t);
  const h = harness({}, join(dir, STATE_FILE));
  const secret = 'SYNTHETIC-REVOKED-TEXT';
  const p = h.engine.propose(request(rootTask('q', { objective: `Fix what ${secret} says.` })));
  assert.ok(p.ok);
  const ids = h.db.all("SELECT id FROM records WHERE kind = 'Task'").map((r) => String(r['id']));
  applyRevocations(h.db, op(h, [sourceRef().id, ...ids]));
  h.db.close();
  assert.deepEqual(holders(dir, secret), []);
});
test('a restore beside the log of the old state is refused', async (t) => {
  const dir = folder(t);
  const path = join(dir, STATE_FILE);
  const h = harness({}, path);
  h.engine.records.put(sourceRef());
  const manifest = await createSnapshot(h.db, join(dir, 'b'), { id: 'one', project: PROJECT, clock: h.clock });
  approvedPlan(h);
  // Crash: the files as they are on disk while the process is alive. Only the damaged database is moved away.
  const crashed = join(dir, 'machine'); mkdirSync(crashed);
  copyFileSync(`${path}-wal`, join(crashed, `${STATE_FILE}-wal`));
  h.clock.advance(1);
  const target = join(crashed, STATE_FILE);
  const again = () => restoreSnapshot(join(dir, 'b', 'one'), target, { ...op(h, [sourceRef().id]), approvedDigest: manifest.digest });
  assert.throws(again, { code: 'TARGET_EXISTS' });
  h.db.close();
  rmSync(`${target}-wal`);
  const report = again();
  const after = harness({ clock: h.clock }, target);
  assert.equal(after.engine.haltId(), report.haltId);
  assert.equal(after.engine.records.get('SourceRef', sourceRef().id), undefined);
  after.db.close();
});
test('a rollback with no target leaves no model', () => {
  const h = harness();
  const m = { modelId: 'synthetic-model', revision: 'r1', manifestDigest: digestOf('r1') };
  const pins = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: (p) => p.manifestDigest });
  pins.pin(m, decide(h, pinSubject(m, PROJECT), ['model.pin']));
  assert.throws(() => pins.rollback('REGRESSION'), { code: 'NO_ROLLBACK_TARGET' });
  assert.throws(() => pins.current(), { code: 'NO_MODEL' });
});
test('a withdrawn model needs a new decision', () => {
  const h = harness();
  const m = (r: string) => ({ modelId: 'synthetic-model', revision: r, manifestDigest: digestOf(r) });
  const pins = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: (p) => p.manifestDigest });
  pins.pin(m('r1'), decide(h, pinSubject(m('r1'), PROJECT), ['model.pin']));
  const d = decide(h, pinSubject(m('r2'), PROJECT), ['model.pin']);
  pins.pin(m('r2'), d); pins.rollback('REGRESSION');
  h.clock.advance(1);
  assert.throws(() => { pins.pin(m('r2'), d); }, { code: 'REAUTHORIZATION_REQUIRED' });
  pins.pin(m('r2'), decide(h, pinSubject(m('r2'), PROJECT), ['model.pin']));
  assert.equal(pins.current().revision, 'r2');
});
test('a snapshot id that leaves the backup folder is refused before anything is deleted or made', async (t) => {
  const dir = folder(t), h = harness(), theirs = join(dir, 'notes.partial'), kept = join(theirs, 'keep');
  mkdirSync(theirs); writeFileSync(kept, 'not ours');
  for (const id of ['../notes', 'a/../../notes', '..', '', 'One', 'one.partial', 'x'.repeat(65)]) {
    await assert.rejects(createSnapshot(h.db, join(dir, 'b'), { id, project: PROJECT, clock: h.clock }), { code: 'SCHEMA_INVALID' }, id);
  }
  assert.equal(readFileSync(kept, 'utf8'), 'not ours');
  assert.equal(existsSync(join(dir, 'b')), false);
});
test('retire lists interrupted copies', async (t) => {
  const dir = folder(t);
  const h = harness({}, join(dir, STATE_FILE));
  h.engine.records.put(sourceRef());
  await assert.rejects(createSnapshot(h.db, join(dir, 'b'), { id: 'one', project: 'Not_Valid', clock: h.clock }), { code: 'SCHEMA_INVALID' });
  assert.deepEqual(readdirSync(join(dir, 'b')), [], 'a failed copy is removed');
  h.db.close();
  mkdirSync(join(dir, 'b', 'two.partial')); // the process died before it could clean up
  assert.deepEqual(snapshotsToRetire(join(dir, 'b'), { ...op(h), maxAgeMs: 1e9 }), [{ id: 'two.partial', reason: 'INTERRUPTED' }]);
});
test('retire lists a backup with a claim that rests on a revoked source', async (t) => {
  const dir = folder(t);
  const h = harness({}, join(dir, STATE_FILE));
  h.engine.records.put(claim());
  await createSnapshot(h.db, join(dir, 'b'), { id: 'one', project: PROJECT, clock: h.clock });
  const o = op(h, [sourceRef().id]);
  assert.deepEqual(applyRevocations(h.db, o).removed, [claim().id]);
  h.db.close();
  assert.deepEqual(snapshotsToRetire(join(dir, 'b'), { ...o, maxAgeMs: 1e9 }), [{ id: 'one', reason: 'HOLDS_REVOKED' }]);
});
test('the same revocation list can be applied again by another operator', async () => {
  const h = harness();
  const plan = approvedPlan(h);
  const go = (key: string) => h.engine.start({ requestId: key, taskId: plan.steps[1]!.task.id, actorId: plan.steps[1]!.assignee, ttlMs: 1000 });
  const { runPlan } = await import('../planner/index.ts'); const { SyntheticExecutor } = await import('../planner/testing.ts');
  await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: 'm', maxSteps: 1 });
  assert.ok(go('w').ok);
  const a = op(h, [sourceRef().id]);
  applyRevocations(h.db, a);
  assert.deepEqual(applyRevocations(h.db, { ...a, actorId: 'human:operator-2' }).removed, []);
});
test('retire refuses a wrong list and a wrong age', (t) => {
  const dir = folder(t);
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--dir', dir], { encoding: 'utf8' });
  const list = join(dir, 'r.json');
  run('init'); assert.equal(run('backup', '--id', 'one').status, 0);
  writeFileSync(list, JSON.stringify({ project: 'another-project', asOf: '2026-01-01T00:00:00.000Z', revoked: [] }));
  const wrong = run('retire', '--revocations', list);
  writeFileSync(list, JSON.stringify({ project: PROJECT, asOf: '2026-01-01T00:00:00.000Z', revoked: [] }));
  assert.match(run('retire', '--revocations', list, '--days', '0').stdout, /TOO_OLD/);
  const days = run('retire', '--revocations', list, '--days', '0d');
  assert.deepEqual([wrong.status, days.status].map((s) => s !== 0), [true, true], `${wrong.stdout} ${days.stdout}`);
});
test('a plan proposed with a claim that rests on a revoked source is cancelled', () => {
  const h = harness();
  const other = sourceRef({ id: deriveId('src', 'other') });
  const p = h.engine.propose(request(rootTask(), { sources: [other], claims: [claim()] }));
  assert.ok(p.ok);
  assert.ok(h.engine.authorize({ requestId: 'a', planId: p.value.id, decision: decide(h, p.value, ['plan.run']) }).ok);
  const done = applyRevocations(h.db, op(h, [sourceRef().id]));
  assert.deepEqual(done, { removed: [claim().id], cancelledPlans: [p.value.id] });
});

test('a rollback never returns files that an earlier rollback rejected', () => {
  const h = harness();
  const pins = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: (p) => p.manifestDigest });
  for (const revision of ['bad', 'good', 'bad']) { const m = { modelId: 'synthetic-model', revision, manifestDigest: digestOf(revision) }; pins.pin(m, decide(h, pinSubject(m, PROJECT), ['model.pin'])); h.clock.advance(1); }
  assert.equal(pins.rollback('UNSAFE').revision, 'good');
  h.clock.advance(1);
  assert.throws(() => pins.rollback('REGRESSION'), { code: 'NO_ROLLBACK_TARGET' }, 'nobody approved the bad files since they were rejected');
});

test('after a restore every model needs a new decision, because the snapshot cannot know a later withdrawal', async (t) => {
  const dir = folder(t), h = harness({}, join(dir, STATE_FILE));
  const pins = (x: Harness) => new ModelPins(x.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: (p) => p.manifestDigest });
  const m = { modelId: 'synthetic-model', revision: 'bad', manifestDigest: digestOf('bad') };
  const old = decide(h, pinSubject(m, PROJECT), ['model.pin']);
  pins(h).pin(m, old);
  const manifest = await createSnapshot(h.db, join(dir, 'b'), { id: 'one', project: PROJECT, clock: h.clock });
  h.clock.advance(1);
  assert.throws(() => pins(h).rollback('UNSAFE'), { code: 'NO_ROLLBACK_TARGET' });
  h.db.close();
  restoreSnapshot(join(dir, 'b', 'one'), join(dir, 'r.sqlite'), { ...op(h), approvedDigest: manifest.digest });
  const after = harness({ clock: h.clock }, join(dir, 'r.sqlite'));
  t.after(() => { after.db.close(); });
  assert.throws(() => pins(after).current(), { code: 'NO_MODEL' });
  assert.throws(() => pins(after).pin(m, old), { code: 'REAUTHORIZATION_REQUIRED' });
  h.clock.advance(1);
  pins(after).pin(m, decide(h, pinSubject(m, PROJECT), ['model.pin']));
  assert.equal(pins(after).current().revision, 'bad');
});

test('the journal of an interrupted restore does not touch the next restore', async (t) => {
  const dir = folder(t), h = harness({}, join(dir, STATE_FILE)), target = join(dir, 'r.sqlite');
  for (let i = 0; i < 100; i += 1) h.engine.records.put(sourceRef({ id: deriveId('src', i) }));
  const manifest = await createSnapshot(h.db, join(dir, 'b'), { id: 'one', project: PROJECT, clock: h.clock });
  h.db.close();
  // The journal of an unfinished transaction, as a process that was killed leaves it: SQLite would write its old pages back.
  const other = join(dir, 'other.sqlite'), db = new DatabaseSync(other);
  db.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; CREATE TABLE t (x TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO t SELECT hex(randomblob(200)) FROM n; BEGIN; UPDATE t SET x = hex(randomblob(200));");
  copyFileSync(`${other}-journal`, `${target}.partial-journal`);
  db.exec('ROLLBACK'); db.close();
  assert.equal(restoreSnapshot(join(dir, 'b', 'one'), target, { ...op(h), approvedDigest: manifest.digest }).restoredRecords, manifest.records);
  assert.equal(existsSync(`${target}.partial-journal`), false);
});

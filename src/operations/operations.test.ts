import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf } from '#shared';
import { POLICY, PROJECT, sourceRef } from '#test-support/records';
import type { Plan } from '../planner/index.ts';
import { approvedPlan, decide, harness, request } from '../planner/testing.ts';
import { applyRevocations, createSnapshot, ModelPins, operatorEngine, pinSubject, restoreSnapshot, snapshotsToRetire, STATE_FILE, verifySnapshot } from './index.ts';

const folder = (t: TestContext): string => { const dir = mkdtempSync(join(tmpdir(), 'axal-ops-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); }); return dir; };
async function backedUp(t: TestContext) {
  const dir = folder(t);
  const h = harness({}, join(dir, STATE_FILE));
  t.after(() => { h.db.close(); });
  h.engine.records.put(sourceRef());
  const manifest = await createSnapshot(h.db, join(dir, 'b'), { id: 'one', project: PROJECT, clock: h.clock });
  const target = join(dir, 'restored.sqlite');
  const options = { project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId: 'human:operator-1', approvedDigest: manifest.digest, revocations: { project: PROJECT, asOf: manifest.createdAt, revoked: [] as string[] } };
  return { dir, h, manifest, target, options, path: join(dir, 'b', 'one') };
}

test('a snapshot is complete, private to its owner, and never replaced', async (t) => {
  const { dir, h, manifest, path } = await backedUp(t);
  assert.deepEqual(verifySnapshot(path, PROJECT), manifest);
  assert.equal(manifest.records, 1);
  assert.deepEqual(readdirSync(join(dir, 'b')), ['one']);
  assert.deepEqual(readdirSync(path).sort(), ['manifest.json', STATE_FILE]);
  const again = (id: string) => createSnapshot(h.db, join(dir, 'b'), { id, project: PROJECT, clock: h.clock });
  snapshotsToRetire(join(dir, 'b'), { project: PROJECT, clock: h.clock, revocations: { project: PROJECT, asOf: manifest.createdAt, revoked: [] }, maxAgeMs: 1 });
  assert.equal(readdirSync(path).length, 2, 'reading leaves nothing behind');
  await assert.rejects(again('one'), { code: 'TARGET_EXISTS' });
  await assert.rejects(again('NOT VALID'), { code: 'SCHEMA_INVALID' });
  assert.equal(existsSync(join(dir, 'b', 'NOT VALID')), false);
});

test('concurrent backups of one name publish a single complete snapshot', async (t) => {
  const { dir, h } = await backedUp(t);
  const take = () => createSnapshot(h.db, join(dir, 'b'), { id: 'concurrent', project: PROJECT, clock: h.clock });
  const results = await Promise.allSettled([take(), take()]);
  const snapshot = results.find(result => result.status === 'fulfilled');
  assert.ok(snapshot && snapshot.status === 'fulfilled');
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(verifySnapshot(join(dir, 'b', 'concurrent'), PROJECT), snapshot.value);
  assert.deepEqual(readdirSync(join(dir, 'b')).sort(), ['concurrent', 'one']);
});

test('a concurrent target or sidecar survives an interrupted activation untouched', async (t) => {
  const { dir, path, target, options } = await backedUp(t);
  for (const suffix of ['', '-wal']) {
    assert.throws(() => restoreSnapshot(path, target, { ...options, beforeActivate: () => writeFileSync(target + suffix, 'other operator') }), { code: 'TARGET_EXISTS' });
    assert.equal(readFileSync(target + suffix, 'utf8'), 'other operator');
    assert.equal(readdirSync(dir).some(name => name.startsWith('.axal-verified-')), false);
    rmSync(target + suffix);
  }
  assert.equal(restoreSnapshot(path, target, options).restoredRecords, 1);
});

test('a restore needs the approved digest, the right project and a current revocation list', async (t) => {
  const { path, target, options, manifest } = await backedUp(t);
  const run = (over: object) => () => restoreSnapshot(path, target, { ...options, ...over });
  assert.throws(run({ approvedDigest: digestOf('another') }), { code: 'NOT_APPROVED' });
  assert.throws(run({ project: 'another-project' }), { code: 'PROJECT_MISMATCH' });
  assert.throws(run({ revocations: undefined }), { code: 'REVOCATIONS_REQUIRED' });
  assert.throws(run({ revocations: { ...options.revocations, project: 'another-project' } }), { code: 'REVOCATIONS_REQUIRED' });
  assert.throws(run({ revocations: { ...options.revocations, asOf: '2000-01-01T00:00:00.000Z' } }), { code: 'REVOCATIONS_STALE' });
  assert.throws(run({ revocations: { ...options.revocations, asOf: '2099-01-01T00:00:00.000Z' } }), { code: 'REVOCATIONS_STALE' });
  const edited = { ...manifest, records: 99 };
  writeFileSync(join(path, 'manifest.json'), JSON.stringify(edited));
  assert.throws(run({}), { code: 'BACKUP_CORRUPT' });
  writeFileSync(join(path, 'manifest.json'), JSON.stringify({ ...edited, files: [{ ...manifest.files[0], name: '../state.sqlite' }] }));
  assert.throws(run({}), { code: 'BACKUP_CORRUPT' });
  assert.equal(existsSync(target), false);
});

test('a snapshot that was already halted gets a new halt, so an old approval cannot lift it', async (t) => {
  const { dir, h, target, options } = await backedUp(t);
  const old = h.engine.halt({ actorId: 'human:operator-1', reason: 'Before the copy.' });
  const lift = decide(h, old, ['planner.resume']);
  const manifest = await createSnapshot(h.db, join(dir, 'b'), { id: 'halted', project: PROJECT, clock: h.clock });
  h.clock.advance(1);
  const report = restoreSnapshot(join(dir, 'b', 'halted'), target, { ...options, approvedDigest: manifest.digest, revocations: { ...options.revocations, asOf: manifest.createdAt } });
  assert.notEqual(report.haltId, old.id);
  const after = harness({ clock: h.clock }, target);
  assert.equal(after.engine.haltId(), report.haltId);
  assert.equal(after.engine.clearHalt({ requestId: 'x', decision: lift }).ok, false);
  after.db.close();
});

test('revoking on live state cancels open plans for the operator only, and repeats safely', async (t) => {
  const { h, options } = await backedUp(t);
  const plan = approvedPlan(h);
  const revocations = { ...options.revocations, revoked: [sourceRef().id] };
  assert.throws(() => applyRevocations(h.db, { ...options, revocations: { ...revocations, project: 'another-project' } }), { code: 'REVOCATIONS_REQUIRED' });
  assert.deepEqual(applyRevocations(h.db, { ...options, revocations }), { removed: [sourceRef().id], cancelledPlans: [plan.id] });
  assert.equal(h.engine.planState(plan.id), 'refused');
  assert.deepEqual(applyRevocations(h.db, { ...options, revocations }), { removed: [], cancelledPlans: [] });
});

test('a backup at the age limit is kept, and one past it is listed', async (t) => {
  const { dir, h, options } = await backedUp(t);
  const retire = () => snapshotsToRetire(join(dir, 'b'), { project: PROJECT, clock: h.clock, revocations: options.revocations, maxAgeMs: 1000 });
  h.clock.advance(1000);
  assert.deepEqual(retire(), []);
  h.clock.advance(1);
  assert.deepEqual(retire(), [{ id: 'one', reason: 'TOO_OLD' }]);
  assert.deepEqual(snapshotsToRetire(join(dir, 'none'), { project: PROJECT, clock: h.clock, revocations: options.revocations, maxAgeMs: 1 }), []);
});

test('a pin needs a permitted, unrevoked decision for these exact files', () => {
  const h = harness();
  const model = { modelId: 'synthetic-model', revision: 'r1', manifestDigest: digestOf('r1') };
  let measure = (): string | null => model.manifestDigest;
  const pins = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: () => measure() });
  assert.throws(() => pins.current(), { code: 'NO_MODEL' });
  assert.throws(() => pins.rollback('NONE'), { code: 'NO_MODEL' });
  const ok = decide(h, pinSubject(model, PROJECT), ['model.pin']);
  assert.throws(() => { pins.pin(model, decide(h, pinSubject(model, PROJECT), ['plan.run'])); }, { code: 'ACTION_NOT_GRANTED' });
  assert.throws(() => { pins.pin(model, { ...ok, project: 'another-project' }); }, { code: 'DECISION_INVALID' });
  measure = () => { throw new Error('disk'); };
  assert.throws(() => { pins.pin(model, ok); }, { code: 'MODEL_MISSING' });
  measure = () => model.manifestDigest;
  pins.pin(model, ok);
  assert.deepEqual(pins.current(), model);
  h.authority.revoked.add(ok.id);
  assert.throws(() => pins.current(), { code: 'NOT_APPROVED' });
  const strict = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: { mayDecide: () => true, isAuthentic: (d) => d.digest === ok.digest }, measure: () => model.manifestDigest });
  assert.throws(() => { strict.pin(model, decide(h, pinSubject(model, PROJECT), ['model.pin'], { id: ok.id, reasons: [{ code: 'OTHER', message: 'Copied id.' }] })); }, { code: 'NOT_APPROVED' });
});

test('rollback skips the same files under another name and a model whose approval ended', () => {
  const h = harness();
  const pins = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: (p) => p.manifestDigest });
  const add = (revision: string, files: string): string => { const m = { modelId: 'synthetic-model', revision, manifestDigest: digestOf(files) }; const d = decide(h, pinSubject(m, PROJECT), ['model.pin']); pins.pin(m, d); return d.id; };
  add('r1', 'one'); const second = add('r2', 'two'); add('r3', 'three'); add('r4', 'three');
  h.authority.revoked.add(second);
  assert.equal(pins.rollback('REGRESSION').revision, 'r1');
});

test('the operator engine stops work for its own operator and approves nothing', () => {
  const h = harness();
  const { value: plan } = h.engine.propose(request()) as { value: Plan };
  const engine = operatorEngine(h.db, { project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId: 'human:operator-1' });
  assert.equal(engine.authorize({ requestId: 'a', planId: plan.id, decision: decide(h, plan, ['plan.run']) }).ok, false);
  assert.equal(engine.cancel({ requestId: 'b', planId: plan.id, actorId: 'human:somebody-else' }).ok, false);
  assert.equal(engine.cancel({ requestId: 'c', planId: plan.id, actorId: 'human:operator-1' }).ok, true);
});

test('the commands back up, halt, refuse and restore, and print no private path on failure', (t) => {
  const dir = folder(t);
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--dir', dir], { encoding: 'utf8' });
  const json = (...args: string[]): Record<string, unknown> => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) as Record<string, unknown>; };
  assert.equal(run('halt', '--reason', 'x').stderr.trim(), 'STATE_MISSING: there is no state here');
  assert.equal(run('status').status, 1);
  assert.equal(existsSync(join(dir, STATE_FILE)), false);
  assert.equal(run('unknown').status, 2);
  assert.equal(run('toString').status, 2);
  json('init');
  json('halt', '--reason', 'Test.');
  const { digest } = json('backup', '--id', 'first');
  assert.equal(json('verify', '--id', 'first')['digest'], digest);
  assert.equal(run('verify', '--id', '../first').status, 2);
  const list = join(dir, 'revoked.json');
  const restore = ['restore', '--id', 'first', '--approved', String(digest), '--revocations', list];
  assert.match(run(...restore).stderr, /^REVOCATIONS_REQUIRED/);
  writeFileSync(list, JSON.stringify({ project: 'studioos-engineering', asOf: new Date().toISOString(), revoked: [] }));
  assert.match(run(...restore).stderr, /^TARGET_EXISTS/);
  for (const name of readdirSync(dir)) if (name.startsWith(STATE_FILE)) rmSync(join(dir, name));
  assert.equal(json(...restore)['restoredRecords'], 0);
  const status = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'status', '--dir', dir], { encoding: 'utf8' })) as { name: string; state: string }[];
  assert.deepEqual(status.map((c) => c.state), ['ok', 'ok', 'attention', 'ok']);
  assert.equal(run('retire', '--revocations', list).stdout.trim(), '[]');
  writeFileSync(join(dir, STATE_FILE), 'damaged');
  assert.equal(run('status').status, 1);
  assert.equal(readFileSync(join(dir, STATE_FILE), 'utf8'), 'damaged');
});

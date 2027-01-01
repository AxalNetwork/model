/** Offline recovery drills on synthetic data. Each one checks its own result and throws if it is wrong. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { AxalError, deriveId, digestOf, linkTo, ManualClock, nowUtc, openDatabase, type Database, type Decision } from '#shared';
import { claim, POLICY, PROJECT, receipt, sourceRef } from '#test-support/records';
import { AuthorityLedger, EvidenceStore, mirrorPlan, opaqueTaskId, Outbox, publishReceipt, sealMessage, type RemoteConfig } from '../src/coordination/index.ts';
import { BucketDouble, QueueDouble } from '../src/coordination/doubles.ts';
import { applyRevocations, createSnapshot, ModelPins, openState, pinSubject, reconcileHolds, restoreSnapshot, snapshotsToRetire, STATE_FILE, status, upgradeState, type ModelPin, type RestoreReport, type RevocationList, type SnapshotManifest } from '../src/operations/index.ts';
import { runPlan, type Outcome, type Plan, type StepLease } from '../src/planner/index.ts';
import { TASK_ID } from '../security/testing.ts';
import { killedRun } from '../test/integration/first-run-world.ts';
import { paidWorld } from '../test/integration/paid-world.ts';
import { approvedPlan, decide, harness, request, rootTask, SyntheticExecutor, type Harness } from '../src/planner/testing.ts';
import { pilotSupport } from './pilot.ts';

export type Observation = { observed: string; haltMs: number | null; restoreMs: number | null; lostRecords: number | null; remainingRisk: string; detectMs?: number | null; verifyMs?: number | null };
export type Scenario = (dir: string) => Promise<Observation>;

const DAY = 86_400_000;
const SALT = 'synthetic-salt-synthetic-salt-0001';
const code = (work: () => unknown): string => { try { work(); return 'OK'; } catch (e) { return e instanceof AxalError ? e.code : `UNEXPECTED ${String(e)}`; } };
const value = <T>(o: Outcome<T>): T => { if (!o.ok) throw new Error(`${o.code}: ${o.message}`); return o.value; };
const timed = <T>(work: () => T): [T, number] => { const start = performance.now(); const result = work(); return [result, Math.round((performance.now() - start) * 10) / 10]; };
const seen = (observed: string, remainingRisk: string, over: Partial<Observation> = {}): Observation => ({ observed, remainingRisk, haltMs: null, restoreMs: null, lostRecords: null, ...over });
const listOf = (h: Harness, revoked: string[] = []): RevocationList => ({ project: PROJECT, asOf: nowUtc(h.clock), revoked });
const records = (db: Database): number => Number(db.get('SELECT count(*) AS n FROM records')?.['n']);
let requests = 0;
const start = (h: Harness, plan: Plan, index = 0): Outcome<StepLease> => { const s = plan.steps[index]; assert.ok(s); return h.engine.start({ requestId: `drill-${++requests}`, taskId: s.task.id, actorId: s.assignee, ttlMs: 60_000 }); };
/** Runs the reading step, so that the writer is next. Returns the writer's lease and a check of its next write. */
async function writing(h: Harness, plan: Plan): Promise<{ lease: StepLease; write: () => string | null }> {
  await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: `map-${++requests}`, maxSteps: 1 });
  const lease = value(start(h, plan, 1));
  const s = plan.steps[1];
  assert.ok(s);
  const write = (): string | null => h.engine.writeRefusal({ taskId: s.task.id, actorId: s.assignee, fence: lease.fence, path: s.task.writePaths[0] ?? '' });
  assert.equal(write(), null);
  return { lease, write };
}
const restore = (h: Harness, dir: string, manifest: SnapshotManifest, over: Partial<Parameters<typeof restoreSnapshot>[2]> = {}): RestoreReport => restoreSnapshot(join(dir, 'backups', manifest.id), join(dir, 'restored.sqlite'), {
  project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId: 'human:operator-1', approvedDigest: manifest.digest, revocations: listOf(h), ...over,
});
const snapshot = (h: Harness, dir: string, id = 'before'): Promise<SnapshotManifest> => createSnapshot(h.db, join(dir, 'backups'), { id, project: PROJECT, clock: h.clock });
const reopened = (h: Harness, dir: string): Harness => { const db = openDatabase(join(dir, 'restored.sqlite'), { clock: h.clock }); return harness({ db, clock: h.clock }); };
function remote(h: Harness) {
  const rules = { clock: h.clock, policyVersion: POLICY, deciders: h.authority };
  const authority = new AuthorityLedger(openDatabase(':memory:', { clock: h.clock }), PROJECT, rules);
  const config: RemoteConfig = sealMessage('RemoteConfig', { project: PROJECT, id: `art_${'c'.repeat(32)}`, services: ['queue', 'objects'], maxMessagesPerRun: 100, retentionDays: 1 });
  authority.enable(config, decide(h, config, ['coordination.enable']));
  const outbox = new Outbox(h.db, { clock: h.clock, project: PROJECT, approvals: authority, remote: () => authority.remote() });
  return { authority, config, outbox, queue: new QueueDouble(h.clock) };
}
const approvalOf = (h: Harness): Decision => { const d = h.engine.records.listByTask('Decision', deriveId('task', 'decisions'))[0]; assert.ok(d); return d; };

const cleanInstall: Scenario = async (dir) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const clone = join(dir, 'clone');
  const run = (command: string, args: string[], cwd = clone): string => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  run('git', ['clone', '--quiet', '--no-hardlinks', root, clone], dir);
  run('npm', ['ci', '--offline']);
  run('npm', ['run', 'validate']);
  run('npm', ['run', 'ops', '--', 'init']);
  const checks = JSON.parse(run('npm', ['run', '--silent', 'ops', '--', 'status'])) as { state: string }[];
  assert.ok(checks.every((c) => c.state === 'ok'));
  assert.equal(run('git', ['status', '--porcelain']), '');
  return seen('Installed from the npm cache, schemas valid, status ok, working tree clean', 'A machine without this npm cache needs the network once');
};

const emergencyStop: Scenario = async (dir) => {
  const h = harness({}, join(dir, STATE_FILE));
  const plan = approvedPlan(h);
  const old = approvalOf(h);
  const { write } = await writing(h, plan);
  const r = remote(h);
  const [halt, haltMs] = timed(() => { r.authority.stop('EMERGENCY'); return h.engine.halt({ actorId: 'human:operator-1', reason: 'Drill.' }); });
  assert.notEqual(write(), null);
  assert.equal((await r.outbox.dispatch(r.queue)).stopped, 'REMOTE_DISABLED');
  h.clock.advance(1);
  assert.equal(start(h, plan, 1).ok, false);
  value(h.engine.clearHalt({ requestId: 'lift', decision: decide(h, halt, ['planner.resume']) }));
  const again = h.engine.authorize({ requestId: 'again', planId: plan.id, decision: old });
  assert.equal(again.ok ? 'OK' : again.code, 'REAUTHORIZATION_REQUIRED');
  assert.equal(h.engine.status(plan.id)[1]?.state, 'unknown');
  return seen('Write refused, sending off, earlier approval refused, the writer needs reconciliation', 'A process that ignores its lease is only stopped by the sandbox (#16)', { haltMs, lostRecords: 0 });
};

const toolRevocation: Scenario = async () => {
  const h = harness();
  const plan = approvedPlan(h);
  const { write } = await writing(h, plan);
  h.authority.revoked.add(approvalOf(h).id);
  assert.equal(write(), 'NOT_AUTHENTIC');
  const other = harness();
  const second = approvedPlan(other);
  other.authority.revoked.add(approvalOf(other).id);
  assert.equal(start(other, second).ok, false);
  return seen('Next write NOT_AUTHENTIC, next start refused', 'The real authority and tool broker (#4, #13) are not connected yet');
};

const oldLease: Scenario = async (dir) => {
  const h = harness({}, join(dir, STATE_FILE));
  const plan = approvedPlan(h);
  const before = await writing(h, plan);
  const manifest = await snapshot(h, dir);
  // After the snapshot: a resource it never saw, and many grants on one it did.
  const later = h.engine.leases.acquire('tree:new', 'agent:writer-1', 1000);
  let last = before.lease.fence;
  for (let i = 0; i < 50; i += 1) { h.engine.leases.revoke(before.lease.resource); last = h.engine.leases.acquire(before.lease.resource, 'agent:writer-1', 1000).fence; }
  const [, restoreMs] = timed(() => restore(h, dir, manifest));
  const after = reopened(h, dir);
  const leases = after.engine.leases;
  for (const fence of [before.lease.fence, last]) assert.equal(leases.refusal(before.lease.resource, 'agent:writer-1', fence), 'STALE_FENCE');
  assert.equal(leases.refusal('tree:new', 'agent:writer-1', later.fence), 'STALE_FENCE');
  const fresh = [leases.acquire('tree:new', 'agent:writer-1', 1000).fence, leases.acquire(before.lease.resource, 'agent:writer-1', 1000).fence];
  assert.ok(fresh.every((f) => f > last && Number.isSafeInteger(f)));
  after.db.close(); h.db.close();
  return seen('All earlier leases STALE_FENCE, new numbers are higher than every old one', 'Needs a clock that is not behind the old machine', { restoreMs, lostRecords: 0 });
};

const missingBackup: Scenario = async (dir) => {
  const h = harness();
  const ghost = { id: 'gone', digest: digestOf('gone') } as SnapshotManifest;
  assert.equal(code(() => restore(h, dir, ghost)), 'BACKUP_MISSING');
  assert.equal(existsSync(join(dir, 'restored.sqlite')), false);
  assert.equal(code(() => openState(join(dir, 'restored.sqlite'), h.clock)), 'STATE_MISSING');
  const empty = harness({}, join(dir, STATE_FILE));
  assert.deepEqual(empty.engine.planIds(), []);
  empty.db.close();
  return seen('BACKUP_MISSING, nothing created, new state starts empty', 'Every record is lost: plans, decisions, receipts. Indexes and mirrors can be rebuilt');
};

const interruptedRestore: Scenario = async (dir) => {
  const live = join(dir, STATE_FILE), h = harness({}, live);
  approvedPlan(h);
  const count = records(h.db);
  const manifest = await snapshot(h, dir);
  assert.throws(() => restore(h, dir, manifest, { beforeActivate: () => { throw new Error('power lost'); } }), /power lost/);
  assert.equal(existsSync(join(dir, 'restored.sqlite')), false);
  const [report, restoreMs] = timed(() => restore(h, dir, manifest));
  assert.equal(report.restoredRecords, count);
  assert.equal(code(() => restore(h, dir, manifest)), 'TARGET_EXISTS');
  try {
    h.db.transaction(() => {
      h.db.run("DELETE FROM schema_migrations WHERE module = 'planner' AND id = 3");
      h.db.run('ALTER TABLE planner_steps DROP COLUMN decision_id');
      h.db.run('ALTER TABLE planner_plans DROP COLUMN erased');
    });
    await snapshot(h, dir, 'before-upgrade');
    const note = sourceRef({ id: deriveId('src', 'after-upgrade-backup') });
    h.engine.records.put(note);
    const upgrade = (id: string) => upgradeState(live, join(dir, 'backups', id), { project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId: 'human:operator-1' });
    assert.equal(code(() => upgrade('before-upgrade')), 'BACKUP_STALE');
    assert.equal(status(live, { clock: h.clock, nodeVersion: process.version })[2]?.code, 'MIGRATION_REQUIRED');
    await snapshot(h, dir, 'current-state');
    assert.equal(upgrade('current-state').after, 'current');
    assert.deepEqual(h.engine.records.get('SourceRef', note.id), note);
  } finally { h.db.close(); }
  return seen('An interruption activated nothing, a retry restored every record, then a stale backup blocked upgrade until a fresh copy was available.', 'The restore interruption uses an exception. The upgrade regression tests also terminate a writer process.', { restoreMs, lostRecords: count - report.restoredRecords });
};

const revokedSource: Scenario = async (dir) => {
  const h = harness({}, join(dir, STATE_FILE));
  const secret = 'SYNTHETIC-REVOKED-STATEMENT';
  const source = sourceRef();
  const direct = claim({ statement: `${secret} one.` });
  const indirect = claim({ id: deriveId('clm', 'indirect'), statement: `${secret} two.`, links: [linkTo('supports', direct)] });
  const other = sourceRef({ id: deriveId('src', 'other') });
  const kept = claim({ id: deriveId('clm', 'kept'), links: [linkTo('supports', other)] });
  const open = approvedPlan(h);
  const safe = h.engine.propose({ ...request(rootTask('safe')), sources: [other] });
  assert.ok(safe.ok);
  for (const record of [source, direct, indirect, other, kept]) h.engine.records.put(record);
  const manifest = await snapshot(h, dir);
  h.clock.advance(1000);
  const [report, restoreMs] = timed(() => restore(h, dir, manifest, { revocations: listOf(h, [source.id]) }));
  assert.deepEqual(report.removed, [source.id, direct.id, indirect.id].sort());
  assert.deepEqual(report.cancelledPlans, [open.id]);
  assert.equal(readFileSync(join(dir, 'restored.sqlite')).includes(secret), false);
  const after = reopened(h, dir);
  assert.ok(after.engine.records.get('Claim', kept.id));
  assert.equal(after.engine.planState(open.id), 'refused');
  assert.equal(after.engine.planState(safe.value.id), 'proposed');
  after.db.close();
  // The same list on the live state, while it stays open.
  const live = applyRevocations(h.db, { project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId: 'human:operator-1', revocations: listOf(h, [source.id]) });
  assert.deepEqual([live.removed, live.cancelledPlans], [report.removed, report.cancelledPlans]);
  for (const name of readdirSync(dir)) if (name.startsWith(STATE_FILE)) assert.equal(readFileSync(join(dir, name)).includes(secret), false, name);
  assert.equal(code(() => restoreSnapshot(join(dir, 'backups', 'before'), join(dir, 'x.sqlite'), { project: PROJECT, policyVersion: POLICY, clock: h.clock, actorId: 'human:operator-1', approvedDigest: manifest.digest, revocations: { ...listOf(h), asOf: '2026-12-01T00:00:00.000Z' } })), 'REVOCATIONS_STALE');
  h.db.close();
  return seen('Source and 2 dependent claims removed, 0 revoked records and no revoked text left, 1 plan cancelled', 'Task and review text is kept for audit and could paraphrase a source. The old backup still holds it until deleted', { restoreMs, lostRecords: 0 });
};

const corruptedState: Scenario = async (dir) => {
  const path = join(dir, STATE_FILE);
  const h = harness({}, path);
  approvedPlan(h);
  const manifest = await snapshot(h, dir);
  approvedPlan(h, rootTask('after-the-snapshot'));
  const count = records(h.db);
  h.db.close();
  const bytes = readFileSync(path);
  bytes.fill(0xff, 4096, Math.min(bytes.length, 40_960));
  writeFileSync(path, bytes);
  const checks = status(path, { clock: h.clock, nodeVersion: process.version });
  assert.equal(checks.find((c) => c.name === 'state')?.state, 'failed');
  renameSync(path, `${path}.damaged`);
  const [report, restoreMs] = timed(() => restore(h, dir, manifest));
  const after = reopened(h, dir);
  assert.deepEqual(after.db.integrityProblems(), []);
  assert.equal(after.engine.haltId(), report.haltId);
  const back = records(after.db);
  after.db.close();
  const changed = readFileSync(join(dir, 'backups', 'before', STATE_FILE));
  changed[5000] = (changed[5000] ?? 0) ^ 1;
  writeFileSync(join(dir, 'backups', 'before', STATE_FILE), changed);
  renameSync(join(dir, 'restored.sqlite'), join(dir, 'done.sqlite'));
  assert.equal(code(() => restore(h, dir, manifest)), 'BACKUP_CORRUPT');
  return seen(`Damage detected, restored halted, ${count - back} records newer than the snapshot lost. A damaged backup is refused`, 'Everything after the last snapshot is lost, so backup frequency sets the loss', { restoreMs, lostRecords: count - back });
};

/** Stands in for the real index (#8, #9): derived from permitted records, with its own digest. */
const buildIndex = (h: Harness, revoked: string[]): { entries: string[]; digest: string } => {
  const entries = h.db.all("SELECT id, digest FROM records WHERE kind = 'SourceRef' ORDER BY id").filter((r) => !revoked.includes(String(r['id']))).map((r) => `${String(r['id'])} ${String(r['digest'])}`);
  return { entries, digest: digestOf(entries) };
};
const corruptedIndex: Scenario = async (dir) => {
  const h = harness();
  for (const n of ['a', 'b', 'c']) h.engine.records.put(sourceRef({ id: deriveId('src', n) }));
  const path = join(dir, 'index.json');
  const load = (): { entries: string[]; digest: string } => { const i = JSON.parse(readFileSync(path, 'utf8')) as { entries: string[]; digest: string }; if (digestOf(i.entries) !== i.digest) throw new AxalError('INDEX_CORRUPT', 'rebuild the index'); return i; };
  const good = buildIndex(h, []);
  writeFileSync(path, JSON.stringify(good));
  assert.equal(load().digest, good.digest);
  writeFileSync(path, JSON.stringify(good).replace(good.entries[1] ?? '', 'changed'));
  assert.equal(code(load), 'INDEX_CORRUPT');
  const [, restoreMs] = timed(() => writeFileSync(path, JSON.stringify(buildIndex(h, []))));
  assert.equal(load().digest, good.digest);
  const gone = deriveId('src', 'b');
  writeFileSync(path, JSON.stringify(buildIndex(h, [gone])));
  assert.equal(load().entries.some((e) => e.startsWith(gone)), false);
  return seen('INDEX_CORRUPT, the rebuild has the same digest, the revoked source is absent', 'Uses a synthetic index. Repeat with the real one (#8, #9)', { restoreMs, lostRecords: 0 });
};

const staleModel: Scenario = async () => {
  const h = harness();
  const disk = new Map<string, string>();
  const pins = new ModelPins(h.db, { clock: h.clock, project: PROJECT, policyVersion: POLICY, deciders: h.authority, measure: (p) => disk.get(p.revision) ?? null });
  const model = (revision: string): ModelPin => ({ modelId: 'synthetic-model', revision, manifestDigest: digestOf(revision) });
  const approve = (p: ModelPin, over = {}): Decision => decide(h, pinSubject(p, PROJECT), ['model.pin'], over);
  for (const r of ['r1', 'r2', 'r3']) { disk.set(r, digestOf(r)); pins.pin(model(r), approve(model(r))); }
  assert.equal(code(() => pins.pin(model('r4'), approve(model('r4')))), 'MODEL_MISSING');
  assert.equal(code(() => pins.pin(model('r2'), approve(model('r1')))), 'SCOPE_MISMATCH');
  disk.set('r3', digestOf('changed'));
  assert.equal(code(() => pins.current()), 'MODEL_CHANGED');
  disk.delete('r2');
  assert.equal(pins.rollback('REGRESSION').revision, 'r1');
  assert.equal(pins.current().revision, 'r1');
  assert.equal(code(() => pins.pin(model('r3'), approve(model('r3')))), 'MODEL_CHANGED');
  h.clock.advance(8 * DAY);
  assert.equal(code(() => pins.current()), 'EXPIRED');
  assert.equal(code(() => pins.rollback('REGRESSION')), 'NO_ROLLBACK_TARGET');
  assert.equal(code(() => pins.current()), 'NO_MODEL');
  return seen('Changed model refused, rollback skipped a missing one, expired approval refused, no model left in service when none qualified', 'Synthetic files. No real weights or serving process (#11, #24)');
};

const noNetwork: Scenario = async (dir) => {
  const h = harness({}, join(dir, STATE_FILE));
  approvedPlan(h);
  const before = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('no network'); };
  try {
    const manifest = await snapshot(h, dir);
    const [, haltMs] = timed(() => h.engine.halt({ actorId: 'human:operator-1', reason: 'Drill.' }));
    const [, restoreMs] = timed(() => restore(h, dir, manifest));
    assert.equal(calls, 0);
    h.db.close();
    return seen('Snapshot, halt and restore finished, 0 network calls', 'The whole suite also runs in a network namespace with no interface', { haltMs, restoreMs, lostRecords: 0 });
  } finally { globalThis.fetch = before; }
};

const notifications: Scenario = async () => {
  const h = harness();
  const r = remote(h);
  r.queue.down = true;
  const plan = approvedPlan(h);
  const approval = approvalOf(h);
  r.authority.recordApproval(approval, plan, 'plan.run');
  await runPlan(h.engine, plan.id, new SyntheticExecutor(h, plan), { ttlMs: 60_000, runId: 'offline' });
  assert.equal(h.engine.planState(plan.id), 'complete');
  mirrorPlan(h.engine, r.outbox, plan.id, { clock: h.clock, salt: SALT, ttlMs: DAY, approval });
  assert.equal((await r.outbox.dispatch(r.queue)).stopped, 'UNAVAILABLE');
  const waiting = r.outbox.events().length;
  const [, haltMs] = timed(() => h.engine.halt({ actorId: 'human:operator-1', reason: 'Drill.' }));
  assert.ok(h.engine.haltId());
  r.queue.down = false;
  h.clock.advance(5000);
  assert.equal((await r.outbox.dispatch(r.queue)).sent, waiting);
  return seen(`Plan completed, halt worked, ${waiting} reports waited and were then sent`, 'Nobody is told while the remote side is down. A person must look at the status command', { haltMs, lostRecords: 0 });
};

const costs: Scenario = async () => {
  const h = harness();
  const plan = approvedPlan(h);
  const lease = value(start(h, plan));
  h.clock.advance(61_000);
  h.engine.recover();
  const row = h.db.get('SELECT spent_cost FROM planner_steps WHERE task_id = ?', [plan.steps[0]?.task.id ?? '']);
  assert.equal(Number(row?.['spent_cost']), lease.budget.costMicros);
  assert.ok(lease.budget.costMicros > 0);
  return seen('The full budget of the attempt counted as spent', 'Only the count of the planner. The drill interrupted-call uses the real ledger', { lostRecords: 0 });
};

/** A second process pays for a tool call and is killed after the authorization, before the tool, and during the tool. */
const interruptedCall: Scenario = async (dir) => {
  const child = fileURLToPath(new URL('../test/integration/crash-child.ts', import.meta.url));
  const held: number[] = [];
  let restoreMs = 0;
  for (const point of ['authorized', 'listing', 'sent'] as const) {
    const path = join(dir, `${point}.sqlite`);
    assert.equal(spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', child, path, point, 'test.request_run'], { timeout: 30_000 }).signal, 'SIGKILL');
    const { t, ledger } = paidWorld((clock) => openDatabase(path, { clock }), new ManualClock('2026-12-24T12:00:00.000Z'));
    const { db, clock, engine } = t.world;
    const [, ms] = timed(() => { t.broker.recover(); return reconcileHolds({ db, clock, ledger, engine, broker: t.broker }); });
    restoreMs = Math.max(restoreMs, ms);
    held.push(ledger.account(TASK_ID).reserved.costMicros);
    clock.advance(1);
    const again = await t.broker.call(t.call('test.request_run', { key: 'crash:0001' }));
    assert.equal(again.ok ? 'OK' : again.code, point === 'sent' ? 'RECONCILIATION_REQUIRED' : 'OK');
    db.close();
  }
  assert.deepEqual(held, [0, 0, 5]);
  return seen('Money for a call that was not sent came back, a call that may have happened stayed held and did not run again', 'A person must find out what the server did and charged', { restoreMs, lostRecords: 0 });
};

const quarantine: Scenario = async () => {
  const h = harness();
  const r = remote(h);
  const bucket = new BucketDouble(h.clock);
  const store = new EvidenceStore(openDatabase(':memory:', { clock: h.clock }), bucket, { clock: h.clock, project: PROJECT, remote: () => r.authority.remote() });
  const published = (n: string) => publishReceipt(receipt({ id: deriveId('rcp', n) }), opaqueTaskId(SALT, 'task_00000001'));
  const bad = await store.put(published('bad'));
  const old = await store.put(published('old'));
  const read = async (key: string): Promise<string> => store.get(key).then(() => 'OK', (e: unknown) => (e instanceof AxalError ? e.code : String(e)));
  (bucket.objects.get(bad) as { bytes: Uint8Array }).bytes = Buffer.from('changed');
  assert.deepEqual([await read(bad), await read(bad), await read(old)], ['DIGEST_MISMATCH', 'QUARANTINED', 'OK']);
  h.clock.advance(DAY);
  assert.equal(await read(old), 'EXPIRED');
  await store.sweep();
  assert.equal(bucket.objects.size, 0);
  return seen('Changed receipt quarantined, expired receipt unreadable and then deleted', 'The bucket is an offline stand-in', { lostRecords: 0 });
};

const backupRetention: Scenario = async (dir) => {
  const h = harness({}, join(dir, STATE_FILE));
  h.engine.records.put(sourceRef());
  await snapshot(h, dir, 'a-revoked');
  h.engine.records.purge(sourceRef().id);
  await snapshot(h, dir, 'b-old');
  h.clock.advance(31 * DAY);
  const current = await snapshot(h, dir, 'c-current');
  await snapshot(h, dir, 'd-damaged');
  writeFileSync(join(dir, 'backups', 'd-damaged', STATE_FILE), 'damaged');
  const found = snapshotsToRetire(join(dir, 'backups'), { project: PROJECT, clock: h.clock, revocations: listOf(h, [sourceRef().id]), maxAgeMs: 30 * DAY });
  assert.deepEqual(found, [{ id: 'a-revoked', reason: 'HOLDS_REVOKED' }, { id: 'b-old', reason: 'TOO_OLD' }, { id: 'd-damaged', reason: 'UNREADABLE' }]);
  for (const { id } of found) rmSync(join(dir, 'backups', id), { recursive: true });
  assert.deepEqual(readdirSync(join(dir, 'backups')), ['c-current']);
  assert.equal(restore(h, dir, current).restoredRecords, 0);
  h.db.close();
  return seen('3 of 4 backups listed with a reason and deleted by hand, the last one restores', 'A person deletes them. Copies made outside the backup folder are not found', { lostRecords: 0 });
};

/** #214. The model is a script that never answers, and its program is killed with SIGKILL. */
const interruptedModelRun: Scenario = async () => {
  const { f, at } = await killedRun(), refusal = async (work: Promise<unknown>): Promise<string> => work.then(() => 'OK', (e: unknown) => (e instanceof AxalError ? e.code : 'UNEXPECTED'));
  try {
    const open = <T>(use: (h: ReturnType<typeof f.host>) => T | Promise<T>): Promise<T> => f.with(use, { home: at.home });
    const signed = await open((h) => h.recover()); assert.ok(signed);
    const { state, code: why, counts } = signed.receipt;
    assert.deepEqual([state, why, counts.planned, counts.lost, counts.notRun], ['broken', 'RUN_INTERRUPTED', 3, 1, 2]);
    assert.equal(await open((h) => h.recover()), null, 'one receipt and no second one');
    const [left] = await open((h) => h.loaded()); assert.ok(left);
    assert.equal(await refusal(open((h) => h.run('candidate'))), 'MODEL_BUSY');
    await open((h) => h.runtimeEnded(left.id, 'human:observer-1'));
    assert.equal(await refusal(open((h) => h.run('candidate'))), 'APPROVAL_SPENT');
    return seen('One signed receipt. One question unknown, two not asked. The memory was free only after a person confirmed it, and the approval stayed used', 'The model was a script. A real runtime can outlive its program, and a person has to look for it', { lostRecords: 0 });
  } finally { f.end(); rmSync(at.top, { recursive: true, force: true }); }
};

export const SCENARIOS: Readonly<Record<string, Scenario>> = {
  'clean-install': cleanInstall, 'emergency-stop': emergencyStop, 'tool-revocation': toolRevocation, 'old-lease': oldLease, 'missing-backup': missingBackup,
  'interrupted-restore': interruptedRestore, 'revoked-source': revokedSource, 'corrupted-state': corruptedState, 'corrupted-index': corruptedIndex, 'stale-model': staleModel,
  'no-network': noNetwork, 'notifications-unavailable': notifications, 'cost-reconciliation': costs, 'interrupted-call': interruptedCall, 'interrupted-model-run': interruptedModelRun, 'evidence-quarantine': quarantine, 'backup-retention': backupRetention,
  'pilot-support': pilotSupport,
};

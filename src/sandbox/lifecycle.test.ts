/** Ends real jobs in every way they can end. Skipped where isolation cannot be proved, unless AXAL_REQUIRE_SANDBOX=1. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '#shared';
import { limitsOf, ToolchainStore, verifyIsolation } from './index.ts';
import { ControlGroups } from './control-groups.ts';
import { processesOf } from './isolation.ts';
import { FILES, fileDatabase, FIXED, measuredIsolation, SandboxWorld, sandboxSkip, snapshot, temporaryRoot } from './testing.ts';
import { START, World } from '../../security/testing.ts';

const skip = await sandboxSkip();
const { isolation } = await measuredIsolation();
const BUG = FILES['src/add.mjs'] ?? '';
const codeOf = (answer: { ok: boolean; code?: string }): string => (answer.ok ? 'OK' : answer.code ?? '');
const jobs = (w: SandboxWorld): string[] => readdirSync(join(w.root, 'jobs'));
/** Host users that own the folders of running jobs are recorded; nobody may be left with a process afterwards. */
const hostUser = (w: SandboxWorld, id: string): number => Number(w.world.db.get('SELECT host_id FROM sandbox_workspaces WHERE id = ?', [id])?.['host_id'] ?? 0);
const until = async (what: () => boolean): Promise<void> => { for (let i = 0; i < 500 && !what(); i += 1) await new Promise((r) => setTimeout(r, 10)); assert.ok(what(), 'waited too long'); };

test('cancellation and lost authority stop a running job', { skip }, async () => {
  const forever = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); for (;;);";
  const stops: [string, (w: SandboxWorld, abort: AbortController) => void][] = [
    ['CANCELLED', (_, abort) => abort.abort()],
    ['GRANT_REVOKED', (w) => { w.world.revoke({ type: 'grant', id: w.grant('agent:writer-1').id }); }],
    ['PROJECT_HALTED', (w) => { w.world.revoke({ type: 'project', id: w.world.engine.project }); }],
    ['FENCE_STALE', (w) => { w.world.fence.current = null; }],
    ['WORKSPACE_EXPIRED', (w) => { w.world.clock.advance(600_000); }],
  ];
  await Promise.all(stops.map(async ([code, stop]) => {
    const w = await SandboxWorld.isolated();
    const abort = new AbortController();
    const job = w.job(forever, {}, abort.signal);
    await until(() => w.executor.open().some((id) => hostUser(w, id) > 0 && processesOf(hostUser(w, id)).length >= 2));
    const user = hostUser(w, w.executor.open()[0] ?? '');
    stop(w, abort);
    const { id, answer } = await job;
    assert.equal(codeOf(answer), code);
    assert.ok(!answer.ok && answer.run === null);
    assert.deepEqual(processesOf(user), []);
    assert.deepEqual(await w.executor.destroy(id), { closed: true });
  }));
});

test('one command at a time, and no write while it runs', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const id = await w.opened({}, snapshot({ ...FILES, 'slow.test.mjs': 'await new Promise((r) => setTimeout(r, 1200));' }));
  const slow = w.run(id, { files: ['slow.test.mjs'] });
  await until(() => hostUser(w, id) > 0);
  assert.equal(codeOf(await w.run(id)), 'WORKSPACE_BUSY');
  assert.equal(codeOf(await w.write(id, 'src/add.mjs', FIXED, BUG)), 'WORKSPACE_BUSY');
  assert.throws(() => w.executor.patch(id), { code: 'WORKSPACE_BUSY' });
  assert.equal(codeOf(await slow), 'OK');
  const second = w.run(id, { files: ['slow.test.mjs'] });
  await until(() => hostUser(w, id) > 0);
  assert.deepEqual(await w.executor.destroy(id), { closed: true }); // closing a busy workspace ends its command first
  assert.equal(codeOf(await second), 'CANCELLED');
});

test('a launcher that cannot start is a failure, never a pass', { skip }, async () => {
  const w = await SandboxWorld.isolated({ python: '/nonexistent/python3' });
  const id = await w.opened();
  const answer = await w.run(id);
  assert.equal(codeOf(answer), 'SETUP_FAILED');
  assert.deepEqual(await w.executor.destroy(id), { closed: true });
});

test('after the executor is killed, recovery removes its processes and folders', { skip }, async () => {
  const root = temporaryRoot();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./crash-fixture.ts', import.meta.url)), root], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, TMPDIR: root } });
  const [id, user] = await new Promise<[string, number]>((resolve, reject) => { child.stdout.on('data', (d: Buffer) => resolve(JSON.parse(String(d)) as [string, number])); child.on('exit', () => reject(new Error('the fixture ended early'))); });
  assert.ok(processesOf(user).length >= 2);
  const db = fileDatabase(join(root, 'state.db'), new ManualClock(START));
  const w = await SandboxWorld.isolated({ root, world: new World({ db }) });
  assert.deepEqual(await w.executor.recover(), { closed: [], stuck: [], strayFolders: 0 }); // its owner is alive, so it is left alone
  const ended = new Promise((r) => child.on('close', r));
  child.kill('SIGKILL');
  await ended;
  assert.deepEqual(await w.executor.recover(), { closed: [id], stuck: [], strayFolders: 0 });
  assert.deepEqual(await w.executor.recover(), { closed: [], stuck: [], strayFolders: 0 });
  assert.deepEqual([processesOf(user), jobs(w)], [[], []]);
  assert.deepEqual(ControlGroups.open()?.processes(`user-${user}`), []);
});

test('a failed check, an old proof or a changed toolchain keeps execution off', { skip }, async () => {
  const root = temporaryRoot();
  const clock = new ManualClock(START);
  const broken = await verifyIsolation({ root, clock, toolchain: () => new ToolchainStore(root).build(), python: '/nonexistent/python3' });
  assert.equal(broken.isolation, null);
  const w = await SandboxWorld.isolated();
  const id = await w.opened();
  w.world.clock.advance(3_600_000);
  assert.equal(codeOf(await w.run(id)), 'ISOLATION_UNVERIFIED');

  const own = await verifyIsolation({ root, clock, toolchain: () => new ToolchainStore(root).build() });
  assert.ok(own.isolation);
  const changed = new SandboxWorld({ isolation: own.isolation });
  const second = await changed.opened();
  const node = join(own.isolation.toolchain.path, 'bin/node');
  rmSync(node);
  writeFileSync(node, '#!/bin/false\n', { mode: 0o755 });
  assert.equal(codeOf(await changed.run(second)), 'TOOLCHAIN_CHANGED');
  assert.ok(isolation && !existsSync(join(root, 'created')));
  mkdirSync(join(root, 'closed'), { mode: 0o700 });
  if (process.getuid?.() === 0) assert.equal((await verifyIsolation({ root: join(root, 'closed'), clock, toolchain: () => assert.fail('it must stop earlier') })).isolation, null);
});

test('a workspace that is stuck keeps its host user, so no other job can get it', { skip }, async () => {
  const w = await SandboxWorld.isolated(), id = await w.opened(), groups = ControlGroups.open()!;
  const user = 704_095, name = `user-${user}`, limits = limitsOf();
  assert.ok(groups.create(name, limits));
  // The state after a crash: the row names the user, and a process of that user is left outside the group.
  w.world.db.run("UPDATE sandbox_workspaces SET state = 'running', host_id = ?, owner = 'gone:1:1' WHERE id = ?", [user, id]);
  const left = spawn('sleep', ['60'], { uid: user, gid: user, stdio: 'ignore' }), gone = new Promise((r) => left.on('exit', r));
  try {
    assert.deepEqual((await w.executor.recover()).stuck, [id]);
    assert.equal(groups.create(name, limits), null, 'the user is still reserved');
    left.kill('SIGKILL');
    await gone;
    assert.deepEqual((await w.executor.recover()).closed, [id]);
    assert.ok(groups.create(name, limits), 'now it is free');
  } finally { left.kill('SIGKILL'); await groups.destroy(name); }
});

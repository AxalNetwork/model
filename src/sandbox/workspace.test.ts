/** Everything about workspaces that runs no code. These tests pass on every platform. */
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, sha256, validateRecord } from '#shared';
import { HOUR, SOURCE_SHA, World } from '../../security/testing.ts';
import { ControlGroups } from './control-groups.ts';
import { REPORTER_URL } from './tests.ts';
import { cleanOutput, commandLine, DependencyCache, isWorkspacePath, limitsOf, snapshotOf, type Snapshot } from './index.ts';
import { FILES, FIXED, SandboxWorld, snapshot, temporaryRoot } from './testing.ts';

const BUG = FILES['src/add.mjs'] ?? '';
const codeOf = (answer: { ok: boolean; code?: string }): string => (answer.ok ? 'OK' : answer.code ?? '');
const tree = (w: SandboxWorld, id: string): string => join(w.root, 'jobs', id, 'tree');

test('without a proof of isolation nothing runs, but a patch can still be prepared', async () => {
  const w = new SandboxWorld();
  assert.deepEqual(w.executor.execution, { enabled: false, reason: 'ISOLATION_UNVERIFIED' });
  const id = await w.opened();
  assert.equal(codeOf(await w.run(id)), 'ISOLATION_UNVERIFIED');
  assert.equal(codeOf(await w.write(id, 'src/add.mjs', FIXED, BUG)), 'OK');
  const patch = w.executor.patch(id);
  assert.deepEqual(patch.manifest.files, [{ path: 'src/add.mjs', before: sha256(BUG), after: sha256(FIXED), executable: false }]);
  assert.equal(patch.manifest.sourceSha, SOURCE_SHA);
  assert.equal(patch.digest, digestOf(patch.manifest));
  assert.equal(patch.contents.get('src/add.mjs')?.toString(), FIXED);
});

test('a patch lists new, changed and deleted files, and an undone change leaves no trace', async () => {
  const w = new SandboxWorld();
  const id = await w.opened();
  const empty = w.executor.patch(id).digest;
  await w.write(id, 'src/new.mjs', 'export {};\n', null);
  await w.write(id, 'src/keep.mjs', null, FILES['src/keep.mjs'] ?? '');
  assert.deepEqual(w.executor.patch(id).manifest.files.map((f) => [f.path, f.before === null, f.after === null]), [['src/keep.mjs', false, true], ['src/new.mjs', true, false]]);
  await w.write(id, 'src/new.mjs', null, 'export {};\n');
  await w.write(id, 'src/keep.mjs', FILES['src/keep.mjs'] ?? '', null);
  assert.equal(w.executor.patch(id).digest, empty);
});

test('every operation leaves a valid receipt that the runner signed', async () => {
  const w = new SandboxWorld();
  const made = await w.create();
  assert.ok(made.ok);
  const wrong = await w.write(made.workspaceId, 'src/add.mjs', FIXED, 'another version');
  for (const [signed, status] of [[made.signed, 'succeeded'], [!wrong.ok && wrong.signed, 'failed']] as const) {
    assert.ok(signed);
    assert.deepEqual(validateRecord(signed.receipt, { kind: 'OperationReceipt', project: w.world.engine.project }), { ok: true, record: signed.receipt });
    assert.equal(signed.receipt.status, status);
    assert.equal(w.world.engine.signatureRefusal(signed.attestation, { purpose: 'receipt', digest: signed.receipt.digest, principalId: 'tool:test-runner' }), null);
  }
  assert.ok(!wrong.ok && wrong.code === 'WRITE_CONFLICT');
});

test('writes outside the scope are refused', async () => {
  const w = new SandboxWorld();
  const id = await w.opened({ writePaths: ['src/add.mjs'] });
  assert.equal(codeOf(await w.write(id, 'src/keep.mjs', 'x', FILES['src/keep.mjs'] ?? '')), 'PATH_NOT_GRANTED');
  assert.equal(codeOf(await w.write(id, 'README.md', 'x', null)), 'RESOURCE_NOT_GRANTED');
  for (const path of ['.git/config', 'src/.git/hooks/post-checkout', 'node_modules/a/index.js', '../escape', '/etc/passwd', 'src/../../escape', 'src//a', 'src/\u0000a']) {
    assert.notEqual(codeOf(await w.write(id, path, 'x', null)), 'OK', path);
  }
  assert.deepEqual(w.executor.patch(id).manifest.files, []);
  assert.ok(!existsSync(join(w.root, 'escape')));
});

test('a link planted in the workspace is never followed', async () => {
  const w = new SandboxWorld();
  const outside = temporaryRoot();
  writeFileSync(join(outside, 'sentinel'), 'untouched');
  for (const plant of [
    (t: string) => { rmSync(t, { recursive: true }); symlinkSync(outside, t); },
    (t: string) => { rmSync(join(t, 'src/add.mjs')); symlinkSync(join(outside, 'sentinel'), join(t, 'src/add.mjs')); },
    (t: string) => { rmSync(join(t, 'src'), { recursive: true }); symlinkSync(outside, join(t, 'src')); },
    (t: string) => { rmSync(join(t, 'src/add.mjs')); linkSync(join(outside, 'sentinel'), join(t, 'src/add.mjs')); },
    (t: string) => { writeFileSync(join(t, 'src/extra.mjs'), 'x'); },
  ]) {
    const id = await w.opened();
    plant(tree(w, id));
    assert.match(codeOf(await w.write(id, 'src/add.mjs', FIXED, BUG)), /^(?:SYMLINK_REFUSED|TREE_TAMPERED)$/);
    assert.throws(() => w.executor.patch(id), { code: /^(?:SYMLINK_REFUSED|TREE_TAMPERED)$/ });
    // Cleanup removes the link and leaves what it points to.
    assert.deepEqual(await w.executor.destroy(id), { closed: true });
    assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'untouched');
  }
});

test('one task has one workspace and one writer', async () => {
  const w = new SandboxWorld();
  const [a, b] = await Promise.all([w.create(), w.create()]);
  assert.deepEqual([codeOf(a), codeOf(b)].sort(), ['OK', 'WORKSPACE_BUSY']);
  const id = a.ok ? a.workspaceId : b.ok ? b.workspaceId : '';
  // Two changes based on the same version: the second is told, not merged away.
  const writes = await Promise.all([w.write(id, 'src/add.mjs', FIXED, BUG), w.write(id, 'src/add.mjs', 'export {};\n', BUG)]);
  assert.deepEqual(writes.map(codeOf), ['OK', 'WRITE_CONFLICT']);
});

test('a newer lease closes the older workspace, and the old writer is locked out', async () => {
  const w = new SandboxWorld();
  const old = await w.opened();
  w.world.fence.current = { taskId: w.grant('agent:writer-1').taskId, actorId: 'agent:writer-2', fence: 2 };
  const made = await w.create({}, snapshot(), 'agent:writer-2');
  assert.ok(made.ok);
  assert.ok(!existsSync(join(w.root, 'jobs', old)));
  w.world.fence.current = { ...w.world.fence.current, actorId: 'agent:writer-1', fence: 1 }; // even a broken lease source cannot revive fence 1
  assert.equal(codeOf(await w.write(old, 'src/add.mjs', FIXED, BUG)), 'WORKSPACE_CLOSED');
  assert.equal(codeOf(await w.create()), 'FENCE_STALE');
  assert.equal(codeOf(await w.write(made.workspaceId, 'src/add.mjs', FIXED, BUG)), 'WORKSPACE_UNKNOWN');
});

test('expired and revoked authority closes the workspace', async () => {
  const expired = new SandboxWorld();
  const id = await expired.opened({ ttlMs: 1000 });
  expired.world.clock.advance(1000);
  assert.equal(codeOf(await expired.write(id, 'src/add.mjs', FIXED, BUG)), 'WORKSPACE_EXPIRED');
  assert.deepEqual(readdirSync(join(expired.root, 'jobs')), []);

  const grant = new SandboxWorld();
  const second = await grant.opened();
  grant.world.clock.advance(25 * HOUR);
  assert.equal(codeOf(await grant.write(second, 'src/add.mjs', FIXED, BUG)), 'GRANT_EXPIRED');

  const revoked = new SandboxWorld();
  const third = await revoked.opened();
  revoked.world.revoke({ type: 'grant', id: revoked.grant('agent:writer-1').id });
  assert.equal(codeOf(await revoked.write(third, 'src/add.mjs', FIXED, BUG)), 'GRANT_REVOKED');
});

test('revocation before workspace allocation or a file change leaves no new files', async () => {
  const creating = new SandboxWorld();
  const pending = creating.create();
  creating.world.revoke({ type: 'grant', id: creating.grant('agent:writer-1').id });
  assert.equal(codeOf(await pending), 'GRANT_REVOKED');
  assert.deepEqual(creating.executor.open(), []);
  assert.deepEqual(readdirSync(join(creating.root, 'jobs')), []);

  const writing = new SandboxWorld();
  const id = await writing.opened();
  const change = writing.write(id, 'src/add.mjs', FIXED, BUG);
  writing.world.revoke({ type: 'grant', id: writing.grant('agent:writer-1').id });
  assert.equal(codeOf(await change), 'GRANT_REVOKED');
  assert.equal(readFileSync(join(tree(writing, id), 'src/add.mjs'), 'utf8'), BUG);
  assert.throws(() => writing.executor.patch(id), { code: 'GRANT_REVOKED' });
});

test('a signed request works for its exact intent only, and once', async () => {
  const w = new SandboxWorld();
  const id = await w.opened();
  const intent = { workspaceId: id, path: 'src/add.mjs', contentDigest: sha256(FIXED), executable: false, baseDigest: sha256(BUG) };
  const signed = w.signed('write', intent, 'patch.write', { type: 'path', id: 'src/add.mjs' });
  const call = { signed, workspaceId: id, path: 'src/add.mjs', content: Buffer.from(FIXED), baseDigest: sha256(BUG) };
  assert.equal(codeOf(await w.executor.write({ ...call, content: Buffer.from('swapped') })), 'REQUEST_MISMATCH');
  assert.equal(codeOf(await w.executor.write({ ...call, path: 'src/keep.mjs' })), 'REQUEST_MISMATCH');
  assert.equal(codeOf(await w.executor.write({ ...call, executable: true })), 'REQUEST_MISMATCH');
  assert.equal(codeOf(await w.executor.write(call)), 'OK');
  assert.equal(codeOf(await w.executor.write(call)), 'REQUEST_REPLAYED');
});

test('a snapshot must match its digest and hold only plain paths', async () => {
  const w = new SandboxWorld();
  const file = (path: string) => ({ path, content: Buffer.from('x'), executable: false });
  const bad: [string, Snapshot][] = [
    ['SNAPSHOT_CHANGED', { ...snapshot(), treeDigest: digestOf('other') }], ['SNAPSHOT_INVALID', snapshotOf([])], ['SNAPSHOT_INVALID', snapshotOf([file('../up')])], ['SNAPSHOT_INVALID', snapshotOf([file('.git/config')])],
    ['SNAPSHOT_INVALID', snapshotOf([file('a'), file('A')])], ['SNAPSHOT_INVALID', snapshotOf([file('a'), file('a/b')])], ['STORAGE_LIMIT', snapshotOf([{ ...file('big'), content: Buffer.alloc(limitsOf().storageBytes + 1) }])],
  ];
  for (const [code, s] of bad) assert.equal(codeOf(await w.create({}, s)), code);
  assert.deepEqual(readdirSync(join(w.root, 'jobs')), []);
  assert.deepEqual([w.executor.open(), isWorkspacePath('src/.GIT/x'), isWorkspacePath('src/a.mjs')], [[], false, true]);
});

test('a specification outside its limits is refused', async () => {
  const w = new SandboxWorld();
  for (const spec of [{ ttlMs: 0 }, { ttlMs: 3_600_001 }, { writePaths: ['../'] }, { writePaths: ['.git/'] }, { extra: 1 }]) assert.equal(codeOf(await w.create(spec as never)), 'SPEC_INVALID');
  for (const limits of [{ wallMs: 0 }, { memoryBytes: 1e15 }, { processes: 1.5 }, { unknown: 1 }]) assert.throws(() => limitsOf(limits as never), { code: 'SPEC_INVALID' });
});

test('only listed commands exist and they take files, never options', () => {
  assert.deepEqual(commandLine('node.test', ['a.test.mjs']), ['/toolchain/bin/node', '--test', '--test-reporter=tap', '--test-reporter-destination=stdout', `--test-reporter=${REPORTER_URL}`, '--test-reporter-destination=stderr', '/work/a.test.mjs']);
  for (const id of ['sh', 'node', 'npm.install', 'toString', '__proto__', '']) assert.throws(() => commandLine(id, ['a.test.mjs']), { code: 'COMMAND_UNKNOWN' });
  for (const files of [[], ['--eval=1'], ['../a.test.mjs'], ['/etc/a.test.mjs'], ['a.sh'], ['a.test.mjs; id'], Array.from({ length: 51 }, (_, i) => `${i}.test.mjs`)]) assert.throws(() => commandLine('node.test', files), { code: 'ARGUMENTS_INVALID' });
});

test('dependencies need an approval of their exact content at every use', async () => {
  const files = [{ path: 'left/index.js', content: Buffer.from('module.exports = 1;\n'), executable: false }];
  const w = new SandboxWorld();
  const { world: s, dependencies: cache } = w;
  const digest = DependencyCache.subject(files).digest;
  assert.equal(codeOf(await w.create({ dependencies: digest })), 'DEPENDENCY_MISSING');
  assert.throws(() => cache.admit(files, 'dec_00000000'), { code: 'DEPENDENCY_REVOKED' });
  const approve = (subject = DependencyCache.subject(files), actions = ['dependency.admit']): string => { const d = s.decide(subject, { actions }); assert.ok(s.engine.admitDecision(d.decision, d.attestation).ok); return d.decision.id; };
  assert.throws(() => cache.admit(files, approve(undefined, ['tool.register'])), { code: 'DEPENDENCY_REVOKED' });
  assert.throws(() => cache.admit([{ ...files[0]!, content: Buffer.from('module.exports = 2;\n') }], approve()), { code: 'DEPENDENCY_REVOKED' });
  const decision = approve();
  assert.equal(cache.admit(files, decision), digest);
  const id = await w.opened({ dependencies: digest });
  await w.executor.destroy(id);
  writeFileSync(join(cache.resolve(digest), 'left/index.js'), 'module.exports = 3;\n');
  assert.throws(() => cache.resolve(digest), { code: 'DEPENDENCY_CHANGED' });
  writeFileSync(join(w.root, 'dependencies', digest.slice(7), 'left/index.js'), 'module.exports = 1;\n');
  assert.ok(cache.resolve(digest));
  s.revoke({ type: 'decision', id: decision });
  assert.throws(() => cache.resolve(digest), { code: 'DEPENDENCY_REVOKED' });
});

test('cleanup can be repeated, and recovery removes stray folders', async () => {
  const w = new SandboxWorld();
  const id = await w.opened();
  mkdirSync(join(w.root, 'jobs', 'ws_stray'));
  const [a, b] = await Promise.all([w.executor.destroy(id), w.executor.destroy(id)]);
  assert.deepEqual([a, b, await w.executor.destroy(id), await w.executor.destroy('ws_unknown')], Array(4).fill({ closed: true }));
  assert.deepEqual(await w.executor.recover(), { closed: [], stuck: [], strayFolders: 1 });
  assert.deepEqual(readdirSync(join(w.root, 'jobs')), []);
  assert.throws(() => w.executor.patch(id), { code: 'WORKSPACE_CLOSED' });
});

test('recovery continues an interrupted cleanup and closes expired workspaces', async () => {
  const w = new SandboxWorld();
  const id = await w.opened({ ttlMs: 1000 });
  assert.deepEqual((await w.executor.recover()).closed, []);
  w.world.db.run("UPDATE sandbox_workspaces SET state = 'closing' WHERE id = ?", [id]);
  assert.deepEqual((await w.executor.recover()).closed, [id]);
  const second = await w.opened({ ttlMs: 1000 });
  w.world.clock.advance(1000);
  assert.deepEqual((await w.executor.recover()).closed, [second]);
});

test('guest output cannot carry terminal control or a secret', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const out = cleanOutput(Buffer.from(`ok\u001b[2J\u202egnp\r\nkey ${token}\nend`), Buffer.from([0xff, 0x41]), false);
  assert.equal(out.stdout, 'ok\ufffd[2J\ufffdgnp\n[line withheld: it looks like a secret]\nend');
  assert.deepEqual([out.withheldLines, out.stderr, out.trust], [1, '\ufffdA', 'untrusted']);
});

test('another principal sees no difference between a missing and a foreign workspace', async () => {
  const w = new SandboxWorld({ world: new World() });
  const id = await w.opened();
  w.world.fence.current = { taskId: w.grant('agent:writer-1').taskId, actorId: 'agent:writer-2', fence: 1 };
  const [foreign, missing] = [await w.write(id, 'src/add.mjs', FIXED, BUG, 'agent:writer-2'), await w.write('ws_missing', 'src/add.mjs', FIXED, BUG, 'agent:writer-2')];
  assert.ok(!foreign.ok && !missing.ok);
  assert.deepEqual([foreign.code, foreign.message], [missing.code, missing.message]);
});

test('control groups version 2 get every limit, and a memory kill spares the launcher that reports it', () => {
  const mount = temporaryRoot(); // plain files stand in for the kernel's, so this shows what is asked for, not that it is enforced
  writeFileSync(join(mount, 'cgroup.controllers'), 'cpu memory pids');
  const groups = ControlGroups.open('axal-test', mount);
  assert.equal(groups?.version, 2);
  const [path = ''] = groups?.create('user-1', limitsOf({ memoryBytes: 128 << 20, processes: 64, cpuPercent: 100 })) ?? [];
  const value = (name: string): string => readFileSync(join(path, name), 'utf8');
  assert.deepEqual([value('memory.max'), value('pids.max'), value('cpu.max')], [String(128 << 20), '64', '100000 100000']);
  assert.ok(!existsSync(join(path, 'memory.oom.group')));
});

test('a file can take the name of a folder that is empty now', async () => {
  const w = new SandboxWorld(), id = await w.opened({}, snapshot({ 'src/a/deep/index.mjs': 'x', 'src/b.mjs': 'y' }));
  assert.ok((await w.write(id, 'src/a/deep/index.mjs', null, 'x')).ok);
  assert.ok((await w.write(id, 'src/a', 'z', null)).ok);
  assert.deepEqual(w.executor.patch(id).manifest.files.map((f) => [f.path, f.before !== null, f.after !== null]), [['src/a', false, true], ['src/a/deep/index.mjs', true, false]]);
});

test('what is stored is what was signed, also when the caller changes its own copy meanwhile', async () => {
  const w = new SandboxWorld(), files = snapshot({ 'src/a.mjs': 'x', 'test/a.test.mjs': 'y' });
  const spec = { writePaths: ['src/'], ttlMs: 600_000, dependencies: null };
  const making = w.executor.create({ signed: w.signed('create', { treeDigest: files.treeDigest, spec }, 'sandbox.create', { type: 'snapshot', id: SOURCE_SHA }), spec, snapshot: files });
  spec.writePaths.push('test/');
  const made = await making;
  assert.ok(made.ok);
  const wider = await w.write(made.workspaceId, 'test/a.test.mjs', 'changed', 'y');
  assert.equal(wider.ok ? 'OK' : wider.code, 'PATH_NOT_GRANTED');
  const content = Buffer.from('one'), path = 'src/a.mjs', baseDigest = sha256('x');
  const writing = w.executor.write({ signed: w.signed('write', { workspaceId: made.workspaceId, path, contentDigest: sha256(content), executable: false, baseDigest }, 'patch.write', { type: 'path', id: path }), workspaceId: made.workspaceId, path, content, baseDigest });
  content.write('two');
  assert.ok((await writing).ok);
  assert.equal(w.executor.patch(made.workspaceId).contents.get(path)?.toString(), 'one');
});

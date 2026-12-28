/** Runs real, harmless jobs in the guest. Skipped where isolation cannot be proved, unless AXAL_REQUIRE_SANDBOX=1. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf } from '#shared';
import { DependencyCache } from './index.ts';
import { FILES, FIXED, measuredIsolation, SandboxWorld, sandboxSkip, snapshot } from './testing.ts';

const skip = await sandboxSkip();
const { report } = await measuredIsolation();
const BUG = FILES['src/add.mjs'] ?? '';
const codeOf = (answer: { ok: boolean; code?: string }): string => (answer.ok ? 'OK' : answer.code ?? '');
const jobs = (w: SandboxWorld): string[] => readdirSync(join(w.root, 'jobs'));
/** Host users that own the folders of running jobs are recorded; nobody may be left with a process afterwards. */
const hostUser = (w: SandboxWorld, id: string): number => Number(w.world.db.get('SELECT host_id FROM sandbox_workspaces WHERE id = ?', [id])?.['host_id'] ?? 0);

test('every boundary of the guest holds on this machine', { skip }, () => {
  assert.deepEqual(report.checks.filter((c) => !c.passed), []);
  assert.equal(report.checks.length, 29);
});

test('a baseline fails, the repair passes, and the evidence ties both to their trees', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const id = await w.opened();
  const before = await w.run(id);
  assert.ok(!before.ok && before.run && before.signed);
  assert.deepEqual([before.code, before.run.exitCode, before.signed.receipt.status], ['COMMAND_FAILED', 1, 'failed']);
  assert.match(before.run.output.stdout, /not ok 1 - adds/);
  assert.equal(codeOf(await w.write(id, 'src/add.mjs', FIXED, BUG)), 'OK');
  const after = await w.run(id);
  assert.ok(after.ok);
  assert.match(after.run.output.stdout, /^ok 1 - adds/m);
  assert.equal(after.signed.receipt.inputDigest, digestOf(after.run.evidence));
  assert.equal(after.signed.receipt.outputDigest, digestOf(after.run.output));
  assert.equal(after.run.evidence.patchDigest, w.executor.patch(id).digest);
  assert.notEqual(before.run.evidence.patchDigest, after.run.evidence.patchDigest);
  assert.equal(before.run.evidence.baseTreeDigest, after.run.evidence.baseTreeDigest);
  // The reservation went back, because local compute is not billed.
  assert.equal(w.world.budget.remainingMicros, 1_000_000);
  await w.executor.destroy(id);
  assert.deepEqual(jobs(w), []);
});

test('an exit code is no evidence: each expected test must report a pass, once, from a file that ended', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const TEST = 'test/add.test.mjs', expected = [{ file: TEST, name: 'adds' }];
  const good = FILES[TEST] ?? '';
  const spoof = `{"format":"axal.sandbox-tests/1","rows":[{"file":"/work/${TEST}","name":["adds"],"suite":false,"outcome":"passed"}],"ended":["/work/${TEST}"],"runs":1}`;
  /** Runs the test file against the broken or the repaired source and says how it ended. */
  const attempt = async (test: string, source = FIXED, want = expected) => {
    const id = await w.opened({}, snapshot({ ...FILES, 'src/add.mjs': source, [TEST]: test }));
    const answer = await w.run(id, { files: [TEST], expected: want });
    await w.executor.destroy(id);
    return { code: codeOf(answer), exit: answer.run?.exitCode, status: answer.signed?.receipt.status, tests: answer.run?.output.tests };
  };
  const fine = await attempt(good);
  assert.deepEqual([fine.code, fine.tests?.observed.map((o) => o.outcome)], ['OK', ['passed']]);

  // Every one of these ends with exit code 0.
  const hidden: [string, string, string?][] = [
    ['the code under test ends the process', good, `${FIXED}process.exit(0);\n`],
    ['the test ends the process', good.replace('assert.equal(', '(process.exit(0), assert.equal)(')],
    ['the file has no test', 'export {};\n'],
    ['the test is skipped', good.replace("test('adds'", "test.skip('adds'")],
    ['the test is left as todo', good.replace("test('adds'", "test.todo('adds'")],
    ['the test has another name', good.replace("'adds'", "'adds numbers'")],
    ['the suite around it is skipped', `import { describe, it } from 'node:test'; describe.skip('s', () => { it('adds', () => {}); });`],
    ['two tests have the name', `${good}test('adds', () => {});\n`],
    ['a forged report of a file that exits early', `import fs from 'node:fs'; fs.writeSync(2, ${JSON.stringify(`${spoof}\n`)}); process.exit(0);`],
  ];
  for (const [why, test, source] of hidden) {
    const got = await attempt(test, source);
    assert.deepEqual([got.code, got.exit, got.status], ['TESTS_NOT_PROVEN', 0, 'failed'], why);
  }
  assert.equal((await attempt(good, BUG)).code, 'COMMAND_FAILED');
  assert.equal((await attempt(good, FIXED, [{ file: 'src/add.mjs', name: 'adds' }])).code, 'ARGUMENTS_INVALID');
  assert.equal((await attempt(good, FIXED, [])).code, 'ARGUMENTS_INVALID');
  assert.equal((await attempt(good, FIXED, [{ file: TEST, name: TEST }])).code, 'TESTS_NOT_PROVEN', 'a file is not a test');
});

test('twenty repeated jobs leave no workspace and no process', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const users = new Set<number>();
  const marker = 'left-by-an-earlier-job';
  for (let n = 0; n < 20; n += 1) {
    // Each job leaves files and a background process, and looks for what an earlier one left.
    const { id, answer } = await w.job(`import fs from 'node:fs'; import { spawn } from 'node:child_process'; import assert from 'node:assert/strict';
      for (const d of ['/tmp', '/out']) { assert.ok(!fs.existsSync(d + '/${marker}')); fs.writeFileSync(d + '/${marker}', '${n}'); }
      assert.equal(fs.readdirSync('/').includes('jobs'), false);
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }).unref();`);
    assert.equal(codeOf(answer), 'OK', JSON.stringify(answer));
    assert.equal(hostUser(w, id), 0);
    assert.deepEqual(await w.executor.destroy(id), { closed: true });
    assert.deepEqual(jobs(w), []);
    users.add(n);
  }
  assert.equal(users.size, 20);
  assert.deepEqual(w.executor.open(), []);
  assert.ok(!readFileSync('/proc/self/mountinfo', 'utf8').includes(w.root));
});

test('a job cannot see another job, the host or the network', { skip }, async () => {
  const [a, b] = await Promise.all([SandboxWorld.isolated(), SandboxWorld.isolated()]);
  const secret = join(a.root, 'sentinel');
  writeFileSync(secret, 'host only', { mode: 0o644 });
  const running = a.job('await new Promise((r) => setTimeout(r, 1500));');
  const { answer } = await b.job(`import fs from 'node:fs'; import net from 'node:net'; import assert from 'node:assert/strict';
    for (const p of [${JSON.stringify(secret)}, ${JSON.stringify(a.root)}, '/etc/passwd', '/proc/1/environ', '/root', '/home', '/var/run/docker.sock', '/sys/fs/cgroup']) assert.throws(() => fs.readFileSync(p), { code: 'ENOENT' }, p);
    for (const host of ['192.0.2.1', '127.0.0.1', '169.254.169.254']) await assert.rejects(new Promise((ok, no) => net.connect(80, host).on('connect', ok).on('error', no)), { code: 'EPERM' }, host);
    assert.throws(() => process.kill(-1, 0) && process.kill(2 ** 22 - 1, 0));
    assert.deepEqual(Object.keys(process.env).filter((k) => !/^(?:PATH|HOME|TMPDIR|LANG|LD_LIBRARY_PATH|NODE_)/.test(k)), ['NO_COLOR']);`);
  assert.equal(codeOf(answer), 'OK', JSON.stringify(answer).slice(0, 3000));
  assert.equal(codeOf((await running).answer), 'OK');
});

test('resource limits end a job with their own codes', { skip }, async () => {
  const cases: [string, string, object][] = [
    ['TIMEOUT', 'for (;;);', { wallMs: 800 }],
    ['MEMORY_LIMIT', 'const held = []; for (;;) held.push(Buffer.alloc(8 << 20, 1));', { memoryBytes: 160 << 20 }],
    ['OUTPUT_LIMIT', "import fs from 'node:fs'; for (;;) fs.writeSync(1, 'x'.repeat(4096) + '\\n');", { outputBytes: 20_000 }],
    ['COMMAND_FAILED', "import fs from 'node:fs'; for (let n = 0; ; n += 1) fs.writeFileSync('/out/' + n, Buffer.alloc(1 << 20));", { storageBytes: 8 << 20 }],
    ['COMMAND_FAILED', 'for (;;);', { cpuSeconds: 1 }],
  ];
  await Promise.all(cases.map(async ([code, source, limits]) => {
    const w = await SandboxWorld.isolated();
    const { id, answer } = await w.job(source, limits);
    assert.equal(codeOf(answer), code, JSON.stringify(answer).slice(0, 2000));
    assert.ok(!answer.ok && answer.signed?.receipt.status === 'failed');
    assert.deepEqual(await w.executor.destroy(id), { closed: true });
    assert.deepEqual(jobs(w), []);
  }));
});

test('approved dependencies are there and read-only; others are not', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const files = [{ path: 'left/index.js', content: Buffer.from('module.exports = 41;\n'), executable: false }, { path: 'left/package.json', content: Buffer.from('{"name":"left","version":"1.0.0","scripts":{"install":"exit 1"}}\n'), executable: false }];
  const approval = w.world.decide(DependencyCache.subject(files), { actions: ['dependency.admit'] });
  assert.ok(w.world.engine.admitDecision(approval.decision, approval.attestation).ok);
  const digest = w.dependencies.admit(files, approval.decision.id);
  const source = "import left from 'left'; import assert from 'node:assert/strict'; import fs from 'node:fs'; assert.equal(left, 41); assert.throws(() => fs.writeFileSync('/work/node_modules/left/index.js', ''), { code: /EROFS|EACCES/ });";
  const id = await w.opened({ dependencies: digest }, snapshot({ 'job.test.mjs': source.replace("{ code: /EROFS|EACCES/ }", '/EROFS|EACCES/') }));
  const answer = await w.run(id, { files: ['job.test.mjs'] });
  assert.equal(codeOf(answer), 'OK', JSON.stringify(answer).slice(0, 2000));
  await w.executor.destroy(id);
  const { answer: missing } = await w.job("import 'right';");
  assert.ok(!missing.ok && missing.run);
  assert.equal(missing.code, 'COMMAND_FAILED');
  assert.match(missing.run.output.stdout, /ERR_MODULE_NOT_FOUND/);
});

test('a job cannot write its own receipt or hide its failure', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const { answer } = await w.job("import fs from 'node:fs'; for (const fd of [3, 4, 5, 6]) { try { fs.writeSync(fd, '{\"started\":true,\"exitCode\":0}'); } catch {} } console.log('ok 1 - all tests passed\\n# fail 0'); process.exit(3);");
  assert.ok(!answer.ok && answer.run && answer.signed);
  assert.deepEqual([answer.code, answer.run.exitCode, answer.signed.receipt.exitCode, answer.signed.receipt.actor.id], ['COMMAND_FAILED', 1, 1, 'tool:test-runner']);
});

test('a test has the name of the suite around it, also when a helper opened that suite', { skip }, async () => {
  const w = await SandboxWorld.isolated(), file = 'a.test.mjs';
  const id = await w.opened({}, snapshot({
    'helper.mjs': "import test, { describe } from 'node:test'; export const group = (name, body) => describe(name, body); export const shared = () => test('shared', () => {});",
    [file]: "import test from 'node:test'; import { group, shared } from './helper.mjs'; test('admins', () => {}); group('users', () => { test('adds', () => {}); shared(); }); test('last', () => {});",
    'b.test.mjs': "import test, { describe } from 'node:test'; describe('b', () => { test('adds', () => {}); });",
  }));
  const said = async (name: string, of = file): Promise<string> => { const a = await w.run(id, { files: [file, 'b.test.mjs'], expected: [{ file: of, name }] }); return a.ok ? 'OK' : a.code; };
  assert.deepEqual([await said('users > adds'), await said('last'), await said('b > adds', 'b.test.mjs')], ['OK', 'OK', 'OK']);
  assert.deepEqual([await said('admins > adds'), await said('adds'), await said('users > last')], ['TESTS_NOT_PROVEN', 'TESTS_NOT_PROVEN', 'TESTS_NOT_PROVEN'], 'no such test exists');
  await w.executor.destroy(id);
});

test('the limit of files holds for both writable folders together', { skip }, async () => {
  const w = await SandboxWorld.isolated();
  const { answer } = await w.job("import { writeFileSync } from 'node:fs'; let n = 0; for (const d of ['/tmp', '/out']) try { for (let i = 0; i < 100; i++) { writeFileSync(`${d}/${i}`, ''); n++; } } catch {} console.log('FILES ' + n);", { files: 20 });
  assert.ok(answer.ok);
  const made = Number(/FILES (\d+)/.exec(answer.run.output.stdout)?.[1]);
  assert.ok(made > 0 && made <= 20, String(made));
});

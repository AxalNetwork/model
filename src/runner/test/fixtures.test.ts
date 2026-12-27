import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf } from '#shared';
import { NamespaceBackend, approvedFixtures, fixtureIds, judgeChange, loadFixture, loadJudgePlan, namespacesPresent, outcomeDigest, probeIsolation, runTrial, type AdmissionPolicy, type ChangeSet, type ExecutionBackend } from '../index.ts';
import { FORGER, changeOf, clock, codes, processBackend, tenant } from './support.ts';

const hasPython = processBackend.environment().tools.python3 !== undefined;
const policy = { approvedSubjects: approvedFixtures(), probe: null, authorizer: null };
/** Why tests of the namespace backend are skipped, or false. With AXAL_REQUIRE_SANDBOX=1 they run and fail instead. */
const noNamespaces = !namespacesPresent() && process.env['AXAL_REQUIRE_SANDBOX'] !== '1' ? 'namespaces are unavailable here' : false;

test('every fixture is approved by digest', () => {
  assert.deepEqual([...fixtureIds().map((id) => loadFixture(id).subject)].sort(), [...policy.approvedSubjects].sort());
});

test('each fixture fails before and passes after, under equal conditions', { concurrency: 3 }, async (t) => {
  await Promise.all(fixtureIds().map((id) => {
    const f = loadFixture(id);
    return t.test(id, { skip: f.meta.runner === 'unittest' && !hasPython && process.env['AXAL_REQUIRE_PYTHON'] !== '1' ? 'no python3 here' : false }, async (t) => {
      const go = (backend: ExecutionBackend) => runTrial(f.case, f.solution, { backend, clock, policy });
      const m = await go(processBackend);
      assert.deepEqual([m.verdict, m.issues], ['repaired', []]);
      assert.ok(m.conditions);
      const oracle = m.steps.filter((s) => s.name === 'oracle');
      assert.deepEqual(oracle.map((s) => [s.phase, s.tests!.failed > 0, s.result.exitCode === 0]), [['before', true, false], ['after', false, true]]);
      assert.deepEqual(oracle[0]!.argv, oracle[1]!.argv);
      await t.test('the isolated replay gives the same result', { skip: noNamespaces }, async () => assert.equal(outcomeDigest(await go(new NamespaceBackend({ clock }))), outcomeDigest(m)));
    });
  }));
});

const mounts = (): string => (existsSync('/proc/self/mounts') ? readFileSync('/proc/self/mounts', 'utf8') : '');

test('probing a backend without isolation changes nothing on the host', async () => {
  const before = mounts();
  const probe = await probeIsolation(processBackend, clock);
  assert.equal(probe.verified, false);
  assert.equal(mounts(), before);
  // Root could mount for real, so the probe must record that check as broken without trying it.
  if (process.getuid?.() === 0) assert.equal(probe.checks.find((c) => c.name === 'the guest cannot mount')?.held, false);
});

test('the namespace backend holds against every probe', { skip: noNamespaces }, async () => {
  const probe = await probeIsolation(new NamespaceBackend({ clock }), clock);
  assert.deepEqual(probe.checks.filter((c) => !c.held), []);
  assert.equal(probe.verified, true);
  // Reported by session 04: root in the namespace left the old chroot this way. The probe has to keep trying it.
  for (const name of ['the guest is not root', 'the guest holds no capability', 'the guest cannot mount', 'the guest cannot enter a new namespace', 'leaving the root through nested chroots fails', 'kernel settings are read-only', 'the guest cannot use kernel keys']) assert.ok(probe.checks.some((c) => c.name === name), name);
});

test('the guest cannot reach a key of the session or of the user that started the runner', { skip: noNamespaces }, () => {
  // Perl opens a new session with a synthetic key, then becomes the runner. The guest is told the number of the user
  // keyring, which it might also guess. Linking that keyring would make its keys readable.
  const [search, add] = process.arch === 'arm64' ? [219, 217] : [250, 248];
  // Error 1 is the refusal of the filter. A key that is merely missing gives another number.
  const guest = `import ctypes, sys
l = ctypes.CDLL(None, use_errno=True)
def call(*a):
    r = l.syscall(*a)
    return r if r >= 0 else 'error %d' % ctypes.get_errno()
print(call(${search}, 10, -3, b'user', b'axal-synthetic', 0), call(${search}, 8, int(sys.argv[1]), -3), call(${add}, b'user', b'x', b'y', 1, -3), call(${add + 1}, b'user', b'axal-synthetic', None, 0), sep=', ')`;
  const script = `
    import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
    const { NamespaceBackend } = await import(${JSON.stringify(new URL('../index.ts', import.meta.url).href)});
    const d = mkdtempSync(join(tmpdir(), 'axal-key-')); mkdirSync(join(d, 't')); mkdirSync(join(d, 'o')); writeFileSync(join(d, 't', 'x.py'), ${JSON.stringify(guest)});
    const r = await new NamespaceBackend({ clock: { nowMs: () => Date.now() } }).run(join(d, 't'), join(d, 'o'), { argv: ['python3', 'x.py', process.env.AXAL_USER_RING], cwd: '', env: {}, timeoutMs: 10000, maxOutputBytes: 9999 });
    rmSync(d, { recursive: true, force: true }); console.log(r.status, r.exitCode, r.tail.trim());`;
  const perl = `syscall(${search}, 1, 0) >= 0 or exit 90; my ($t, $n, $v) = ("user", "axal-synthetic", "synthetic"); syscall(${add}, $t, $n, $v, 9, -3) >= 0 or exit 91; my $ring = syscall(${search}, 0, -4, 1); $ring > 0 or exit 92; $ENV{AXAL_USER_RING} = $ring; exec { $ARGV[0] } @ARGV;`;
  const r = spawnSync('/usr/bin/perl', ['-e', perl, process.execPath, '--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000, cwd: fileURLToPath(new URL('../../..', import.meta.url)) });
  assert.deepEqual([r.status, r.stdout.trim()], [0, 'exited 0 error 1, error 1, error 1, error 1'], r.stderr);
});

// This belongs to `judge.test.ts`. It is here because CI runs this file with AXAL_REQUIRE_SANDBOX=1, so it cannot be skipped there.
test('code that nobody reviewed is judged in a verified sandbox only', { skip: noNamespaces }, async () => {
  let n = 0;
  const backend = new NamespaceBackend({ clock });
  const probe = await probeIsolation(backend, clock);
  assert.ok(probe.verified, JSON.stringify(probe.checks.filter((c) => !c.held)));
  const policy: AdmissionPolicy = { approvedSubjects: new Set(), probe, authorizer: async () => ({ authorized: true, decision: digestOf('synthetic decision') }) };
  const at = (change: ChangeSet, over: Partial<AdmissionPolicy> = {}) => judgeChange(loadJudgePlan('worker-tenant-scope')!, change, { backend, policy: { ...policy, ...over }, clock, nonce: () => `synthetic-nonce-${String(++n).padStart(8, '0')}` });
  const [good, bad, unasked] = [await at(tenant.solution), await at(changeOf(tenant, { 'src/routes/invoices.ts': FORGER })), await at(tenant.solution, { authorizer: null })];
  assert.deepEqual([good.verdict, good.backend.isolation, bad.verdict, unasked.verdict, codes(unasked)], ['repaired', 'namespace', 'not_repaired', 'refused', ['NO_AUTHORIZER']]);
});

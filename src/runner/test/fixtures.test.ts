import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { NamespaceBackend, approvedFixtures, fixtureIds, loadFixture, namespacesPresent, outcomeDigest, probeIsolation, runTrial, type ExecutionBackend } from '../index.ts';
import { clock, processBackend } from './support.ts';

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
  for (const name of ['the guest is not root', 'the guest holds no capability', 'the guest cannot mount', 'the guest cannot enter a new namespace', 'leaving the root through nested chroots fails', 'kernel settings are read-only']) assert.ok(probe.checks.some((c) => c.name === name), name);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { NamespaceBackend, approvedFixtures, fixtureIds, loadFixture, namespacesPresent, outcomeDigest, probeIsolation, runTrial, type ExecutionBackend } from '../index.ts';
import { clock, processBackend } from './support.ts';

const hasPython = processBackend.environment().tools.python3 !== undefined;
const policy = { approvedSubjects: approvedFixtures(), probe: null, authorizer: null };
const isolated = namespacesPresent();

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
      if (!isolated) { t.diagnostic('namespaces are unavailable here; the isolated replay did not run'); return; }
      assert.equal(outcomeDigest(await go(new NamespaceBackend({ clock }))), outcomeDigest(m));
    });
  }));
});

test('the namespace backend holds against every probe, and the plain one does not', async (t) => {
  assert.equal((await probeIsolation(processBackend, clock)).verified, false);
  if (!isolated) { t.diagnostic('namespaces are unavailable here; the probe did not run'); return; }
  const probe = await probeIsolation(new NamespaceBackend({ clock }), clock);
  assert.deepEqual(probe.checks.filter((c) => !c.held), []);
  assert.equal(probe.verified, true);
});

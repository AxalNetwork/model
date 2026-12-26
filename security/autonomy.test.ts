import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { digestOf } from '#shared';
import { autonomyProblems, autonomySubject, loadAutonomyPolicy, loadPolicy, parseAutonomyPolicy, type AutonomyBinding, type AutonomyUse } from './index.ts';
import { HOUR, POLICY, PROJECT, SOURCE_SHA, TASK_ID, World } from './testing.ts';

const policy = loadAutonomyPolicy();
const USE: AutonomyUse = { action: 'autonomy.run', resource: 'indexes/main', environment: 'synthetic', subjectDigest: digestOf('operation'), actorId: 'agent:writer-1', taskId: TASK_ID, sourceSha: SOURCE_SHA, uses: 0 };
function world(over: Partial<AutonomyBinding> = {}, by = 'human:approver-1', action = 'autonomy.run') {
  const w = new World();
  const { uses: _uses, ...same } = USE;
  const binding: AutonomyBinding = { schemaVersion: 'axal.autonomy-binding/1', project: PROJECT, policyVersion: POLICY, autonomyVersion: policy.version, maxUses: 1, notBefore: w.now(), expiresAt: w.now(HOUR), ...same, ...over };
  const { decision, attestation } = w.decide(autonomySubject(binding), { actions: [action], expiresAt: w.now(HOUR) }, by);
  assert.equal(w.engine.admitDecision(decision, attestation).ok, true);
  const problems = (use: Partial<AutonomyUse> = {}, shown: unknown = binding, id = decision.id) => autonomyProblems({ engine: w.engine, policy, clock: w.clock }, { ...USE, ...use }, shown, id);
  return { w, binding, decision, problems };
}
const OFF = ['AUTONOMY_DISABLED'];

test('nothing runs, even with a perfect approval', () => {
  assert.deepEqual(world().problems(), OFF);
  const file = JSON.parse(readFileSync(new URL('./autonomy.v1.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(file['execution'], false);
  for (const over of [{ execution: true }, { schemaVersion: 'axal.autonomy-policy/2' }, { environments: ['production'] }, { resources: ['/'] }, { resources: ['../x/'] }, { actions: [{ action: 'autonomy.deploy', roles: ['approve'], maxMs: 1, maxUses: 1 }] }, { extra: 1 }]) assert.throws(() => parseAutonomyPolicy({ ...file, ...over }), { code: 'POLICY_INVALID' }, JSON.stringify(over));
  // The main policy knows neither the decisions nor a capability of that name.
  const main = loadPolicy();
  assert.deepEqual([main.decisions.filter((d) => d.action.startsWith('autonomy.')), main.isForbidden('autonomy.run'), main.isForbidden('autonomy.activate')], [[], true, true]);
});

test('a policy document cannot change without a new version', () => {
  const { versions } = JSON.parse(readFileSync(new URL('../fixtures/policy/v1/versions.json', import.meta.url), 'utf8')) as { versions: Record<string, string> };
  const main = loadPolicy();
  assert.deepEqual([versions[main.version], versions[policy.version]], [main.digest, digestOf(policy)]);
  assert.equal(new Set(Object.values(versions)).size, Object.keys(versions).length);
});

test('an approval covers one action, resource, environment, subject, actor and time', () => {
  const cases: [string, Partial<AutonomyUse>, string[]][] = [
    ['another action', { action: 'autonomy.activate' }, ['ACTION_MISMATCH', 'APPROVAL_INVALID']], ['another resource', { resource: 'indexes/other' }, ['RESOURCE_MISMATCH']], ['a resource outside the list', { resource: 'src/main' }, ['RESOURCE_MISMATCH', 'RESOURCE_NOT_PERMITTED']],
    ['a real machine', { environment: 'local' }, ['ENVIRONMENT_MISMATCH', 'ENVIRONMENT_NOT_PERMITTED']], ['other content', { subjectDigest: digestOf('changed') }, ['SUBJECT_CHANGED']], ['another agent', { actorId: 'agent:writer-2' }, ['ACTOR_MISMATCH']],
    ['another commit', { sourceSha: 'f'.repeat(40) }, ['TASK_MISMATCH']], ['a second use', { uses: 1 }, ['EXHAUSTED']],
  ];
  for (const [why, use, expected] of cases) assert.deepEqual(world().problems(use).sort(), [...OFF, ...expected].sort(), why);

  const { w, binding, problems } = world();
  assert.deepEqual(problems({ resource: 'indexes/other' }, { ...binding, resource: 'indexes/other' }), [...OFF, 'APPROVAL_INVALID'], 'a binding that was edited after the approval');
  assert.deepEqual(problems({}, { ...binding, extra: 1 }), [...OFF, 'BINDING_INVALID']);
  assert.deepEqual(problems({}, null), [...OFF, 'BINDING_INVALID']);
  assert.deepEqual(problems({}, binding, 'dec_unknown00001'), [...OFF, 'APPROVAL_UNKNOWN']);
  w.clock.advance(HOUR);
  assert.deepEqual(problems(), [...OFF, 'EXPIRED']);
});

test('limits come from the policy, and only an independent person with the right role decides', () => {
  assert.deepEqual(world({ maxUses: 2 }).problems(), [...OFF, 'TOO_MANY_USES']);
  assert.deepEqual(world({ expiresAt: new Date(Date.parse('2026-12-24T12:00:00.000Z') + 25 * HOUR).toISOString() }).problems(), [...OFF, 'TOO_LONG']);
  assert.deepEqual(world({ policyVersion: 'policy-2025.1.0' }).problems(), [...OFF, 'POLICY_CHANGED']);
  assert.deepEqual(world({ autonomyVersion: 'autonomy-2025.1.0' }).problems(), [...OFF, 'POLICY_CHANGED']);
  assert.deepEqual(world({}, 'human:observer-1').problems(), [...OFF, 'DECIDER_NOT_ALLOWED']);
});

test('revoking the decision, its signer, the agent or the project stops the next step, and only new approvals count again', () => {
  const targets = [[{ type: 'decision', id: '' }, 'APPROVAL_REVOKED'], [{ type: 'principal', id: 'human:approver-1' }, 'APPROVAL_REVOKED'], [{ type: 'principal', id: 'agent:writer-1' }, 'PRINCIPAL_REVOKED'], [{ type: 'task', id: TASK_ID }, 'APPROVAL_REVOKED']] as const;
  for (const [target, code] of targets) {
    const { w, decision, problems } = world();
    assert.deepEqual(problems(), OFF);
    assert.equal(w.revoke({ ...target, id: target.id || decision.id } as never, 'human:approver-2').ok, true);
    assert.deepEqual(problems(), [...OFF, code], target.type);
  }
  // The emergency stop needs no permission: an agent may pull it.
  const { w, problems } = world();
  assert.equal(w.revoke({ type: 'project', id: PROJECT }, 'agent:reader-1').ok, true);
  assert.deepEqual(problems(), [...OFF, 'APPROVAL_REVOKED']);
});

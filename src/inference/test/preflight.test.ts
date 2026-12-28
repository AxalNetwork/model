import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { T1 } from '#test-support/records';
import { loadProfiles } from '../../planner/index.ts';
import { ModelRegistry, rehearseMapping, SPECIALTY_RULES, specialtyPreflight, type ModelEntry, type PreflightInput, type Qualification, type Specialty } from '../index.ts';
import { entry, gateway, MACHINE, qualification } from './support.ts';

const clock = new ManualClock(T1);
const venture = loadProfiles().get('venture-workflow-analyst')!;
const VENTURE = 'venture_workflow' as const;
const AT = { project: 'studioos', commit: 'a'.repeat(40) };
function world(over: Partial<PreflightInput> = {}, q: Partial<Qualification> | null = {}, model: Partial<ModelEntry> = {}): PreflightInput {
  const registry = new ModelRegistry(), e = entry('small', model), digest = registry.register(e);
  if (q) registry.qualify(qualification(e, { specialty: VENTURE, ...q }));
  return {
    specialty: VENTURE, profile: venture, taskType: 'question', mapping: { profileId: venture.id, taskType: 'question', taskClass: 'planning', decisionId: 'dec_synthetic1' },
    policy: { decision: 'permit', code: null, revision: 'r1' }, policyRevision: 'r1', ...AT, sources: [{ ...AT, id: 'trace', permitted: true }], model: { id: 'small', digest }, registry, hardwareProfile: MACHINE, ...over,
  };
}
const look = (i: PreflightInput) => specialtyPreflight(i, clock);
const codes = (i: PreflightInput): Record<string, string> => Object.fromEntries(look(i).gates.filter((g) => !g.met).map((g) => [g.gate, g.code!]));

test('today: the profile exists, and six other gates are open', () => {
  const now = look(world({ mapping: null, policy: null, sources: [], model: null, registry: new ModelRegistry() }));
  assert.deepEqual(now.gates.map((g) => [g.gate, g.met, g.code]), [
    ['profile', true, null], ['profile_scope', true, null], ['task', false, 'TASK_UNMAPPED'], ['policy', false, 'POLICY_NOT_ASKED'], ['sources', false, 'SOURCES_MISSING'],
    ['model', false, 'MODEL_MISSING'], ['qualification', false, 'QUALIFICATION_MISSING'], ['route', false, 'ROUTE_DISABLED'],
  ]);
  assert.deepEqual([now.clear, now.grants], [false, 'nothing']);
  assert.match(now.gates[2]!.detail, /planning.*question/);
});

test('with everything else in order, the switched off route alone stops venture work', async () => {
  assert.deepEqual(codes(world()), { route: 'ROUTE_DISABLED' });
  assert.equal(SPECIALTY_RULES[VENTURE].profile, null);
  // The report changes nothing: the gateway still refuses before a model is asked.
  const g = gateway({ models: [{ entry: entry('small'), qualify: { specialty: VENTURE } }] });
  const r = await g.gw.run(g.request({ specialty: VENTURE, taskClass: 'planning', capability: 'reason' }));
  assert.deepEqual([r.status === 'completed' ? 'completed' : r.code, g.model('small').calls, r.reservationId], ['REQUEST_INVALID', 0, null]);
});

test('each gate names its own problem and hides no other', () => {
  const sha = digestOf('other');
  const writer = { ...venture, role: 'write' };
  const cases: [string, PreflightInput, Record<string, string>][] = [
    ['no profile', world({ profile: null }), { profile: 'PROFILE_MISSING', profile_scope: 'PROFILE_MISSING', task: 'PROFILE_MISSING' }],
    ['no reasoner', world({ profile: { ...venture, models: ['deterministic'] } }), { profile_scope: 'PROFILE_INCOMPATIBLE' }],
    ['a profile that writes', world({ profile: writer }), { profile_scope: 'PROFILE_INCOMPATIBLE' }],
    ['write scopes alone', world({ profile: { ...venture, writeScopes: ['src'] } }), { profile_scope: 'PROFILE_INCOMPATIBLE' }],
    ['a task that the profile lacks', world({ taskType: 'change' }), { task: 'TASK_NOT_ALLOWED' }],
    ['nobody mapped the task', world({ mapping: null }), { task: 'TASK_UNMAPPED' }],
    ['the mapping is for another task', world({ taskType: 'research' }), { task: 'TASK_UNMAPPED' }],
    ['the mapping is for another profile', world({ mapping: { profileId: 'coordinator', taskType: 'question', taskClass: 'planning', decisionId: 'dec_1' } }), { task: 'TASK_UNMAPPED' }],
    ['the mapping is for another class', world({ mapping: { profileId: venture.id, taskType: 'question', taskClass: 'triage', decisionId: 'dec_1' } }), { task: 'TASK_UNMAPPED' }],
    ['the mapping has no decision', world({ mapping: { profileId: venture.id, taskType: 'question', taskClass: 'planning', decisionId: '' } }), { task: 'TASK_UNMAPPED' }],
    ['policy denies', world({ policy: { decision: 'deny', code: 'GRANT_REVOKED', revision: 'r1' } }), { policy: 'POLICY_DENIED' }],
    ['old policy', world({ policy: { decision: 'permit', code: null, revision: 'r0' } }), { policy: 'POLICY_CHANGED' }],
    ['a denied source', world({ sources: [{ ...AT, id: 'a', permitted: true }, { ...AT, id: 'b', permitted: false }, { ...AT, id: 'c', permitted: null }] }), { sources: 'SOURCE_DENIED' }],
    ['a source that nobody checked', world({ sources: [{ ...AT, id: 'a', permitted: true }, { ...AT, id: 'c', permitted: null }] }), { sources: 'SOURCE_UNKNOWN' }],
    ['a source of another project', world({ sources: [{ ...AT, id: 'a', permitted: true }, { ...AT, project: 'other', id: 'b', permitted: true }] }), { sources: 'SOURCE_OF_ANOTHER_PROJECT' }],
    ['a source at another commit', world({ sources: [{ ...AT, commit: 'b'.repeat(40), id: 'a', permitted: true }] }), { sources: 'SOURCE_STALE' }],
    ['the mapping names something that is no decision', world({ mapping: { profileId: venture.id, taskType: 'question', taskClass: 'planning', decisionId: 'assumed' } }), { task: 'TASK_UNMAPPED' }],
    ['another model under the same name', world({ model: { id: 'small', digest: sha } }), { model: 'MODEL_CHANGED', qualification: 'QUALIFICATION_OF_ANOTHER_MODEL' }],
    ['an unknown model', world({ model: { id: 'big', digest: sha } }), { model: 'MODEL_MISSING', qualification: 'QUALIFICATION_MISSING' }],
    ['rights that ended', world({}, {}, { license: { ...entry('x').license, expiresAt: T1 } }), { model: 'RIGHTS_MISSING' }],
    ['rights that nobody decided', world({}, {}, { license: { ...entry('x').license, decisionId: null } }), { model: 'RIGHTS_MISSING' }],
    ['a restricted licence', world({}, {}, { license: { ...entry('x').license, commercialUse: 'unknown' } }), { model: 'RIGHTS_MISSING' }],
    ['a licence without evidence', world({}, {}, { license: { ...entry('x').license, evidenceDigest: null } }), { model: 'RIGHTS_MISSING' }],
    ['not measured', world({}, null), { qualification: 'QUALIFICATION_MISSING' }],
    ['measured on general work', world({}, { specialty: undefined } as never), { qualification: 'QUALIFICATION_MISSING' }],
    ['measured on another machine', world({ hardwareProfile: 'other' }), { qualification: 'QUALIFICATION_MISSING' }],
    ['rejected', world({}, { verdict: 'rejected' }), { qualification: 'QUALIFICATION_REJECTED' }],
    ['expired', world({}, { expiresAt: T1 }), { qualification: 'QUALIFICATION_EXPIRED' }],
    ['measured in the future', world({}, { measuredAt: '2027-01-01T00:00:00.000Z' }), { qualification: 'QUALIFICATION_EXPIRED' }],
    ['not reviewed', world({}, { reviewId: null }), { qualification: 'QUALIFICATION_NOT_REVIEWED' }],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(codes(input), { ...want, route: 'ROUTE_DISABLED' }, name);
});

test('work with a route can be clear, which still grants nothing, and a hosted model never is', () => {
  const profile = loadProfiles().get('security-reviewer')!;
  const input = world({ specialty: 'security_review', profile, taskType: 'review', mapping: null }, { specialty: 'security_review', taskClass: 'code_review' });
  const clear = look(input);
  assert.deepEqual([clear.open, clear.clear, clear.grants], [[], true, 'nothing']);
  assert.equal(look(input).digest, clear.digest, 'the same input at the same time gives the same report');
  assert.deepEqual(codes({ ...input, profile: { ...profile, id: 'independent-reviewer' } }), { route: 'ROUTE_OF_ANOTHER_PROFILE' });
  const hosted = world({ specialty: 'security_review', profile, taskType: 'review', mapping: null }, null, { locality: 'hosted', runtime: { name: 'hosted', version: '1' } });
  assert.deepEqual(codes(hosted), { model: 'MODEL_HOSTED', qualification: 'QUALIFICATION_MISSING' });
  const unknown = codes({ ...input, specialty: 'toString' as Specialty });
  assert.deepEqual([unknown['task'], unknown['route']], ['SPECIALTY_UNKNOWN', 'SPECIALTY_UNKNOWN']);
  // Writing code needs a model for code.
  const coder = loadProfiles().get('react-developer')!;
  const react = world({ specialty: 'typescript_react', profile: { ...coder, models: ['local_reasoner'] }, taskType: 'change', mapping: null }, { specialty: 'typescript_react', taskClass: 'code_change' });
  assert.deepEqual(codes(react), { profile_scope: 'PROFILE_INCOMPATIBLE' });
  assert.deepEqual(codes({ ...react, profile: coder }), {});
});

test('assuming that research stands for planning shows what would remain, and decides nothing', async () => {
  const bare = world({ taskType: 'question', mapping: null, policy: null, sources: [], model: null, registry: new ModelRegistry() });
  const r = rehearseMapping(bare, 'research', clock);
  assert.deepEqual([r.open, r.clear, r.grants, r.origin, r.assumed], [['policy', 'sources', 'model', 'qualification', 'route'], false, 'nothing', 'synthetic', { profileId: venture.id, taskType: 'research', taskClass: 'planning', decided: false }]);
  assert.deepEqual([r.today.open.includes('task'), r.today.digest], [true, look(bare).digest], 'the real report is the same as without the assumption');
  // The profile still decides which tasks there are, and nobody widens it here.
  assert.deepEqual(rehearseMapping(bare, 'planning', clock).gates.find((g) => g.gate === 'task')!.code, 'TASK_NOT_ALLOWED');
  // With every gate met by scripts, the route still stops it, and the gateway asks no model.
  const best = rehearseMapping(world({ mapping: null }, { origin: 'synthetic' }, { locality: 'synthetic' }), 'research', clock);
  assert.deepEqual([best.open, best.clear], [['route'], false]);
  assert.throws(() => rehearseMapping(world({}, null, { locality: 'local', runtime: { name: 'mlx-lm', version: '1' }, source: { repository: 'x/y', revision: 'a'.repeat(40), baseRepository: 'x/z', baseRevision: 'b'.repeat(40) } }), 'research', clock), { code: 'REHEARSAL_REFUSED' });
  assert.throws(() => rehearseMapping({ ...bare, profile: null }, 'research', clock), { code: 'REHEARSAL_REFUSED' });
});

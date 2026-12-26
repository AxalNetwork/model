import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { claim, sourceRef, T2 } from '#test-support/records';
import { ancestors, topologicalOrder } from './dag.ts';
import { createPlan, planDigest, type PlanCode, type PlanRequest, type StepProposal } from './plan.ts';
import { decompose } from './decompose.ts';
import { covers, overlaps } from './paths.ts';
import { loadProfiles, parseProfiles } from './profiles.ts';
import { renderPlan } from './render.ts';
import { ASSIGN, PROFILES, request, rootTask, steps, TESTS } from './testing.ts';

const codes = (r: PlanRequest): PlanCode[] => { const p = createPlan(r); return p.ok ? [] : [...new Set(p.issues.map((i) => i.code))]; };
/** Changes one proposed step, and expects exactly these codes. */
const refused = (change: (s: Record<string, StepProposal>) => void, expected: PlanCode[], over: Partial<PlanRequest> = {}): void => {
  const root = over.root ?? rootTask();
  const list = steps(root);
  change(Object.fromEntries(list.map((s) => [s.key, s])));
  assert.deepEqual(codes({ ...request(root), steps: list, ...over }).sort(), [...expected].sort());
};

test('the 15 profiles load, and a role cannot be given powers it should not have', () => {
  assert.equal(PROFILES.size, 15);
  const file = JSON.parse(readFileSync(new URL('../../profiles/profiles.json', import.meta.url), 'utf8')) as { version: string; profiles: Record<string, unknown>[] };
  const change = (id: string, over: object) => ({ ...file, profiles: file.profiles.map((p) => (p['id'] === id ? { ...p, ...over } : p)) });
  for (const bad of [
    change('security-reviewer', { writeScopes: ['frontend/'] }), change('research-librarian', { tools: ['patch.write'] }), change('independent-reviewer', { taskTypes: ['change'] }), change('test-engineer', { outputs: ['review'] }),
    change('coordinator', { grants: ['production'] }), change('coordinator', { id: 'test-engineer' }), change('worker-developer', { writeScopes: [] }), change('coordinator', { models: ['hosted'] }), { ...file, version: '2.0.0' },
    // The venture workflow analyst cannot become a product agent.
    ...[{ role: 'coordinate' }, { role: 'write', taskTypes: ['change'], tools: ['patch.write'], writeScopes: ['frontend/'] }, { tools: ['source.read', 'github.read'] }, { tools: ['d1.query'] }, { tools: ['register.search'] }, { context: ['research_register'] }, { context: ['studioos_source', 'ci_evidence'] }].map((over) => change('venture-workflow-analyst', over)), change('coordinator', { id: 'venture-partner' }),
  ]) assert.throws(() => parseProfiles(bad), { code: 'PROFILE_INVALID' });
  for (const p of PROFILES.values()) for (const path of ['wrangler.toml', '.github/workflows/ci.yml', 'package.json', 'AGENTS.md', 'CLAUDE.md']) assert.ok(!p.writeScopes.some((s) => covers(s, path)), `${p.id} ${path}`);
});

test('ordering is deterministic and names a cycle', () => {
  assert.deepEqual(topologicalOrder(new Map([['c', ['a']], ['b', ['a']], ['a', []]])), { ok: true, order: ['a', 'b', 'c'] });
  assert.deepEqual(topologicalOrder(new Map([['x', ['c']], ['a', ['b']], ['b', ['c']], ['c', ['a']]])), { ok: false, cycle: ['a', 'b', 'c', 'a'] });
  assert.deepEqual([...ancestors(new Map([['c', ['b']], ['b', ['a']], ['a', []]]), 'c')].sort(), ['a', 'b']);
});

test('path grants cover subtrees and exact files only', () => {
  assert.ok(covers('src/', 'src/a.ts') && !covers('src/', 'src2/a.ts') && !covers('src/a.ts', 'src/a.ts.bak') && !covers('src/a', 'src/a/b'));
  assert.ok(overlaps(['a/'], ['a/b.ts']) && overlaps(['a/b.ts'], ['a/']) && !overlaps(['a/b.ts'], ['a/c.ts']));
});

test('an accepted plan has sources, tests, cost, rollback and a distinct reviewer', () => {
  const r = createPlan(request(rootTask(), { claims: [claim(), claim({ id: 'clm_uncertain1', evidenceState: 'inferred', basis: 'model_inference', uncertainty: 'Not read yet.' })] }));
  assert.ok(r.ok);
  const { plan } = r;
  assert.deepEqual(plan.steps.map((s) => s.key), ['map', 'change-worker', 'test-worker', 'review-worker']);
  assert.ok(plan.sources.length && plan.rollback && plan.totals.maxCostMicros <= plan.budget.maxCostMicros);
  const [, writer, , reviewer] = plan.steps;
  assert.notEqual(writer?.assignee, reviewer?.assignee);
  assert.equal(plan.claims.filter((c) => c.uncertain).length, 1);
  assert.equal(planDigest(plan), plan.digest);
  assert.match(renderPlan(plan), new RegExp(plan.digest));
});

test('planning is deterministic, whatever the order of the input or the time of the request', () => {
  const root = rootTask();
  const digests = [request(root), { ...request(root), steps: steps(root).reverse() }, { ...request(root), now: '2026-12-25T00:00:00.000Z' }].map((r) => { const p = createPlan(r); return p.ok ? p.plan.digest : 'refused'; });
  assert.equal(new Set(digests).size, 1);
  assert.notEqual(digests[0], 'refused');
});

test('templates cover every task type and risk', () => {
  for (const taskType of ['question', 'research', 'review', 'diagnosis', 'benchmark'] as const) assert.deepEqual(codes(request(rootTask(taskType, { taskType, writePaths: [] }))), [], taskType);
  const mixed = rootTask('mixed', { riskTier: 'high', writePaths: ['frontend/src/a.jsx', 'cloudflare-worker/sql/migrations/202612240000_1_x.sql', 'cloudflare-worker/src/agents/loop.ts'], budget: { currency: 'USD', maxCostMicros: 0, maxInputTokens: 200000, maxOutputTokens: 60000, maxWallMs: 7200000, maxAttempts: 3 } });
  const p = createPlan(request(mixed));
  assert.ok(p.ok);
  assert.deepEqual(p.plan.steps.filter((s) => s.role === 'write').map((s) => s.task.profile), ['d1-specialist', 'runtime-specialist', 'react-developer']);
  assert.equal(p.plan.steps.filter((s) => s.role === 'review').length, 6);
  const nobody = decompose(rootTask('x', { writePaths: ['wrangler.toml'] }), { profiles: loadProfiles(), assign: ASSIGN, tests: TESTS });
  assert.equal(nobody.ok ? '' : nobody.code, 'NO_WRITER_PROFILE');
});

test('invalid graphs are refused with reasons', () => {
  refused((s) => { s['map']!.dependsOn = ['review-worker']; }, ['CYCLE']);
  refused((s) => { s['change-worker']!.dependsOn = ['map', 'change-worker']; }, ['CYCLE']);
  refused((s) => { s['map']!.dependsOn = ['ghost']; }, ['UNKNOWN_DEPENDENCY']);
  const twice = steps(rootTask());
  assert.deepEqual(codes(request(rootTask(), { steps: [...twice, { ...twice[0]!, budget: { ...twice[0]!.budget, maxCostMicros: 0, maxInputTokens: 0, maxOutputTokens: 0, maxWallMs: 1 } }] })).filter((c) => c !== 'BUDGET_EXCEEDED'), ['DUPLICATE_STEP']);
  assert.deepEqual(codes(request(rootTask(), { limits: { maxSteps: 3 } })), ['TOO_MANY_STEPS']);
  assert.deepEqual(codes(request(rootTask(), { limits: { maxFanOut: 1 } })), ['FAN_OUT_EXCEEDED']);
  assert.deepEqual(codes(request(rootTask('child', { parentTaskId: 'task_parent0001' }))), ['RECURSION_LIMIT']);
  assert.deepEqual(codes(request(rootTask('blocked', { dependsOn: ['task_other00001'] }))), ['ROOT_BLOCKED']);
  assert.deepEqual(codes(request(rootTask(), { now: T2 })), ['DEADLINE_PASSED']);
  assert.deepEqual(codes(request(rootTask(), { steps: [{ key: 'x', run: 'rm -rf /' }] })), ['PROPOSAL_INVALID']);
  assert.deepEqual(codes(request({ ...rootTask(), title: 'edited' })), ['ROOT_INVALID']);
});

test('separation of duties is structural', () => {
  refused((s) => { s['review-worker']!.assignee = ASSIGN.writer; }, ['REVIEWER_IS_AUTHOR']);
  refused((s) => { s['test-worker']!.assignee = ASSIGN.writer; }, ['REVIEWER_IS_AUTHOR']);
  refused((s) => { s['review-worker']!.verifies = 'test-worker'; }, ['INVALID_VERIFICATION', 'MISSING_REVIEW']);
  refused((s) => { s['review-worker']!.dependsOn = ['change-worker']; }, ['INVALID_VERIFICATION']);
  refused((s) => { s['review-worker']!.profile = 'repository-architect'; s['review-worker']!.verifies = null; }, ['MISSING_REVIEW']);
  refused((s) => { s['test-worker']!.verifies = null; }, ['INVALID_VERIFICATION', 'MISSING_TESTS']);
});

test('paths, profiles, writers and evidence are checked', () => {
  refused((s) => { s['change-worker']!.writePaths = ['cloudflare-worker/src/routes/other.ts']; }, ['PATH_NOT_GRANTED']);
  refused((s) => { s['map']!.readPaths = ['documentation/']; }, ['PATH_NOT_GRANTED']);
  refused((s) => { s['change-worker']!.profile = 'react-developer'; }, ['PATH_NOT_GRANTED']);
  refused((s) => { s['change-worker']!.profile = 'superuser'; }, ['UNKNOWN_PROFILE', 'NO_WRITER']);
  refused((s) => { s['change-worker']!.tests = []; }, ['MISSING_TESTS']);
  const root = rootTask('two', { writePaths: ['frontend/src/a.jsx', 'cloudflare-worker/src/a.ts'], budget: { ...rootTask().budget, maxInputTokens: 200000 } });
  refused((s) => { s['change-react']!.assignee = 'agent:writer-2'; }, ['MULTIPLE_WRITERS'], { root });
  refused((s) => { s['change-react']!.dependsOn = ['map']; }, ['WRITERS_NOT_ORDERED'], { root });
  assert.deepEqual(codes(request(rootTask(), { sources: [] })), ['MISSING_SOURCES']);
  assert.deepEqual(codes(request(rootTask(), { rollback: ' ' })), ['MISSING_ROLLBACK']);
  for (const over of [{ rights: 'unknown', evidenceState: 'reported' }, { evidenceState: 'stale' }, { sensitivity: 'restricted' }, { sourceSha: 'a'.repeat(40) }] as const) assert.deepEqual(codes(request(rootTask(), { sources: [sourceRef(over)] })), ['SOURCE_INVALID']);
  assert.deepEqual(codes(request(rootTask(), { claims: [claim({ evidenceState: 'revoked', uncertainty: 'Rights withdrawn.' })] })), ['CLAIM_INVALID']);
});

test('children cannot outspend the task or their profile', () => {
  refused((s) => { s['map']!.budget.maxCostMicros = 6_000_000; }, ['BUDGET_EXCEEDED']);
  refused((s) => { s['map']!.budget.maxAttempts = 9; }, ['BUDGET_EXCEEDED']);
  refused((s) => { s['map']!.budget.currency = 'EUR'; }, ['BUDGET_EXCEEDED']);
});

/** The analyst on the synthetic Worker of #27. No StudioOS source, person or customer appears here. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { digestOf } from '#shared';
import { PROJECT, sourceRef } from '#test-support/records';
import { manifestOf, Workbench } from '../graph/test/helpers.ts';
import { SPECIALTY_RULES } from '../inference/index.ts';
import { plan as planWork, readConventions, graphFacts, type Plan as WorkPlan } from '../planning/spec/index.ts';
import { backlogOf, type PullSeed } from '../planning/spec/replay.ts';
import { traceWorkflow } from '../workflows/map/index.ts';
import { blobsOf, conventions, readTree, STUDIO } from '../workflows/map/test/helpers.ts';
import { createPlan, ventureAnalysis, VENTURE_PROFILE, type VentureAnalysis, type VentureInput } from './index.ts';
import { ASSIGN, PROFILES, request as planRequest, rootTask, steps } from './testing.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO), ROUTE = 'cloudflare-worker/src/routes/reviews.ts';
const RESEARCH = 'cloudflare-worker/src/routes/research.ts', PROJECT_CHECK = "  if (!(await canReadProject(c.env, projectId, user))) return c.json({ code: 'project_not_found' }, 404);\n";
const { graph } = await bench.build(TREE, { conventions });
const manifest = manifestOf(TREE);
const { repository, commit } = manifest;
const REVIEW = { method: 'POST', path: '/api/reviews/case-1/decision' }, ASK = { method: 'POST', path: '/api/research/10/ask' };
const [review, ask] = await Promise.all([REVIEW, ASK].map((entry) => traceWorkflow(entry, { graph, source: blobsOf(TREE) })));
const read = (path: string): string | null => TREE[path] ?? null;
const workPlan = (pulls: PullSeed[] = []): WorkPlan => {
  const backlog = { ...backlogOf({ issues: [], pulls, claims: [] }), repository };
  for (const p of backlog.pulls) { p.record.repository = repository; if (p.files) p.files.repository = repository; }
  return planWork({ request: { title: 'Let a reviewer add a note to a decision', body: `## Goal\nChange \`POST /api/reviews/:case/decision\` in \`${ROUTE}\` so that it stores a note.\n` }, facts: graphFacts({ graph, manifest, read }), conventions: readConventions(manifest, read), backlog, asOf: backlog.observedAt });
};
const input = (over: Partial<VentureInput> = {}): VentureInput => ({ request: REVIEW, repository, commit, trace: review!, plan: workPlan(), knowledge: [sourceRef()], project: PROJECT, ...over });

test('an analysis cites the source for each answer and leaves the rest open', () => {
  const a = ventureAnalysis(input());
  assert.deepEqual([a.remoteMutation, a.requiresHumanReview, a.knowledge.length], ['disabled', true, 1]);
  const state = Object.fromEntries(a.permissions.map((p) => [p.question, p.state]));
  assert.equal(state['session'], 'checked');
  assert.equal(state['person'], 'checked');
  assert.deepEqual(a.gaps, a.permissions.filter((p) => p.state !== 'checked').map((p) => p.question));
  for (const p of a.permissions) assert.equal(p.places.length > 0, p.state !== 'not_seen');
  for (const place of [...a.permissions.flatMap((p) => p.places), ...a.qa.map((q) => q.place)]) { assert.equal(place.commit, commit); assert.ok(TREE[place.path]); }
  assert.ok(a.qa.some((q) => /^As other-person, send POST .*403 not_the_reviewer.*no new or changed row in review_cases/.test(q.step)));
  assert.equal(ventureAnalysis(input()).digest, a.digest);
});

test('a lost or weak guard becomes a gap, never an assumption', async () => {
  const analyse = async (path: string, from: string, request: typeof ASK) => {
    assert.ok(TREE[path]!.includes(from), from);
    const tree = { ...TREE, [path]: TREE[path]!.replace(from, '') };
    const next = await bench.build(tree, { conventions });
    return ventureAnalysis(input({ request, trace: await traceWorkflow(request, { graph: next.graph, source: blobsOf(tree) }), commit: next.info.commit, plan: null }));
  };
  const project = (a: VentureAnalysis) => a.permissions.find((p) => p.question === 'project')?.state;
  const lost = await analyse(RESEARCH, PROJECT_CHECK, ASK);
  assert.deepEqual([project(ventureAnalysis(input({ request: ASK, trace: ask! }))), project(lost), lost.gaps.includes('project')], ['checked', 'not_seen', true]);
  // Another refusal still reads the person, so the question stays answered. What is compared shows the loss.
  const person = (a: VentureAnalysis) => a.permissions.find((p) => p.question === 'person')?.compares.some((c) => c.includes('reviewer_user_id !== user.id'));
  const reviewer = await analyse(ROUTE, "  if (row.reviewer_user_id !== user.id) return c.json({ code: 'not_the_reviewer' }, 403);\n", REVIEW);
  assert.deepEqual([person(ventureAnalysis(input())), person(reviewer), reviewer.qa.some((q) => /not_the_reviewer/.test(q.step))], [true, false, false]);
  const asked = ventureAnalysis(input({ request: ASK, trace: ask!, plan: null }));
  assert.ok(asked.uncertain.some((u) => /a repeated request may act twice/.test(u)), 'uncertainty is kept');
  assert.ok(asked.uncertain.length >= ask!.unknowns.length);
});

test('one firm refusal is not enough when the map does not show the whole decision', () => {
  const partly = (access: Partial<NonNullable<VentureInput['trace']>['access']>) => {
    const { digest: _, ...rest } = { ...review!, access: { ...review!.access, ...access } };
    return ventureAnalysis(input({ trace: { ...rest, digest: digestOf(rest) } }));
  };
  const state = (a: VentureAnalysis, q: string) => a.permissions.find((p) => p.question === q)?.state;
  const role = partly({ authorization: 'partial', limits: ['a helper was not followed'] });
  assert.deepEqual([state(role, 'person'), state(role, 'session'), role.gaps.includes('person')], ['unproven', 'checked', true]);
  assert.ok(role.uncertain.includes('access: a helper was not followed'));
  assert.equal(state(partly({ authentication: 'partial' }), 'session'), 'unproven');
});

test('a missing path, old evidence and overlapping work defer the analysis', () => {
  const codes = (over: Partial<VentureInput>): string[] => { const a = ventureAnalysis(input(over)); assert.equal(a.status, a.blockers.length ? 'deferred' : 'proposed'); return a.blockers.map((b) => b.code); };
  const missing = ventureAnalysis(input({ trace: null }));
  assert.deepEqual([missing.blockers[0]?.code, missing.permissions, missing.qa, missing.gaps], ['PATH_MISSING', [], [], []]);
  assert.ok(codes({ plan: null }).includes('PLAN_MISSING'));
  const stale = codes({ commit: 'f'.repeat(40) });
  assert.ok(stale.includes('TRACE_STALE') && stale.includes('PLAN_OF_ANOTHER_COMMIT'));
  const overlap = ventureAnalysis(input({ plan: workPlan([{ number: 90, title: 'Other work', files: [ROUTE] }]) }));
  assert.ok(overlap.blockers.some((b) => /^path-conflict/.test(b.detail)), JSON.stringify(overlap.blockers));
  assert.throws(() => ventureAnalysis(input({ request: ASK })), { code: 'TRACE_MISMATCH' });
  assert.throws(() => ventureAnalysis(input({ trace: { ...review!, guards: [] } })), { code: 'WORKFLOW_DIGEST_MISMATCH' });
  for (const over of [{ rights: 'unknown' }, { sensitivity: 'restricted' }, { evidenceState: 'revoked' }] as const) assert.throws(() => ventureAnalysis(input({ knowledge: [{ ...sourceRef(), ...over }] })), { code: 'SOURCE_INVALID' }, JSON.stringify(over));
});

test('the profile reads and nothing else, and no model serves it yet', () => {
  const root = rootTask();
  const list = steps(root);
  const map = list.find((s) => s.key === 'map')!;
  const codes = (change: object): string[] => { const r = createPlan({ ...planRequest(root), steps: list.map((s) => (s === map ? { ...s, profile: VENTURE_PROFILE, ...change } : s)) }); return r.ok ? [] : [...new Set(r.issues.map((i) => i.code))]; };
  assert.deepEqual(codes({}), []);
  assert.ok(codes({ writePaths: ['cloudflare-worker/src/routes/a.ts'] }).includes('PATH_NOT_GRANTED'));
  assert.ok(codes({ taskType: 'change' }).includes('PROFILE_MISMATCH'));
  const p = PROFILES.get(VENTURE_PROFILE)!;
  assert.deepEqual([p.role, p.writeScopes, p.tools.filter((t) => /write|publish|d1|sqlite|github|run/.test(t))], ['read', [], []]);
  assert.deepEqual([p.tools, p.context.filter((c) => /research/.test(c))], [['graph.query', 'source.read'], []], 'no research until its rights are settled');
  assert.ok(ASSIGN.reader);
  assert.equal(SPECIALTY_RULES.venture_workflow.profile, null);
});

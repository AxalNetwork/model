import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Workbench } from '../../../graph/test/helpers.ts';
import { admitAnalysis, admitAnalysisTask, analyseWorkflow, analysisGaps, ANALYST_PROFILE, renderAnalysis, traceWorkflow, type AnalysisTask, type WorkflowAnalysis, type WorkflowTrace } from '../index.ts';
import { blobsOf, conventions, readTree, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const AGENTS = 'cloudflare-worker/src/routes/agents.ts';
const trace = async (path: string, tree = TREE): Promise<WorkflowTrace> => { const { graph } = await bench.build(tree, { conventions, cache: 'shared' }); return traceWorkflow({ method: 'POST', path }, { graph, source: blobsOf(tree) }); };
const agent = await trace('/api/agents/queue/proposal-1/decide');
const none = { overlap: [] };
const good = analyseWorkflow(agent, none);
const task: AnalysisTask = { schemaVersion: 'axal.workflow-analysis-task/1', profile: ANALYST_PROFILE, role: 'read', traceDigest: agent.digest, context: ['studioos_source', 'code_graph'], tools: ['graph.query'], writeScopes: [] };
const refused = (change: (copy: any) => void, code: string, overlap: Parameters<typeof admitAnalysis>[2] = none): void => { const copy = structuredClone(good) as WorkflowAnalysis; change(copy); assert.throws(() => admitAnalysis(copy, agent, overlap), { code }); };

test('the rules give a cited analysis that the check accepts', () => {
  assert.deepEqual(admitAnalysis(good, agent, none), good);
  const reading = renderAnalysis(good, agent, none);
  assert.ok(reading.claims.some((line) => /403 not_the_sponsor .* it compares sponsor/.test(line.text)));
  for (const line of reading.claims) { assert.equal(line.ref!.commit, agent.commit); assert.ok(TREE[line.ref!.path]); }
  assert.ok(reading.steps.some((step) => /^write a test: no-sponsor gets 403/.test(step)));
  assert.deepEqual([good.mayWrite, good.requiresHumanReview, good.status], [false, true, 'proposed']);
});
test('a task cannot take more than reading', () => {
  assert.deepEqual(admitAnalysisTask(task, agent), task);
  for (const over of [{ role: 'write' }, { writeScopes: ['cloudflare-worker/src/'] }, { tools: ['patch.write'] }, { context: ['customer_records'] }, { context: ['production_logs'] }, { profile: 'worker-developer' }, { actAs: 'admin' }])
    assert.throws(() => admitAnalysisTask({ ...task, ...over }, agent), { code: 'ANALYSIS_TASK_REFUSED' });
  assert.throws(() => admitAnalysisTask({ ...task, traceDigest: `sha256:${'0'.repeat(64)}` }, agent), { code: 'ANALYSIS_TRACE_MISMATCH' });
});
test('an answer cannot invent a permission, a guard or a write, or publish anything', () => {
  const login = good.claims.findIndex((claim) => claim.kind === 'guard' && claim.basis.length === 0);
  refused((copy) => { copy.claims[login].basis = ['role']; }, 'ANALYSIS_PERMISSION_INVENTED');
  refused((copy) => { copy.claims[0].subject = 'guard:nowhere'; }, 'ANALYSIS_CLAIM_UNSUPPORTED');
  refused((copy) => { copy.claims.push({ kind: 'idempotency', subject: 'idempotency', basis: [] }); }, 'ANALYSIS_CLAIM_UNSUPPORTED');
  refused((copy) => { copy.claims.push(copy.claims[0]); }, 'ANALYSIS_CLAIM_REPEATED');
  refused((copy) => { copy.mayWrite = true; }, 'ANALYSIS_REFUSED');
  refused((copy) => { copy.status = 'approved'; }, 'ANALYSIS_REFUSED');
  refused((copy) => { copy.steps.push({ action: 'deploy', subject: 'overlap' }); }, 'ANALYSIS_REFUSED');
  refused((copy) => { copy.steps.push({ action: 'test', subject: 'a case nobody made' }); }, 'ANALYSIS_STEP_UNSUPPORTED');
  refused((copy) => { copy.claims[0].note = 'an admin may do this'; }, 'ANALYSIS_REFUSED');
  const sponsor = good.claims.findIndex((claim) => claim.basis.includes('sponsor'));
  refused((copy) => { copy.claims[sponsor].basis = []; }, 'ANALYSIS_BASIS_OMITTED');
});
test('a missing guard becomes a gap that an answer has to carry', async () => {
  const bare = await trace('/api/agents/queue/proposal-1/decide', { ...TREE, [AGENTS]: TREE[AGENTS]!.replace("  if (!sponsor) return c.json({ code: 'not_the_sponsor' }, 403);\n", '  void sponsor;\n') });
  const gaps = analysisGaps(bare, []);
  assert.ok(gaps.some((gap) => gap.code === 'sponsor-scope-not-shown'));
  assert.ok(!analysisGaps(agent, []).some((gap) => gap.code === 'sponsor-scope-not-shown'));
  const analysis = analyseWorkflow(bare, none);
  for (const [at, gap] of analysis.gaps.entries()) assert.throws(() => admitAnalysis({ ...analysis, gaps: analysis.gaps.toSpliced(at, 1) }, bare, none), { code: 'ANALYSIS_GAP_OMITTED' }, gap.code);
  assert.throws(() => admitAnalysis(good, bare, none), { code: 'ANALYSIS_TRACE_MISMATCH' });
});
test('overlapping work and a backlog nobody read are said', () => {
  const overlap = { overlap: [{ kind: 'pull' as const, number: 12, path: AGENTS }] };
  assert.ok(analyseWorkflow(agent, overlap).gaps.some((gap) => gap.detail === `pull #12 holds ${AGENTS}`));
  assert.ok(analyseWorkflow(agent, { overlap: null }).gaps.some((gap) => gap.code === 'overlap-not-checked'));
  refused(() => undefined, 'ANALYSIS_GAP_OMITTED', overlap);
  refused((copy) => { copy.gaps.push({ code: 'overlap', detail: 'pull #99 holds everything' }); }, 'ANALYSIS_GAP_UNSUPPORTED');
});

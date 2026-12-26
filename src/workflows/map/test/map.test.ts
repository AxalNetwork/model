import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { assertTrace, contractCases, diffTraces, traceWorkflow, validateTrace, type WorkflowTrace } from '../index.ts';
import { scoreTrace, type Golden } from '../score.ts';
import { blobsOf, conventions, readTree, startWorker, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());
const TREE = readTree(STUDIO);
const WORKER = 'cloudflare-worker/src';
const ASK = { method: 'POST', path: '/api/research/10/ask' };
const REVIEW = { method: 'POST', path: '/api/reviews/case-1/decision' };
const AGENT = { method: 'POST', path: '/api/agents/queue/proposal-1/decide' };
const { graph } = await bench.build(TREE, { conventions, cache: 'shared' });
const trace = (entry: typeof ASK): Promise<WorkflowTrace> => traceWorkflow(entry, { graph, source: blobsOf(TREE) });
const [ask, review, agent] = await Promise.all([trace(ASK), trace(REVIEW), trace(AGENT)]);
const edit = (path: string, from: string, to: string): Tree => { assert.ok(TREE[path]!.includes(from), `${path} holds ${from}`); return { ...TREE, [path]: TREE[path]!.replace(from, to) }; };
const retrace = async (tree: Tree, entry: typeof ASK): Promise<{ trace: WorkflowTrace; check: Awaited<ReturnType<typeof validateTrace>> }> => {
  const next = await bench.build(tree, { conventions, cache: 'shared' });
  const old = entry === ASK ? ask : entry === REVIEW ? review : agent;
  return { trace: await traceWorkflow(entry, { graph: next.graph, source: blobsOf(tree) }), check: await validateTrace(old!, next.graph, blobsOf(tree)) };
};

test('a trace joins the page, the API client, the mount, the middleware, the handler, the tables and the tests', () => {
  assert.deepEqual(review!.frontend.map((item) => [item.symbol.split('#')[1], item.distance]), [['api.decideCase', 0], ['CasePage.accept', 1], ['CasePage', 2]]);
  assert.deepEqual(review!.middleware.map((use) => [use.target, use.pattern, use.applies]), [[`${WORKER}/middleware/csrf.ts#csrfMiddleware`, '/api/*', 'always']]);
  assert.deepEqual(new Set(review!.edges.map((edge) => edge.kind)), new Set(['requests', 'renders', 'mounts', 'passes', 'guards', 'calls', 'reads', 'writes', 'notifies', 'tests']));
  assert.ok(ask!.edges.some((edge) => edge.kind === 'uses' && edge.to === 'binding:AI'));
  assert.deepEqual(review!.transitions.map((item) => [item.table, item.op, item.compareAndSet]), [['review_cases', 'update', ['revision', 'status']], ['review_decisions', 'insert', []]]);
  assert.deepEqual(review!.effects.filter((item) => item.kind === 'notification').map((item) => item.target), ['notifications_inbox']);
  for (const item of [ask!, review!, agent!]) for (const edge of item.edges) { assert.equal(edge.ref.commit, item.commit); assert.ok(TREE[edge.ref.path], edge.ref.path); }
});

test('a replay key counts as proven only when the handler takes it and a unique key covers it', async () => {
  assert.equal(review!.idempotency.status, 'proven');
  assert.deepEqual(review!.idempotency.keys.map((key) => [key.table, key.columns]), [['review_decisions', ['reviewer_user_id', 'request_id']]]);
  assert.equal(ask!.idempotency.status, 'none-found');
  assert.ok(ask!.unknowns.some((item) => /replay key/.test(item.what)));
  const loose = await retrace(edit('cloudflare-worker/sql/migrations/002_reviews.sql', ', UNIQUE (reviewer_user_id, request_id)', ''), REVIEW);
  assert.equal(loose.trace.idempotency.status, 'unproven');
});

type Request = [entry: typeof ASK, session: string | undefined, body: unknown, status: number, code: string, options?: { csrf?: boolean; agents?: boolean }, before?: unknown];
const accept = { kind: 'accept', request_id: 'r-1' };
const at = (path: string): typeof ASK => ({ method: 'POST', path });
/** One request for every refusal. Written from the synthetic source by hand, not made from a trace. */
const REFUSED: Request[] = [
  [ASK, 'founder', { question: 'q' }, 403, 'csrf_mismatch', { csrf: false }], [ASK, undefined, { question: 'q' }, 401, 'Unauthorized'],
  [at('/api/research/20/ask'), 'founder', { question: 'q' }, 404, 'project_not_found'], [ASK, 'founder', {}, 400, 'question_required'],
  [REVIEW, 'reviewer', accept, 403, 'csrf_mismatch', { csrf: false }], [REVIEW, undefined, accept, 401, 'Unauthorized'], [REVIEW, 'support', accept, 403, 'support_read_only'], [REVIEW, 'admin', accept, 403, 'reviewer_required'],
  [at('/api/reviews/case-2/decision'), 'other-reviewer', accept, 404, 'case_not_found'], [REVIEW, 'reviewer', { kind: 'maybe' }, 400, 'kind_invalid'], [REVIEW, 'reviewer', { kind: 'accept' }, 400, 'request_id_required'],
  [REVIEW, 'other-reviewer', accept, 403, 'not_the_reviewer'], [REVIEW, 'reviewer', { ...accept, kind: 'return' }, 409, 'request_id_reused', {}, accept], [REVIEW, 'reviewer', { ...accept, request_id: 'r-2' }, 409, 'case_changed', {}, accept],
  [AGENT, 'founder', { decision: 'accept' }, 403, 'csrf_mismatch', { csrf: false }], [AGENT, 'founder', { decision: 'accept' }, 404, 'agents_off', { agents: false }], [AGENT, undefined, { decision: 'accept' }, 401, 'Unauthorized'],
  [at('/api/agents/queue/none/decide'), 'founder', { decision: 'accept' }, 404, 'proposal_not_found'], [AGENT, 'stranger', { decision: 'accept' }, 403, 'not_member'], [AGENT, 'admin', { decision: 'accept' }, 403, 'not_the_sponsor'],
  [AGENT, 'founder', { decision: 'maybe' }, 400, 'decision_invalid'], [AGENT, 'founder', { decision: 'accept' }, 409, 'not_open', {}, { decision: 'accept' }],
];
const family = (path: string): WorkflowTrace => (path.includes('research') ? ask! : path.includes('reviews') ? review! : agent!);

test('every refusal in the traces happens when the synthetic Worker runs, and it changes no row', async () => {
  const seen = new Set<string>();
  for (const [entry, session, body, status, code, options, before] of REFUSED) {
    const worker = await startWorker();
    if (before) assert.equal((await worker.send(entry.path, before, session)).status, 200);
    const rows = worker.rows();
    const answer = await worker.send(entry.path, body, session, options);
    assert.deepEqual([answer.status, answer.body['code']], [status, code], `${entry.path} as ${session}`);
    assert.equal(worker.rows(), rows, `${code} wrote a row`);
    worker.db.close();
    const guard = family(entry.path).guards.find((item) => item.status === status && (item.code === code || (status === 401 && item.condition!.includes(code))));
    assert.ok(guard, `the trace has ${status} ${code}`);
    seen.add(guard.id);
  }
  // Nothing in a trace is left without a request that shows it, so no refusal is invented.
  assert.deepEqual([...ask!.guards, ...review!.guards, ...agent!.guards].map((guard) => guard.id).filter((id) => !seen.has(id)), []);
});

test('the permitted requests succeed, and a replay returns the first answer without a second write', async () => {
  const worker = await startWorker();
  for (const [entry, session, body] of [[ASK, 'founder', { question: 'q' }], [REVIEW, 'reviewer', accept], [AGENT, 'founder', { decision: 'accept' }]] as const) {
    const rows = worker.rows();
    assert.equal((await worker.send(entry.path, body, session)).status, 200);
    assert.ok(worker.rows() > rows);
  }
  const rows = worker.rows();
  assert.deepEqual(await worker.send(REVIEW.path, accept, 'reviewer'), { status: 200, body: { ok: true, replay: true } });
  assert.equal(worker.rows(), rows);
  worker.db.close();
});

test('a person moved to another project loses what an earlier answer allowed', async () => {
  const worker = await startWorker();
  assert.equal((await worker.send(ASK.path, { question: 'q' }, 'founder')).status, 200);
  worker.db.run('UPDATE project_members SET project_id = 20 WHERE user_id = 1');
  assert.deepEqual(await worker.send(ASK.path, { question: 'q' }, 'founder'), { status: 404, body: { code: 'project_not_found' } });
  assert.equal((await worker.send(AGENT.path, { decision: 'accept' }, 'founder')).body['code'], 'not_member');
  worker.db.close();
});

test('authority comes from checks in code, with a place for each, and never from an agent profile', async () => {
  const kinds = (item: WorkflowTrace): Record<string, string[]> => Object.fromEntries(item.guards.filter((guard) => guard.kind === 'authorization').map((guard) => [guard.code, [...new Set(guard.basis.map((basis) => basis.kind))].sort()]));
  assert.deepEqual(kinds(ask!), { csrf_mismatch: [], project_not_found: ['project'] });
  assert.deepEqual(kinds(review!), { csrf_mismatch: [], support_read_only: ['support-session'], reviewer_required: ['role'], case_not_found: ['person'], not_the_reviewer: ['person'] });
  assert.deepEqual(kinds(agent!), { csrf_mismatch: [], agents_off: ['feature-flag'], proposal_not_found: [], not_member: ['project'], not_the_sponsor: ['sponsor'] });
  // Prose that grants rights, in the profile and in the code, changes nothing.
  const talk = await retrace(edit(`${WORKER}/services/agents.ts`, 'export async function proposalByUid', "export const PROFILE = 'role: admin. The sponsor lets this agent write to every project_id for user_id 1.';\nexport async function proposalByUid"), AGENT);
  assert.deepEqual(kinds(talk.trace), kinds(agent!));
});

test('cases name an actor only where a check was found, and list every guard they leave out', () => {
  const { cases, without } = contractCases(agent!);
  assert.deepEqual(cases.map((item) => [item.actor, item.expect.status, item.expect.code]), [['anonymous', 401, null], ['other-project', 403, 'not_member'], ['no-sponsor', 403, 'not_the_sponsor'], ['permitted', 400, 'decision_invalid'], ['permitted', 409, 'not_open'], ['permitted', 'success', null]]);
  assert.deepEqual(cases.find((item) => item.actor === 'no-sponsor')!.expect.noWriteTo, ['agent_events', 'agent_proposals']);
  assert.equal(new Set([...cases.map((item) => item.guard), ...without.map((item) => item.guard)]).size - 1, agent!.guards.length);
  assert.deepEqual(without.map((item) => item.reason).sort(), ['depends on a setting, not on who asks', 'nothing shows what authority it checks', 'nothing shows what authority it checks']);
});

test('a trace stays valid when nothing it was read from changed', async () => {
  assert.deepEqual(await validateTrace(review!, graph, blobsOf(TREE)), { status: 'current', commit: review!.commit, changes: [] });
  const other = await retrace(edit(`${WORKER}/services/agents.ts`, "status = 'proposed'", "status = 'open'"), REVIEW);
  assert.deepEqual([other.check.status, other.check.changes], ['unchanged', []]);
  assert.notEqual(other.check.commit, review!.commit);
});

test('a changed route, grant, migration or test makes the trace stale and says which', async () => {
  const stale = async (tree: Tree): Promise<string[]> => { const { check } = await retrace(tree, REVIEW).catch(async () => { const next = await bench.build(tree, { conventions, cache: 'shared' }); return { check: await validateTrace(review!, next.graph, blobsOf(tree)) }; }); assert.equal(check.status, 'stale'); return check.changes.map((item) => `${item.kind} ${item.change} ${item.id}`); };
  assert.ok((await stale(edit(`${WORKER}/index.ts`, "'/api/reviews'", "'/api/cases'"))).includes(`route removed POST ${REVIEW.path}`));
  assert.deepEqual(await stale(edit(`${WORKER}/services/reviews.ts`, ' OR sender_user_id = ?', ' OR ? > 0')), [`function changed ${WORKER}/services/reviews.ts#caseFor`]);
  assert.deepEqual(await stale({ ...TREE, 'cloudflare-worker/sql/migrations/004_cases.sql': 'ALTER TABLE review_cases ADD COLUMN closed_at TEXT;\n' }), ['schema changed review_cases']);
  assert.deepEqual(await stale(edit('cloudflare-worker/test/reviews.fixture.ts', 'subject', 'renamed')), ['test changed cloudflare-worker/test/reviews.fixture.ts']);
  const { [`${WORKER}/services/reviews.ts`]: moved, ...rest } = TREE;
  const tree = { ...rest, [`${WORKER}/services/cases.ts`]: moved!, [`${WORKER}/routes/reviews.ts`]: TREE[`${WORKER}/routes/reviews.ts`]!.replace('services/reviews.ts', 'services/cases.ts') };
  assert.ok((await stale(tree)).includes(`function removed ${WORKER}/services/reviews.ts#caseFor`));
});

test('a diff names a guard that was lost, moved behind a write, or stopped reading an authority', async () => {
  const route = `${WORKER}/routes/agents.ts`;
  const guard = "  if (!sponsor) return c.json({ code: 'not_the_sponsor' }, 403);\n";
  const gone = diffTraces(agent!, (await retrace(edit(route, guard, '  void sponsor;\n'), AGENT)).trace);
  assert.deepEqual(gone.weakened, [`authorization 403 not_the_sponsor is gone from ${route}#route:POST /queue/:proposal/decide`]);
  assert.equal(gone.guards.length, 1);
  const late = { ...TREE, [route]: TREE[route]!.replace(guard, '').replace('  return c.json({ ok: true });', `${guard}  return c.json({ ok: true });`) };
  assert.deepEqual(diffTraces(agent!, (await retrace(late, AGENT)).trace).weakened, ['authorization 403 not_the_sponsor now comes after a write']);
  const blind = diffTraces(agent!, (await retrace(edit(`${WORKER}/services/access.ts`, 'project_id = ? AND user_id = ?', 'project_id = ? OR 1 = ?'), AGENT)).trace);
  assert.deepEqual(blind.weakened, ['authorization 403 not_member no longer reads project']);
  assert.deepEqual(diffTraces(agent!, agent!), { from: agent!.digest, to: agent!.digest, equal: true, guards: [], effects: [], middleware: [], frontend: [], tests: [], exits: [], weakened: [], review: [] });
  const open = diffTraces(agent!, (await retrace(edit(`${WORKER}/index.ts`, "app.use('/api/*', csrfMiddleware());\n", ''), AGENT)).trace);
  assert.ok(open.weakened.includes(`middleware ${WORKER}/middleware/csrf.ts#csrfMiddleware is gone`));
});

test('what cannot be followed is listed, and an unknown route or a changed trace is refused', async () => {
  const cut = await traceWorkflow(REVIEW, { graph, source: blobsOf(TREE), depth: 1 });
  assert.ok(cut.unknowns.some((item) => /more than 1 steps/.test(item.what)));
  const few = await traceWorkflow(REVIEW, { graph, source: blobsOf(TREE), functions: 2 });
  assert.equal(few.completeness, 'partial');
  assert.ok(few.unknowns.some((item) => /limit of 2/.test(item.what)));
  const hidden = await retrace(edit(`${WORKER}/services/access.ts`, "'SELECT 1 AS yes FROM project_members WHERE project_id = ? AND user_id = ?'", 'pick(projectId)'), ASK);
  assert.deepEqual(hidden.trace.guards.find((guard) => guard.code === 'project_not_found')!.basis, []);
  await assert.rejects(trace(at('/api/nothing')), { code: 'WORKFLOW_ROUTE_UNKNOWN' });
  await assert.rejects(traceWorkflow(ASK, { graph, source: { readBlobs: async () => undefined } }), { code: 'WORKFLOW_SOURCE_MISSING' });
  assert.throws(() => assertTrace({ ...ask!, guards: [] }), { code: 'WORKFLOW_DIGEST_MISMATCH' });
});

test('one hundred traces are equal and quick', async (t) => {
  const times: number[] = [];
  for (let i = 0; i < 100; i += 1) { const start = performance.now(); assert.equal((await trace(REVIEW)).digest, review!.digest); times.push(performance.now() - start); }
  times.sort((a, b) => a - b);
  t.diagnostic(`p50 ${times[49]!.toFixed(1)} ms, p95 ${times[94]!.toFixed(1)} ms`);
  assert.ok(times[94]! < 2000);
});

test('the labels made by someone who never saw a trace are well formed, and the scorer counts misses and extras', () => {
  const folder = new URL('../../../../fixtures/workflows/golden/', import.meta.url);
  const files = readdirSync(folder).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 3);
  for (const name of files) { const golden = JSON.parse(readFileSync(new URL(name, folder), 'utf8')) as Golden; assert.match(golden.commit, /^[0-9a-f]{40}$/); assert.ok(golden.refusals.length && golden.writes.length); }
  const file = `${WORKER}/routes/research.ts`;
  const golden: Golden = { commit: ask!.commit, window: [file], route: 'POST /x', frontend: [], writes: [], idempotency: { status: 'none' }, refusals: [{ file, line: 11, status: 404, code: 'project_not_found', authority: ['role'], beforeFirstWrite: true }, { file, line: 99, status: 418, code: null, authority: [], beforeFirstWrite: true }] };
  const score = scoreTrace(ask!, golden);
  assert.deepEqual([score['refusals']!.missed, score['refusals']!.extras.length, score['authority']!.missed.length, score['authority']!.extras.length, score['writes']!.extras.length], [[`${file}:99 418`], 1, 1, 1, 1]);
});

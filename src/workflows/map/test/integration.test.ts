/** From a Git history to an answer, with every step real except the network and the repository's content. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { nowUtc } from '#shared';
import { answerQuestion, buildGraph, Graph, recommendTests } from '../../../graph/index.ts';
import { clock } from '../../../graph/test/helpers.ts';
import { checkStatus, syncChecks, syncRules } from '../../../github/read/index.ts';
import { FakeGitHub, rawCheck, rule } from '../../../github/read/test/fake.ts';
import { buildManifest, sync, type ChangedPath, type Manifest, type ReadOnlyGit } from '../../../mirror/index.ts';
import { Upstream, studioosEvidence } from '../../../mirror/test/helpers.ts';
import { graphFacts, plan, readConventions, type BacklogSnapshot } from '../../../planning/spec/index.ts';
import { contractCases, diffTraces, routeChecks, routeGuards, traceWorkflow, validateTrace } from '../index.ts';
import { conventions, readTree, STUDIO } from './helpers.ts';

const REVIEW = { method: 'POST', path: '/api/reviews/case-1/decision' };
const SERVICE = 'cloudflare-worker/src/services/reviews.ts';
const ROUTE = 'cloudflare-worker/src/routes/reviews.ts';
const tree = readTree(STUDIO);
const evidence = studioosEvidence();
const upstream = new Upstream({ ...evidence, ...tree, 'wrangler.toml': `${String(evidence['wrangler.toml'])}\n`, 'frontend/src/old.js': 'export const old = 1;\n', 'frontend/dist/assets/app.js': 'x\n', '.env': `KEY=${'a'.repeat(4)}\n` });
const graphs: Graph[] = [];
after(() => { for (const graph of graphs) graph.close(); upstream.remove(); });
const policy = upstream.policy();
const git = upstream.mirror();
interface Step { manifest: Manifest; graph: Graph; path: string; git: ReadOnlyGit; relation: string; changes: ChangedPath[] }
async function index(previous: Step | null): Promise<Step> {
  const result = sync(git, policy, previous?.manifest.commit ?? null);
  const { manifest } = await buildManifest({ git, policy, commit: result.commit, ...(previous ? { previous: previous.manifest } : {}) });
  const path = join(upstream.root, `graph-${graphs.length}.db`);
  await buildGraph({ manifest, clock, outPath: path, cachePath: join(upstream.root, 'cache.db'), previousPath: previous?.path ?? null, workers: 1, source: git, conventions });
  const graph = new Graph(path, clock);
  graphs.push(graph);
  return { manifest, graph, path, git, relation: result.relation, changes: result.changes ?? [] };
}
const first = await index(null);
const trace = await traceWorkflow(REVIEW, { graph: first.graph, source: git });

test('an indexed commit gives a trace whose every place holds in Git at that commit', () => {
  assert.equal(trace.commit, first.manifest.commit);
  assert.equal(trace.idempotency.status, 'proven');
  const blobs = new Map(first.manifest.entries.map((entry) => [entry.path, entry.blob]));
  for (const edge of trace.edges) assert.equal(blobs.get(edge.ref.path), edge.ref.blob, edge.ref.path);
  const guard = trace.guards.find((item) => item.code === 'not_the_reviewer')!;
  const text = execFileSync('git', ['--git-dir', upstream.mirrorDir, 'cat-file', 'blob', guard.ref.blob]).subarray(guard.ref.startByte, guard.ref.endByte).toString();
  assert.match(text, /not_the_reviewer/);
});

test('secrets and generated bundles never reach the graph', () => {
  assert.ok(first.manifest.entries.find((entry) => entry.path === '.env')!.exclusion);
  assert.ok(!first.graph.testFiles().results.includes('.env'));
  assert.equal(first.graph.definition({ name: 'KEY', includeNonProduction: true }).results.length, 0);
});

test('a question about a route is answered from the trace, with its commit and what is unknown', async () => {
  const answer = await answerQuestion(first.graph, `what does ${REVIEW.method} ${REVIEW.path} check?`, { checks: routeChecks(first.graph, git) });
  assert.equal(answer.status, 'answered');
  assert.equal(answer.commit, first.manifest.commit);
  assert.ok(answer.statements.some((item) => /not_the_reviewer .*from person/.test(item.text) && item.evidence.path === ROUTE));
  assert.equal(answer.completeness.level, trace.completeness);
});

test('a change with a rename, a deletion and a lost guard is found at every step, without a clean rebuild', async () => {
  const lost = tree[ROUTE]!.replace("  if (row.reviewer_user_id !== user.id) return c.json({ code: 'not_the_reviewer' }, 403);\n", '').replace('services/reviews.ts', 'services/cases.ts');
  upstream.commit({ [ROUTE]: lost, [SERVICE]: null, 'cloudflare-worker/src/services/cases.ts': tree[SERVICE]!, 'frontend/src/old.js': null });
  const next = await index(first);
  assert.equal(next.relation, 'fast-forward');
  const renamed = next.changes.find((item) => item.path === 'cloudflare-worker/src/services/cases.ts')!;
  assert.deepEqual([renamed.kind, renamed.from], ['renamed', SERVICE]);
  assert.ok(next.changes.some((item) => item.path === 'frontend/src/old.js' && item.kind === 'deleted'));

  // Incremental equals clean.
  const clean = join(upstream.root, 'clean.db');
  const built = await buildGraph({ manifest: next.manifest, clock, outPath: clean, cachePath: join(upstream.root, 'cache-2.db'), previousPath: null, workers: 1, source: git, conventions });
  assert.equal(next.graph.info().digest, built.info.digest);

  const check = await validateTrace(trace, next.graph, git);
  assert.equal(check.status, 'stale');
  assert.ok(check.changes.some((item) => item.kind === 'function' && item.change === 'removed' && item.id.startsWith(SERVICE)));
  const again = await traceWorkflow(REVIEW, { graph: next.graph, source: git });
  assert.ok(diffTraces(trace, again).weakened.some((item) => /not_the_reviewer is gone/.test(item)));
  assert.ok(!contractCases(again).cases.some((item) => item.expect.code === 'not_the_reviewer'));

  const advice = recommendTests(next.graph, next.changes.map((item) => ({ path: item.path, change: item.kind === 'type-changed' ? 'modified' : item.kind, ...(item.from ? { previousPath: item.from } : {}) })), { before: first.graph });
  assert.ok(advice.run.some((item) => item.path === 'cloudflare-worker/test/reviews.fixture.ts'));
  if (advice.scope === 'full-suite') assert.deepEqual(advice.mayWait, []);
});

test('a plan cites the guards of the route it changes, and says when nobody established them', () => {
  const read = (path: string): string | null => tree[path] ?? null;
  const backlog: BacklogSnapshot = { repository: first.manifest.repository, observedAt: nowUtc(clock), claims: [], claimsComplete: true, coverage: { complete: true, gaps: [] }, issues: [], pulls: [] };
  const request = { title: 'Let a reviewer add a note to a decision', body: `## Goal\nChange \`POST /api/reviews/:case/decision\` in \`${ROUTE}\` so that it stores a note.\n` };
  const make = (guards?: ReturnType<typeof routeGuards>) => plan({ request, facts: graphFacts({ graph: first.graph, manifest: first.manifest, read, ...(guards ? { guards } : {}) }), conventions: readConventions(first.manifest, read), backlog, asOf: backlog.observedAt });
  const [open, known] = [JSON.stringify(make()), JSON.stringify(make(routeGuards([trace])))];
  assert.match(open, /Who may call POST [^ ]+ was not established/);
  assert.doesNotMatch(known, /was not established/);
  assert.equal(routeGuards([trace])('GET', '/api/other').established, false);
});

test('a green check on the old commit says nothing about the new one', async () => {
  const [old, head] = [first.manifest.commit, graphs.at(-1)!.info().commit];
  assert.notEqual(old, head);
  const fake = new FakeGitHub();
  fake.rules.set('main', [rule('ci')]);
  fake.checks.set(old, [rawCheck(1, 'ci', old, 'success')]);
  const ctx = fake.setup();
  await syncRules(ctx, 'main'); await syncChecks(ctx, old); await syncChecks(ctx, head);
  const report = checkStatus(ctx.store, { headSha: head, branch: 'main', clock: fake.clock });
  assert.equal(report.required[0]!.state, 'missing');
  assert.deepEqual(report.ignoredOtherCommits.map((item) => item.headSha), [old]);
});

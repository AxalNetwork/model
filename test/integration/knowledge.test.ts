/** The code graph, memory, the policy engine and the GitHub reader together. Before, each was tested against a stand-in. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { deriveId, nowUtc, type Decision, type Review } from '#shared';
import { actor, PROJECT } from '#test-support/records';
import type { Attestation } from '../../security/index.ts';
import { World } from '../../security/testing.ts';
import { diagnose, type DiagnosisInput } from '../../src/diagnosis/index.ts';
import { checkStatus, syncChecks, syncRules, syncRuns, type CheckRecord, type JobRecord, type RequiredRulesRecord, type RunRecord } from '../../src/github/read/index.ts';
import { FakeGitHub, rawCheck, rawJob, rawRun, REPO as GITHUB_REPO, rule, sha } from '../../src/github/read/test/fake.ts';
import { Workbench } from '../../src/graph/test/helpers.ts';
import { ADMIT, ExperienceStore, lessonSubject, symbolDigests, type Trust } from '../../src/memory/index.ts';
import { code, FILE, guard, lesson, reviewOf, throwsCode } from '../../src/memory/test/support.ts';
import { placesFor } from '../../src/retrieval/index.ts';

const bench = new Workbench();
after(() => { bench.remove(); });
const RELAY = 'export function deliverRelay(id: string): number {\n  return id.length;\n}\n';
const SEND = "import { deliverRelay } from './relay.ts';\n\nexport function send(): number {\n  return deliverRelay('a');\n}\n";
const SENDER = 'cloudflare-worker/src/send.ts';

test('graph, retrieval and memory: a real graph answers both, and a changed symbol ends a lesson', async () => {
  const tree = { [FILE]: RELAY, [SENDER]: SEND };
  const { graph, info } = await bench.build(tree);
  assert.deepEqual(placesFor('Where is deliverRelay() defined?', graph, info.commit).map((p) => [p.path, p.startLine]), [[FILE, 1]]);
  assert.deepEqual(placesFor('What calls deliverRelay()?', graph, info.commit).map((p) => p.path).sort(), [FILE, SENDER].sort());
  assert.throws(() => placesFor('What calls deliverRelay()?', graph, 'd'.repeat(40)), /another commit/);

  const digestIn = async (files: Record<string, string>) => {
    const built = await bench.build(files);
    return symbolDigests(built.graph, built.info.commit, (path) => files[path] ?? null)(FILE, 'deliverRelay');
  };
  const known = symbolDigests(graph, info.commit, (path) => (tree as Record<string, string>)[path] ?? null)(FILE, 'deliverRelay');
  assert.ok(known);
  assert.equal(await digestIn({ ...tree, [FILE]: `// A new first line.\n${RELAY}` }), known, 'moving the symbol changes nothing');
  assert.notEqual(await digestIn({ ...tree, [FILE]: RELAY.replace('id.length', 'id.length + 1') }), known);
  assert.equal(await digestIn({ [SENDER]: SEND }), null);
});

test('policy engine and memory: a lesson is served only while its signed review and decision stand', () => {
  const w = new World();
  const signed = new Map<string, Attestation>();
  // What a host has to wire: decisions are known to the engine, reviews keep their signature beside them.
  const trust: Trust = {
    project: PROJECT, policyVersion: w.policy.version,
    isAuthentic: (r: Review | Decision) => (r.kind === 'Decision'
      ? w.engine.plannerAuthority().isAuthentic(r) && w.engine.mayDecide(r.actor.id, ADMIT)
      : w.engine.signatureRefusal(signed.get(r.id), { purpose: 'review', digest: r.digest, principalId: r.actor.id }) === null),
  };
  const store = new ExperienceStore(w.db, { clock: w.clock, trust, guard: guard() });
  const now = w.now();
  const x = lesson({ createdAt: now });
  const outcome = x.records.find((r): r is Review => r.kind === 'Review')!;
  const review = reviewOf(x.lesson, { createdAt: now, actor: actor('agent', 'reviewer-1') });
  const sign = (r: Review) => signed.set(r.id, w.sign(r.actor.id, 'review', r.digest));
  store.stage(x.lesson, x.records, []);
  w.clock.advance(1);
  const { decision, attestation } = w.decide(lessonSubject(x.lesson), { id: deriveId('dec', 'lesson'), decisionType: 'memory_admission', actions: [ADMIT] });
  const admit = () => store.admit(x.lesson.id, review, decision, []);
  const found = () => store.lookup({ paths: [FILE], code: code(), ledger: () => [] }).map((f) => f.id);

  assert.throws(admit, throwsCode('NOT_AUTHENTIC'), 'nothing is signed');
  sign(review); sign(outcome);
  assert.throws(admit, throwsCode('NOT_AUTHENTIC'), 'the engine does not know the decision');
  assert.ok(w.engine.admitDecision(decision, attestation).ok);
  assert.equal(admit().state, 'verified');
  assert.deepEqual(found(), [x.lesson.id]);
  assert.ok(w.revoke({ type: 'decision', id: decision.id }).ok);
  assert.deepEqual(found(), [], 'a withdrawn approval ends the lesson at the next read');
});

test('GitHub reader and diagnosis: stored evidence is enough for a diagnosis, and a missing page makes it say so', async () => {
  const [head, base] = [sha(5), sha(1)];
  const fake = new FakeGitHub();
  const failed = { conclusion: 'failure', name: 'worker (typecheck)', steps: [{ number: 1, name: 'Typecheck', status: 'completed', conclusion: 'failure', started_at: null, completed_at: null }] };
  fake.rules.set('main', [rule('worker (typecheck)')]);
  fake.checks.set(head, [rawCheck(1, 'worker (typecheck)', head, 'failure')]);
  fake.runs.set(head, [rawRun(1, head, 1, { conclusion: 'failure' })]);
  fake.jobs.set('1/1', [rawJob(10, 1, head, 1, failed)]);
  fake.runs.set(base, [rawRun(2, base)]);
  fake.jobs.set('2/1', [rawJob(20, 2, base, 1, { name: 'worker (typecheck)' })]);
  const context = fake.setup();
  const { store, clock } = context;
  const rules = await syncRules(context, 'main');
  const read = [rules, await syncChecks(context, head), await syncRuns(context, head)];
  assert.ok(read.every((r) => r.coverage.complete), JSON.stringify(read.map((r) => r.coverage)));
  const before = await syncRuns(context, base);

  const at = (commit: string) => ({ runs: store.onCommit<RunRecord>('run', commit), jobs: store.onCommit<JobRecord>('job', commit) });
  const input: DiagnosisInput = {
    schemaVersion: 'axal.diagnosis/1', repository: GITHUB_REPO, headSha: head, baseSha: base, subject: 'pull-request', asOf: nowUtc(clock), ...at(head), checks: store.onCommit<CheckRecord>('check', head),
    signatures: [], assertions: [], rules: store.one<RequiredRulesRecord>('required-rules', 'main'), baseline: { commit: base, ...at(base), signatures: [], coverage: before.coverage }, migration: null, hosts: [], relatedIssues: [], coverage: { complete: true, gaps: [] },
  };
  const answer = diagnose(input);
  assert.deepEqual([answer.verdict, answer.hypotheses[0]?.cause, answer.rejectedEvidence], ['cause-identified', 'typecheck-failure', []]);
  assert.equal(checkStatus(store, { headSha: head, branch: 'main', clock }).verdict, 'not-satisfied');

  const nothing = diagnose({ ...input, runs: [], jobs: [], checks: [], rules: null, baseline: null, coverage: { complete: false, gaps: [{ resource: `runs:${head}`, code: 'server-error', detail: 'synthetic' }] } });
  assert.equal(nothing.verdict, 'inconclusive');
  store.close();
});

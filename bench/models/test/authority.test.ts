import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, openDatabase, type Decision } from '#shared';
import { HOUR, POLICY, World } from '../../../security/testing.ts';
import { SyntheticModel, type ModelEntry, type RuntimeIdentity } from '../../../src/inference/index.ts';
import { BudgetLedger } from '../../../src/ledger/index.ts';
import { loadTiers } from '../../hardware/plan.ts';
import { authorizeBench, gitRevision, scopeTask, type BenchApproval, type BenchScope } from '../authority.ts';
import { digestOfArtifact, loadCatalogue } from '../catalogue.ts';
import { assess, confirmReport, runBenchmark, type BenchReport } from '../harness.ts';
import { paidRetrieval, RETRIEVAL_SET, runRetrieval } from '../retrieval.ts';
import { draftScope, openRun, parseConfig, runBoth, type RunConfig, type RunHost } from '../run.ts';
import { ANSWERS, syntheticBench } from '../synthetic.ts';

const SHA = 'a1'.repeat(20);
const GB = 2 ** 30;
const catalogue = loadCatalogue(); const tiers = loadTiers();
const textId = 'qwen3.5-9b.mlx-4bit'; const a = catalogue.artifacts.find((x) => x.id === textId)!;
const VERSION = '0.32.2+mlx-0.33.0', FILES = digestOf('tokenizer and settings');
const answer = (id: string): string => JSON.stringify(ANSWERS[id.split('/').at(-1)!]);

/** A scripted host with test keys. It counts everything that would reach a real runtime. */
function host(over: Partial<RunConfig> = {}) {
  const w = new World();
  const config = parseConfig({
    profile: 'test-host', seed: 'run-1', approval: { approver: 'human:approver-1', notBefore: w.now(), expiresAt: w.now(24 * HOUR), maxCostMicros: 50_000_000, artifacts: [{ id: textId, rightsDecisionId: 'dec_rights0001' }] },
    subjects: [{ artifactId: textId, contextTokens: 32_768, parallel: 1, runtimeVersion: VERSION, configDigest: FILES, mlx: { modelDirectory: '/models/x' } }], contexts: [8192], parallel: [1], builds: [false], rounds: 2, caseIds: ['tool-choice', 'plan-order'], callTimeoutMs: 1000, ...over,
  });
  const count = { closed: 0, made: 0, asked: 0, chats: 0, builds: 0 };
  const state = { sha: SHA, clean: true, totalBytes: 64 * GB, onChat: (_n: number): void => {}, hang: false };
  const identity: RuntimeIdentity = { runtime: 'mlx-lm', runtimeVersion: VERSION, weightsDigest: digestOfArtifact(a), templateDigest: a.templateDigest, contextTokens: 32_768, locality: 'local', configDigest: FILES };
  const adapterFor = () => {
    count.made += 1;
    const entry = { id: textId, runtime: { name: 'mlx-lm', version: VERSION } } as ModelEntry;
    const m = new SyntheticModel(entry, (r) => { count.chats += 1; state.onChat(count.chats); return state.hang ? { hang: true } : answer(r.requestId); });
    return Object.assign(m, { describe: async () => { count.asked += 1; return identity; }, close: async () => { count.closed += 1; } });
  };
  let ms = 0;
  const db = openDatabase(':memory:', { clock: w.clock });
  const base: RunHost = { machine: { totalBytes: 64 * GB, adapterFor }, sample: () => ({ totalBytes: state.totalBytes, availableBytes: 40 * GB, swapUsedBytes: 0, milliwatts: 1000 }), clock: w.clock, monotonicMs: () => (ms += 5), catalogue, tiers, db };
  const scope = (c = config): BenchScope => draftScope(c, catalogue, tiers, { totalBytes: 64 * GB, sourceSha: SHA, clock: w.clock });
  const sign = (s: BenchScope = scope(), o: { by?: string; admit?: boolean; over?: object } = {}): BenchApproval => {
    const task = scopeTask(s, { policyVersion: POLICY, createdAt: w.now() });
    const { decision, attestation } = w.decide({ kind: 'Task', id: task.id, digest: task.digest }, { decisionType: 'budget', taskId: task.id, sourceSha: s.sourceSha, actions: ['budget.reserve'], requestedBy: 'agent:benchmark', expiresAt: s.expiresAt, ...o.over }, o.by);
    if (o.admit !== false) w.engine.admitDecision(decision, attestation);
    return { scope: s, task, decision };
  };
  const authority = (approval: BenchApproval) => ({ verifier: w.engine, approval, policyVersion: POLICY, revision: () => ({ sha: state.sha, clean: state.clean }) });
  const open = (approval: BenchApproval, c = config) => openRun(c, { ...base, authority: authority(approval) }, new AbortController().signal);
  const ledger = new BudgetLedger(db, { project: 'studioos-engineering', policyVersion: POLICY, clock: w.clock, isAuthentic: () => true });
  const confirm = (approval: BenchApproval) => confirmReport({ ...authority(approval), ledger });
  return { w, config, count, state, base, scope, sign, authority, open, ledger, confirm, identity };
}
type H = ReturnType<typeof host>;

test('a signed approval reaches the verified branch, and the host can confirm the report', async () => {
  const h = host(); const approval = h.sign();
  const o = await h.open(approval);
  const { report } = await runBoth(o, new AbortController().signal);
  assert.equal(report.authorization, 'verified');
  assert.equal(report.verification!.sourceSha, SHA);
  assert.doesNotMatch(JSON.stringify(report.verification), /human:|approver/);
  assert.deepEqual(report.cells.map((c) => c.status), ['run', 'run']);
  assert.deepEqual(h.confirm(approval)(report), []);
  assert.deepEqual(assess(report, report.summary[0]!, { rounds: 2, headroomPpm: 1 }, h.confirm(approval)), []);
  assert.deepEqual(assess(report, report.summary[0]!, { rounds: 2, headroomPpm: 1 }), ['AUTHORIZATION_NOT_VERIFIED'], 'the word of the file alone is not enough');
});

const refusals: [string, (h: H) => BenchApproval, string][] = [
  ['nobody admitted the signature', (h) => h.sign(undefined, { admit: false }), 'AUTHORIZATION_NOT_VERIFIED'],
  ['an agent signed it', (h) => { const x = h.sign(undefined, { admit: false }); return { ...x, decision: { ...x.decision, actor: { type: 'agent', id: 'agent:writer-1', profile: null } } as Decision }; }, 'APPROVAL_INVALID'],
  ['a person without the role signed it', (h) => h.sign(undefined, { by: 'human:observer-1' }), 'DECIDER_NOT_ALLOWED'],
  ['it approves another action', (h) => h.sign(undefined, { over: { actions: ['plan.run'] } }), 'ACTION_NOT_GRANTED'],
  ['it was rejected', (h) => h.sign(undefined, { over: { outcome: 'denied', actions: [] } }), 'NOT_APPROVED'],
  ['it was withdrawn', (h) => { const x = h.sign(); h.w.revoke({ type: 'decision', id: x.decision.id }); return x; }, 'AUTHORIZATION_NOT_VERIFIED'],
  ['the rights decision was withdrawn', (h) => { h.w.revoke({ type: 'decision', id: 'dec_rights0001' }); return h.sign(); }, 'RIGHTS_WITHDRAWN'],
  ['it ran out', (h) => { const x = h.sign(h.scope(), { over: { expiresAt: h.w.now(HOUR) } }); h.w.clock.advance(HOUR); return x; }, 'RIGHTS_EXPIRED'],
  ['its window is longer than a week', (h) => h.sign({ ...h.scope(), expiresAt: h.w.now(8 * 24 * HOUR) }), 'WINDOW_INVALID'],
  ['the scope was edited after signing', (h) => { const x = h.sign(); return { ...x, scope: { ...x.scope, maxCostMicros: x.scope.maxCostMicros * 10 } }; }, 'SCOPE_CHANGED'],
  ['it is for candidate evaluation', (h) => h.sign({ ...h.scope(), purpose: 'candidate_evaluation' }), 'PURPOSE_MISMATCH'],
  ['it is for another commit', (h) => h.sign({ ...h.scope(), sourceSha: 'b2'.repeat(20) }), 'SOURCE_MISMATCH'],
  ['it is for the placeholder commit', (h) => { h.state.sha = '0'.repeat(40); return h.sign({ ...h.scope(), sourceSha: '0'.repeat(40) }); }, 'SOURCE_MISMATCH'],
  ['the working tree is dirty', (h) => { h.state.clean = false; return h.sign(); }, 'SOURCE_DIRTY'],
  ['the machine has other memory', (h) => { h.state.totalBytes = 32 * GB; return h.sign(); }, 'HARDWARE_MISMATCH'],
  ['the plan has more rounds', (h) => h.sign(h.scope({ ...h.config, rounds: 3 })), 'PLAN_CHANGED'],
  ['another build runs beside it', (h) => h.sign(h.scope({ ...h.config, build: { command: ['true'], directory: '/x' } })), 'BUILD_CHANGED'],
  ['other weights were approved', (h) => { const s = h.scope(); return h.sign({ ...s, models: s.models.map((m) => ({ ...m, weightsDigest: digestOf('other') })) }); }, 'MODEL_MISMATCH'],
  ['another context size was approved', (h) => h.sign(h.scope({ ...h.config, subjects: [{ ...h.config.subjects[0]!, contextTokens: 16_384 }] })), 'MODEL_MISMATCH'],
  ['another runtime version was approved', (h) => h.sign(h.scope({ ...h.config, subjects: [{ ...h.config.subjects[0]!, runtimeVersion: '0.1' }] })), 'RUNTIME_MISMATCH'],
  ['another tokenizer was approved', (h) => h.sign(h.scope({ ...h.config, subjects: [{ ...h.config.subjects[0]!, configDigest: digestOf('other') }] })), 'MODEL_MISMATCH'],
  ['it starts later', (h) => { h.config.approval.notBefore = h.w.now(HOUR); return h.sign(); }, 'NOT_YET_VALID'],
  ['the licence ends sooner', (h) => { h.config.approval.artifacts[0]!.rightsExpiresAt = h.w.now(HOUR); const x = h.sign(); h.w.clock.advance(HOUR); return x; }, 'RIGHTS_EXPIRED'],
  ['another window was approved', (h) => h.sign({ ...h.scope(), expiresAt: h.w.now(23 * HOUR) }), 'SCOPE_CHANGED'],
  ['it is another type of decision', (h) => h.sign(undefined, { over: { decisionType: 'tool_grant' } }), 'SCOPE_MISMATCH'],
  ['a smaller budget was approved', (h) => h.sign({ ...h.scope(), maxCostMicros: 1 }), 'BUDGET_CHANGED'],
];
for (const [name, make, code] of refusals) test(`refused before any adapter exists: ${name}`, async () => {
  const h = host(); const approval = make(h);
  await assert.rejects(h.open(approval), { code });
  assert.deepEqual(h.count, { closed: 0, made: 0, asked: 0, chats: 0, builds: 0 });
});

test('a check that throws, or answers with less than a plain yes or no, refuses', async () => {
  const h = host(); const approval = h.sign(); const good = h.authority(approval);
  const engine = { isAuthentic: () => true, mayDecide: () => true, isRevoked: () => false };
  const run = (over: object) => openRun(h.config, { ...h.base, authority: { ...good, ...over } as never }, new AbortController().signal);
  await assert.rejects(run({ revision: () => { throw new Error('no git'); } }), { code: 'AUTHORITY_UNAVAILABLE' });
  await assert.rejects(run({ verifier: { ...engine, isAuthentic: () => { throw new Error('down'); } } }), { code: 'AUTHORITY_UNAVAILABLE' });
  await assert.rejects(run({ verifier: { ...engine, isAuthentic: () => 1 } }), { code: 'AUTHORIZATION_NOT_VERIFIED' });
  await assert.rejects(run({ verifier: { ...engine, mayDecide: () => 'yes' } }), { code: 'DECIDER_NOT_ALLOWED' });
  await assert.rejects(run({ verifier: { ...engine, isRevoked: () => undefined } }), { code: 'RIGHTS_WITHDRAWN' });
  assert.equal(h.count.made, 0);
});

test('a runtime that turns out to be another version is closed and not measured', async () => {
  const h = host(); h.identity.runtimeVersion = '9.9';
  await assert.rejects(h.open(h.sign()), { code: 'RUNTIME_MISMATCH' });
  assert.deepEqual([h.count.asked, h.count.chats, h.count.closed], [1, 0, 1]);
});

test('the files next to the weights have to be the signed ones, and an approval cannot leave them out', async () => {
  for (const other of [digestOf('another tokenizer'), null]) {
    const h = host(); h.identity.configDigest = other;
    await assert.rejects(h.open(h.sign()), { code: 'MODEL_MISMATCH' }); assert.deepEqual([h.count.chats, h.count.closed], [0, 1]);
  }
  const { configDigest: _, ...without } = host().config.subjects[0]!;
  assert.throws(() => host().scope({ ...host().config, subjects: [without] }), { code: 'CONFIG_INVALID' });
});

test('a commit that changes during the run stops it, and the caller cannot change what was checked', async () => {
  const h = host(); const approval = h.sign(); const o = await h.open(approval);
  approval.scope.sourceSha = 'b2'.repeat(20);
  assert.equal(o.authority!.refusal(), null, 'the check works on its own copy');
  h.state.onChat = (n) => { if (n === 2) h.state.sha = 'b2'.repeat(20); };
  const r = await runBenchmark(o);
  assert.deepEqual(r.cells.map((c) => [c.status, c.reason]), [['failed', 'SOURCE_MISMATCH'], ['refused', 'SOURCE_MISMATCH']], 'also when it changed during the last call of a cell');
});

test('nobody can build an authority by hand, and a real one does not stretch to other work', async () => {
  const h = host(); const o = await h.open(h.sign());
  const never = async (over: object, code: string): Promise<void> => { await assert.rejects(runBenchmark({ ...o, ...over }), { code }); };
  await never({ authority: { ...o.authority! } }, 'AUTHORIZATION_NOT_VERIFIED');
  await never({ plan: { ...o.plan, rounds: 9 } }, 'PLAN_CHANGED');
  await never({ subjects: [{ ...o.subjects[0]!, entry: { ...o.subjects[0]!.entry, maxOutputTokens: 1 } }] }, 'MODEL_MISMATCH');
  await never({ machine: { profile: 'other', origin: 'measured' } }, 'HARDWARE_MISMATCH');
  await never({ startBuild: () => { h.count.builds += 1; return async () => {}; } }, 'BUILD_CHANGED');
  await never({ taskId: 'task_other00001' }, 'SCOPE_MISMATCH');
  h.state.clean = false;
  await never({}, 'SOURCE_DIRTY');
  assert.deepEqual([h.count.chats, h.count.builds], [0, 0]);
  assert.throws(() => { (o.authority as { scope: unknown }).scope = null; }, TypeError);
});

test('when the approval is withdrawn during a cell, what ran is paid once and every row stays', async () => {
  const h = host(); const approval = h.sign(); const o = await h.open(approval);
  h.state.onChat = (n) => { if (n === 1) h.w.revoke({ type: 'decision', id: approval.decision.id }); };
  const r = await runBenchmark(o);
  assert.deepEqual(r.cells.map((c) => [c.status, c.reason]), [['failed', 'AUTHORIZATION_NOT_VERIFIED'], ['refused', 'AUTHORIZATION_NOT_VERIFIED']]);
  assert.equal(h.count.chats, 1);
  assert.deepEqual(r.observations.map((x) => [x.status, x.code]), [['completed', null], ['failed', 'NOT_RUN']]);
  const paid = h.ledger.attempts([o.taskId]);
  assert.deepEqual(paid.map((p) => [p.state, p.outcome]), [['unresolved', 'failed']], 'a cell with a missing count has an unknown price');
  assert.equal(r.cells[0]!.costMicros, null);
  assert.ok(assess(r, r.summary[0]!, undefined, h.confirm(approval)).includes('INCOMPLETE'));
});

test('a run that is cancelled or fails stays in the denominator and is settled once', async () => {
  const h = host(); const approval = h.sign(); const o = await h.open(approval);
  const stop = new AbortController();
  h.state.onChat = (n) => { if (n === 1) stop.abort(); };
  const r = await runBenchmark(o, stop.signal);
  assert.deepEqual(r.cells.map((c) => [c.status, c.reason]), [['failed', 'CANCELLED'], ['refused', 'CANCELLED']]);
  assert.equal(r.observations.length, 2);
  assert.deepEqual(h.ledger.attempts([o.taskId]).map((p) => p.outcome), ['cancelled']);
  const again = await runBenchmark(o);
  assert.equal(again.cells.find((c) => c.id === r.cells[0]!.id)!.reason, 'RESERVATION_STATE', 'one approval pays for a cell once');
  assert.equal(h.ledger.attempts([o.taskId]).length, 2);
});

test('a budget that is too small refuses the cell and never calls the model', async () => {
  const h = host(); const s = { ...h.config, approval: { ...h.config.approval, maxCostMicros: 1 } };
  const r = await runBenchmark(await h.open(h.sign(h.scope(s)), s));
  assert.deepEqual([...new Set(r.cells.map((c) => c.reason))], ['BUDGET_EXCEEDED']);
  assert.equal(h.count.chats, 0);
});

test('an unverified report cannot be relabelled, and a verified one cannot be edited', async () => {
  const h = host(); const approval = h.sign();
  const relabel = (r: BenchReport, over: object): BenchReport => { const { digest: _, ...body } = { ...structuredClone(r), ...over }; return { ...body, digest: digestOf(body) } as BenchReport; };
  const unsigned = await runBenchmark(await openRun(h.config, { ...h.base, db: openDatabase(':memory:', { clock: h.w.clock }), sample: () => ({ totalBytes: 64 * GB, availableBytes: 39 * GB, swapUsedBytes: 0, milliwatts: 1000 }) }, new AbortController().signal));
  assert.equal(unsigned.authorization, 'operator_statement');
  const reasons = (r: BenchReport): string[] => assess(r, r.summary[0]!, { rounds: 2, headroomPpm: 1 }, h.confirm(approval));
  assert.deepEqual(reasons(unsigned), ['AUTHORIZATION_NOT_VERIFIED']);
  assert.deepEqual(reasons(relabel(unsigned, { authorization: 'verified' })), ['AUTHORIZATION_NOT_VERIFIED']);
  const signed = await runBenchmark(await h.open(approval));
  assert.deepEqual(reasons(signed), []);
  assert.deepEqual(reasons(relabel(unsigned, { authorization: 'verified', verification: signed.verification })), ['NOT_IN_LEDGER'], 'even with the reference of a real approval');
  assert.deepEqual(reasons(relabel(signed, { cells: signed.cells.map((c, i) => (i ? c : { ...c, wallMs: 1 })) })), ['NOT_IN_LEDGER']);
  assert.deepEqual(reasons(relabel(signed, { observations: signed.observations.map((x) => ({ ...x, correct: true, totalMs: 1 })) })), ['NOT_IN_LEDGER']);
  assert.deepEqual(reasons(relabel(signed, { startedAt: h.w.now(-HOUR) })), ['NOT_YET_VALID']);
  assert.deepEqual(reasons(relabel(signed, { verification: { ...signed.verification!, sourceSha: 'c3'.repeat(20) } })), ['SCOPE_CHANGED']);
  h.w.clock.advance(48 * HOUR);
  assert.deepEqual(reasons(signed), [], 'an approval that ran out afterwards does not undo the run');
  h.w.revoke({ type: 'decision', id: approval.decision.id });
  assert.deepEqual(reasons(signed), ['AUTHORIZATION_NOT_VERIFIED'], 'a withdrawn one does');
});

test('search models follow the same approval, stop between questions, and are in the same ledger', async () => {
  const embedder = catalogue.artifacts.find((x) => catalogue.models.find((m) => m.id === x.modelId)!.role === 'embedding' && x.files.length > 0)!;
  assert.ok(embedder, 'the catalogue has an embedding model');
  const h = host(); const s = syntheticBench({ clock: h.w.clock });
  const o = { ...s, seed: 's', subjects: s.retrieval };
  // A scripted run cannot carry an approval for other models or another plan.
  const real = (await h.open(h.sign())).authority!;
  await assert.rejects(runRetrieval({ ...o, authority: real }), { code: 'PLAN_CHANGED' });
  await assert.rejects(runRetrieval({ ...o, authority: real, plan: undefined as never }), { code: 'PLAN_CHANGED' });
  assert.deepEqual((await runRetrieval(o, AbortSignal.abort())).results.map((r) => [r.status, r.reason]), [['refused', 'CANCELLED'], ['refused', 'CANCELLED']]);
  // With an approval for exactly these scripted models the origin stays synthetic, so it still proves nothing about a real one.
  const { benchPlanDigest } = await import('../scope.ts'); const { scopeModels } = await import('../authority.ts');
  const plan = { ...s.plan, seed: 's' }; const total = s.sample().totalBytes!;
  const scope: BenchScope = { ...h.scope(), hardware: { profile: s.machine.profile, totalBytes: total }, planDigest: benchPlanDigest(plan), models: scopeModels(s.retrieval.map((x) => x.entry)) };
  const approval = h.sign(scope); const authority = authorizeBench({ ...h.authority(approval), clock: h.w.clock }, scope);
  h.ledger.addRateCard((await import('../synthetic.ts')).CARD);
  const run = { ...o, plan, ledger: h.ledger, taskId: authority.open(h.ledger), authority, startBuild: undefined as never };
  let asked = 0; const first = s.retrieval[0]!.adapter; const embed = first.embed!.bind(first);
  first.embed = async (t, signal) => { asked += 1; if (asked === 4) h.w.revoke({ type: 'decision', id: approval.decision.id }); return embed(t, signal); };
  const r = await runRetrieval(run);
  assert.equal(r.authorization, 'verified'); assert.equal(r.origin, 'synthetic');
  assert.deepEqual(r.results.map((x) => [x.status, x.reason]), [['failed', 'AUTHORIZATION_NOT_VERIFIED'], ['refused', 'AUTHORIZATION_NOT_VERIFIED']]);
  assert.equal(asked, 4, 'no question after the withdrawal');
  assert.equal(RETRIEVAL_SET.queries.length, 8);
  assert.deepEqual(h.ledger.attempts([run.taskId]).map((x) => [x.operation, x.evidenceDigest]), paidRetrieval(r).map((x) => [x.operation, x.evidence]));
});

test('the commit is read from Git, and changed, new or hidden files make it unclean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-rev-'));
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('init', '-q'); writeFileSync(join(dir, 'a'), '1'); git('add', 'a'); git('commit', '-q', '-m', 'x');
    const sha = git('rev-parse', 'HEAD').trim();
    assert.deepEqual(gitRevision(dir), { sha, clean: true });
    writeFileSync(join(dir, 'b'), '1'); assert.equal(gitRevision(dir).clean, false, 'a new file');
    rmSync(join(dir, 'b')); writeFileSync(join(dir, 'a'), '2'); assert.equal(gitRevision(dir).clean, false, 'a changed file');
    git('update-index', '--assume-unchanged', 'a'); assert.equal(git('status', '--porcelain'), '', 'Git itself does not see it');
    assert.equal(gitRevision(dir).clean, false, 'a hidden change');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the preflight names what is missing, and draws the scope without a runtime', () => {
  const h = host();
  const draft = (over: Partial<RunConfig>, totalBytes: number | null = 64 * GB) => () => draftScope({ ...h.config, ...over }, catalogue, tiers, { totalBytes, sourceSha: SHA, clock: h.w.clock });
  const { notBefore: _, ...approval } = h.config.approval; const { runtimeVersion: __, ...subject } = h.config.subjects[0]!;
  assert.throws(draft({ approval }), { code: 'CONFIG_INVALID' });
  assert.throws(draft({ subjects: [subject] }), { code: 'CONFIG_INVALID' });
  assert.throws(draft({}, null), { code: 'HARDWARE_MISMATCH' });
  assert.doesNotMatch(JSON.stringify(draft({})()), /\/models\/x|human:/, 'no path and no person');
  assert.equal(h.count.made, 0);
});

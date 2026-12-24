/** Several sessions' real modules together, on synthetic data. Each test names the seam that it covers. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf, linkTo, nowUtc, seal, sha256, type Decision, type Digest, type Sha256Digest, type Task } from '#shared';
import { actor, decision, POLICY, PROJECT, SOURCE_SHA, task } from '#test-support/records';
import { parseDirectory, PolicyEngine, type CapabilityGrant } from '../../security/index.ts';
import { classify, directoryDocument, signerOf, TASK_ID, World } from '../../security/testing.ts';
import { InferenceGateway, ModelRegistry, SyntheticModel } from '../../src/inference/index.ts';
import { entry, MACHINE, qualification } from '../../src/inference/test/support.ts';
import { appendRevocation, ingest, type LedgerEntry } from '../../src/intake/index.ts';
import { runIntake } from '../../src/intake/cli.ts';
import { allowRag, AS_OF, config, keyOf, observe, PURPOSE, tabsOf } from '../../src/intake/test/synthetic.ts';
import { BudgetLedger, budgetPort, type RateCard } from '../../src/ledger/index.ts';
import { applyRevocations } from '../../src/operations/index.ts';
import { accountGate, assembleContext, fencePort, PlannerEngine, type Authority, type Outcome, type Plan, type PlanStep, type StepLease } from '../../src/planner/index.ts';
import { PROFILES, request, rootTask } from '../../src/planner/testing.ts';
import { ask, EvidenceStore, sourceFromIngest, toRecords } from '../../src/retrieval/index.ts';
import { ToolBroker } from '../../src/tools/index.ts';
import { ToolWorld } from '../../src/tools/testing.ts';
import { newSigner, operationReceipts, signBody, type TrialManifest } from '../../src/runner/index.ts';

const value = <T>(o: Outcome<T>): T => { if (!o.ok) throw new Error(`${o.code}: ${o.message}`); return o.value; };
const refusedAs = (r: ReturnType<typeof assembleContext>): string | null => (r.ok ? null : r.excluded[0]?.code ?? null);
const at = (plan: Plan, i: number): PlanStep => { const s = plan.steps[i]; assert.ok(s); return s; };
const CHEAP: RateCard = { id: 'cheap', version: 1, currency: 'USD', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-01-15T00:00:00.000Z', maxInputTokens: null, source: 'synthetic', evidenceDigest: digestOf('synthetic'), rates: { input_tokens: { micros: 1, per: 1000 }, cached_input_tokens: { micros: 1, per: 1000 }, output_tokens: { micros: 1, per: 1000 }, hardware_ms: { micros: 1, per: 1000 }, energy_mwh: { micros: 1, per: 1000 } } };

/** The planner, the policy engine and the ledger over one database, each using the real other. */
class System {
  readonly w = new World();
  readonly policy: PolicyEngine;
  readonly planner: PlannerEngine;
  readonly ledger: BudgetLedger;
  #n = 0;
  constructor() {
    const { db, clock } = this.w;
    const ports: { planner?: PlannerEngine } = {};
    this.policy = new PolicyEngine({
      db, clock, policy: this.w.policy, directory: parseDirectory(directoryDocument()), signer: signerOf('policy:kernel'), classify, budget: this.w.budget,
      fence: { refusal: (use) => (ports.planner ? fencePort(ports.planner).refusal(use) : 'PLANNER_MISSING') },
    });
    this.ledger = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: (d) => this.isAuthentic(d) });
    this.ledger.addRateCard(CHEAP);
    const authority: Authority = { mayDecide: (id, action) => this.policy.mayDecide(id, action), isAuthentic: (d) => this.isAuthentic(d) };
    this.planner = new PlannerEngine({ db, clock, project: PROJECT, policyVersion: POLICY, authority, budget: accountGate((id) => this.ledger.account(id)) });
    ports.planner = this.planner;
  }
  /** The signed record itself, not only one with the same id. `plannerAuthority()` in #47 does not compare the digest yet. */
  isAuthentic(d: Decision): boolean { const known = this.policy.usableDecision(d.id); return known.ok && known.decision.digest === d.digest; }
  sign(subject: { id: string; digest: string }, action: string, kind: 'Artifact' | 'Task' = 'Artifact', over: Partial<Decision> = {}): Decision {
    const { decision, attestation } = this.w.decide({ kind, id: subject.id, digest: subject.digest }, { decisionType: 'task_authorization', actions: [action], ...over } as never);
    const admitted = this.policy.admitDecision(decision, attestation);
    assert.ok(admitted.ok, JSON.stringify(admitted));
    return decision;
  }
  propose(over: Partial<Parameters<PlannerEngine['propose']>[0]> = {}): Plan { return value(this.planner.propose({ ...request(rootTask()), ...over })); }
  fund(plan: Plan, root: Task = rootTask()): void {
    for (const t of [root, ...plan.steps.map((s) => s.task)]) this.ledger.open({ task: t, maxCalls: t === root ? 40 : 10, decision: this.sign({ id: t.id, digest: String(t.digest) }, 'budget.reserve', 'Task', { taskId: t.id, decisionType: 'budget' }) });
  }
  approve(plan: Plan): Decision { const d = this.sign(plan, 'plan.run'); value(this.planner.authorize({ requestId: `approve-${++this.#n}`, planId: plan.id, decision: d })); return d; }
  start(s: PlanStep): Outcome<StepLease> { return this.planner.start({ requestId: `start-${++this.#n}`, taskId: s.task.id, actorId: s.assignee, ttlMs: 60_000 }); }
  finish(s: PlanStep, lease: StepLease, approval: Decision): void {
    const now = nowUtc(this.w.clock);
    const receipt = seal<'OperationReceipt'>({
      kind: 'OperationReceipt', id: deriveId('rcp', s.task.id, lease.attempt), project: PROJECT, taskId: s.task.id, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: now, actor: actor('tool', 'synthetic'), links: [], operation: 'step.run', idempotencyKey: `${s.task.id}:${lease.attempt}`,
      attempt: lease.attempt, status: 'succeeded', effect: 'none', startedAt: now, finishedAt: now, authorization: linkTo('authorized_by', approval), fence: lease.fence, inputDigest: String(s.task.digest) as Digest, outputDigest: digestOf(s.key), exitCode: 0, cost: { currency: 'USD', state: 'settled', reservedMicros: 1, billedMicros: 1 }, error: null, evidenceState: 'observed',
    });
    value(this.planner.submit({ requestId: `submit-${++this.#n}`, taskId: s.task.id, actorId: s.assignee, fence: lease.fence, receipt, usage: { inputTokens: 1, outputTokens: 1 } }));
  }
}
const revoke = (s: System, target: Parameters<World['revocation']>[0], by = 'human:approver-1'): void => { const r = s.w.revocation(target, by); assert.ok(s.policy.revoke(r.revocation, r.attestation).ok); };

test('planner and policy engine: only the signed decision itself starts work, and revoking it stops the writer', () => {
  const s = new System();
  const plan = s.propose();
  s.fund(plan);
  const harmless = s.sign({ id: deriveId('art', 'harmless'), digest: digestOf('harmless') }, 'grant.issue');
  const { schemaVersion: _v, digest: _d, ...body } = harmless;
  const forged = seal<'Decision'>({ ...body, subject: { rel: 'subject', kind: 'Artifact', id: plan.id, digest: plan.digest }, actions: ['plan.run'] });
  const refused = s.planner.authorize({ requestId: 'forged', planId: plan.id, decision: forged });
  assert.equal(refused.ok ? 'OK' : refused.code, 'NOT_AUTHENTIC');
  const approval = s.approve(plan);
  const [map, change] = [at(plan, 0), at(plan, 1)];
  s.finish(map, value(s.start(map)), approval);
  const { fence } = value(s.start(change));
  const write = (): string | null => s.planner.writeRefusal({ taskId: change.task.id, actorId: change.assignee, fence, path: change.task.writePaths[0] ?? '' });
  assert.equal(write(), null);
  revoke(s, { type: 'decision', id: approval.id });
  assert.equal(write(), 'NOT_AUTHENTIC');
});

test('policy engine and planner fence: a patch needs a grant and the current lease', () => {
  const s = new System();
  const plan = s.propose();
  s.fund(plan);
  const approval = s.approve(plan);
  const [map, change] = [at(plan, 0), at(plan, 1)];
  const path = change.task.writePaths[0] ?? '';
  const grant: CapabilityGrant = s.w.grant(change.assignee, { taskId: change.task.id, capabilities: ['patch.write'], resources: [{ type: 'path', id: path }], dataClasses: ['public_source'] });
  assert.ok(s.policy.admitGrant(s.w.bundle(grant)).ok);
  const patch = (fence: number): string => { const v = s.policy.authorize(s.w.signed(grant, 'patch.write', { type: 'path', id: path, dataClass: 'public_source' }, { fence })); return v.allowed ? 'ALLOWED' : v.code; };
  assert.equal(patch(1), 'FENCE_STALE', 'a grant alone is not enough');
  s.finish(map, value(s.start(map)), approval);
  const { fence } = value(s.start(change));
  assert.equal(patch(fence), 'ALLOWED');
  assert.equal(patch(fence + 1), 'FENCE_STALE');
  s.planner.halt({ actorId: 'human:operator-1', reason: 'Test.' });
  assert.equal(patch(fence), 'FENCE_STALE');
});

test('a project stop in the policy engine ends the plan, and no earlier decision revives it', () => {
  const s = new System();
  const plan = s.propose();
  s.fund(plan);
  s.approve(plan);
  s.w.clock.advance(1);
  revoke(s, { type: 'project', id: PROJECT }, 'agent:reader-1');
  assert.equal(s.start(at(plan, 0)).ok, false);
});

test('planner, ledger and gateway: a step starts only with a funded account, and its model call is paid from it once', async () => {
  const s = new System();
  const plan = s.propose();
  s.approve(plan);
  const map = at(plan, 0);
  assert.equal(s.start(map).ok, false, 'no account');
  s.fund(plan);
  const lease = value(s.start(map));
  assert.ok(lease.budget.costMicros > 0);
  assert.equal(s.ledger.account(map.task.id).reserved.costMicros, 0, 'the planner holds nothing, so operations can');
  const model = entry('local-a');
  const registry = new ModelRegistry();
  registry.register(model);
  registry.qualify(qualification(model));
  const gateway = new InferenceGateway({ policyVersion: POLICY, clock: s.w.clock, registry, ledger: s.ledger, authorizer: { authorize: () => ({ allowed: true, reason: 'fixture', humanReviewed: false }), rightsValid: () => true }, adapters: new Map([[model.id, new SyntheticModel(model, () => 'synthetic answer')]]), hardwareProfile: MACHINE, capacityBytes: 100 });
  const result = await gateway.run({
    requestId: 'req-1', taskId: map.task.id, taskDigest: map.task.digest as Sha256Digest, idempotencyKey: `gateway:${map.task.id}`, attempt: 1, capability: 'generate', taskClass: 'planning', sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 500_000, wallMs: 5000,
    input: { kind: 'chat', messages: [{ role: 'user', content: 'map the synthetic change' }], output: { kind: 'text' }, maxOutputTokens: 100, temperatureMilli: 0, seed: 1 },
  });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  const account = s.ledger.account(map.task.id);
  assert.ok(account.used.costMicros > 0 && account.used.calls === 1);
});

test('retrieval, planner and operations: cited research reaches a plan, and a withdrawal removes it', async () => {
  const s = new System();
  const line = 'The relay queue retries a failed delivery at most 5 times.';
  const bytes = new Uint8Array(Buffer.from(`# Relay study\n\n${line}\n`));
  const decisions = allowRag(1);
  const { manifest } = runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [observe(1, { contentDigest: sha256(bytes) as never })], decisions }));
  let revocations: LedgerEntry[] = [];
  const { sources } = await ingest({ manifest, decisions, revocations: () => revocations, now: () => AS_OF, reader: { read: async () => ({ revision: 'r1', trashed: false, mimeType: 'text/markdown', body: bytes }) } });
  const store = new EvidenceStore(':memory:');
  store.putDecisions(decisions);
  for (const x of sources) store.putSource(sourceFromIngest(x, 'engineering', AS_OF), { purpose: PURPOSE, now: AS_OF, ledger: revocations });
  const options = { store, reader: { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research' as const] }, now: () => AS_OF, ledger: () => revocations };
  const question = 'How often does the relay queue retry a failed delivery?';
  const answer = await ask(question, options);
  const root = rootTask();
  const records = toRecords(answer, { project: PROJECT, taskId: root.id, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: s.w.now(), actor: actor('agent', 'reader-1'), repository: 'AxalNetwork/StudioOS' });
  assert.ok(records.sources.length && records.claims.length);
  const plan = s.propose({ sources: records.sources, claims: records.claims });
  assert.equal(plan.uncertainClaims[0]?.state, 'reported', 'research stays a report, not a fact');

  const source = records.sources[0];
  assert.ok(source);
  const kind = 'research_register' as const;
  const profile = [...PROFILES.values()].find((p) => p.context.includes(kind));
  assert.ok(profile);
  const text = answer.claims[0]?.citations[0]?.quote ?? '';
  const context = (item: typeof source, revoked = false) => assembleContext({ task: root, profile, evidence: [{ source: item, kind, text, priority: 1 }], maxTokens: 1000, isRevoked: () => revoked });
  // Known gap: #48 hashes the JSON form of the quote, not its text, so its sources are refused. When it is fixed, this line fails: delete it and `exact`.
  assert.equal(refusedAs(context(source)), 'CONTENT_CHANGED');
  const { schemaVersion: _v, digest: _d, ...body } = source;
  const exact = seal<'SourceRef'>({ ...body, contentDigest: sha256(text) });
  assert.ok(context(exact).ok);
  assert.equal(context(exact, true).ok, false);

  revocations = appendRevocation(revocations, { sourceKey: keyOf(1), uses: 'all', reason: 'withdrawn', actor: 'owner', at: AS_OF });
  assert.equal((await ask(question, options)).status, 'abstained');
  const removed = applyRevocations(s.w.db, { project: PROJECT, policyVersion: POLICY, clock: s.w.clock, actorId: 'human:operator-1', revocations: { project: PROJECT, asOf: s.w.now(), revoked: records.sources.map((r) => r.id) } });
  assert.deepEqual(removed.cancelledPlans, [plan.id]);
  assert.ok(records.claims.every((c) => removed.removed.includes(c.id)));
});

test('runner and planner: a signed trial becomes evidence that the contracts accept', () => {
  const now = '2026-12-24T12:00:00.000Z';
  const { signer } = newSigner('runner-1');
  const step = { phase: 'after', name: 'oracle', kind: 'oracle', argv: ['node'], cwd: '.', envNames: [], timeoutMs: 1000, result: { status: 'exited', exitCode: 0, startedAt: now, finishedAt: now }, tests: null, issues: [] };
  const manifest = { schemaVersion: 'axal.trial/1', digests: { base: digestOf('b'), oracle: digestOf('o'), change: digestOf('c'), after: digestOf('a') }, startedAt: now, finishedAt: now, steps: [step] } as unknown as TrialManifest;
  const [only] = operationReceipts(signBody(manifest, signer), { project: PROJECT, taskId: rootTask().id, sourceSha: SOURCE_SHA, policyVersion: POLICY, actor: actor('tool', 'test-runner'), authorization: null });
  assert.ok(only);
  assert.deepEqual([only.receipt.fence, only.receipt.effect, only.receipt.status], [null, 'none', 'succeeded'], 'the planner accepts exactly this shape as review evidence');
});

test('tool broker, policy engine and ledger: a tool call is paid from the account, and a crash keeps its money held', async () => {
  const t = new ToolWorld((x) => ({ ...x, cost: { currency: 'USD', micros: 5 } }));
  const { clock, db } = t.world;
  const ledger = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
  const paidBy = task({ id: TASK_ID, taskId: TASK_ID, createdAt: nowUtc(clock), budget: { ...task().budget, maxCostMicros: 1000 } });
  ledger.open({ task: paidBy, maxCalls: 10, decision: decision({ taskId: TASK_ID, decisionType: 'budget', subject: linkTo('subject', paidBy), actions: ['budget.reserve'] }) });
  Object.assign(t.world.budget, budgetPort(ledger));
  const tool = [...t.registrations.values()].find((r) => r.effect === 'read' && r.cost.micros > 0);
  assert.ok(tool);
  const first = await t.broker.call(t.call(tool.id));
  assert.ok(first.ok, first.ok ? "" : first.code);
  assert.deepEqual([ledger.account(TASK_ID).used.costMicros, ledger.account(TASK_ID).reserved.costMicros], [tool.cost.micros, 0]);

  // The process dies while the server is thinking: the first broker never hears back, and a new one recovers.
  t.server.behaviour = () => new Promise(() => {});
  const crash = new AbortController();
  const lost = t.broker.call(t.call(tool.id), crash.signal);
  const next = new ToolBroker({ db, clock, engine: t.world.engine, registry: t.registry, connections: t.connections, transport: t.server });
  assert.deepEqual(next.recover(), { released: 1, unknown: 0 });
  // Known gap (#13): recovery settles the operation, not its money. Nothing is overspent, but the account can never close.
  assert.ok(ledger.account(TASK_ID).reserved.costMicros > 0);
  assert.throws(() => ledger.close(TASK_ID), { code: 'ACCOUNT_BUSY' });
  crash.abort();
  await lost;
});

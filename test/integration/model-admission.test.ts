/** From an operator's pin and signed evidence to a model that the gateway may use, and back (#139). Everything is invented. */
import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveId, digestOf, linkTo, ManualClock, openDatabase, RecordStore, type Sha256Digest } from '#shared';
import { reviewedProfileFixture } from '../../bench/qualification/test/support.ts';
import { statementDigest, type QualificationDecision, type ReadinessInput, type ResultRef, type ResultReview } from '../../bench/qualification/index.ts';
import { withdrawnAuthority } from '../../security/index.ts';
import { directoryDocument, POLICY, PROJECT, World } from '../../security/testing.ts';
import { decision as budgetDecision, task } from '#test-support/records';
import { HostMemory, InferenceGateway, SyntheticModel, type GatewayRequest, type ModelRegistry, type SyntheticReply } from '../../src/inference/index.ts';
import { card } from '../../src/inference/test/support.ts';
import { BudgetLedger } from '../../src/ledger/index.ts';
import { createSnapshot, ModelAdmission, restoreSnapshot, STATE_FILE, type ModelEvidence } from '../../src/operations/index.ts';
import { AdmissionWorld, GATE_ID, localEntry, PACK, TIER } from './admission-world.ts';

const evidenceOf = (a: AdmissionWorld): ModelEvidence => ({ readiness: structuredClone(a.evidence), signatures: a.signatures });
const eligible = (r: ModelRegistry, a: AdmissionWorld): boolean => r.latest(a.entry.id, 'planning', TIER, 'codebase_reasoning')?.verdict === 'qualified' && r.get(a.entry.id) !== undefined;
function admitted(): { a: AdmissionWorld; m: ModelAdmission } {
  const a = new AdmissionWorld(); a.usePin(); a.complete();
  const m = a.admission(); m.update(evidenceOf(a));
  assert.ok(eligible(m.registry, a), JSON.stringify(m.report()));
  return { a, m };
}
/** What the report says after one change to a complete story. */
function after(change: { entry?: Parameters<typeof localEntry>[0]; result?: Partial<ResultRef>; review?: Partial<ResultReview>; decision?: Partial<QualificationDecision>; admission?: object; edit?: (x: ReadinessInput, a: AdmissionWorld) => void; world?: World }): string[] {
  const a = new AdmissionWorld(change.world ? { w: change.world } : {}); a.usePin(); a.complete(change);
  change.edit?.(a.evidence, a);
  const m = a.admission(change.admission), report = m.update(evidenceOf(a));
  assert.equal(report.admitted, 0);
  assert.equal(eligible(m.registry, a), false);
  return [...(report.model === null ? [] : [report.model]), ...report.results.flatMap((r) => r.reasons)];
}

test('only the exact approved use is admitted', () => {
  const { a, m } = admitted();
  const q = m.registry.latest(a.entry.id, 'planning', TIER, 'codebase_reasoning')!;
  assert.deepEqual([q.id, q.reviewId, q.acceptedPpm, q.suiteDigest, q.origin], ['run-1', 'rev_synthetic1', 950_000, PACK, 'measured']);
  assert.equal(q.expiresAt, a.evidence.decisions[0]!.expiresAt, 'the shortest permission counts');
  for (const other of [m.registry.latest(a.entry.id, 'planning', TIER), m.registry.latest(a.entry.id, 'planning', TIER, 'engineering_planning'), m.registry.latest(a.entry.id, 'triage', TIER, 'codebase_reasoning'), m.registry.latest(a.entry.id, 'planning', 'small-24', 'codebase_reasoning'), m.registry.latest('another', 'planning', TIER, 'codebase_reasoning')]) assert.equal(other, undefined);
  // The view cannot be filled by hand, and changing what it returned changes nothing.
  assert.throws(() => m.registry.qualify(q), { code: 'ADMISSION_ONLY' });
  assert.throws(() => m.registry.register(a.entry), { code: 'ADMISSION_ONLY' });
  m.registry.models()[0]!.entry.contextTokens = 1;
  assert.equal(m.registry.get(a.entry.id)!.entry.contextTokens, 8192);
});

test('it is off by default, and the evidence in Git admits nothing', () => {
  assert.ok(after({ admission: { enabled: undefined } }).includes('ADMISSION_DISABLED'));
  const a = new AdmissionWorld(); a.usePin();
  const m = a.admission();
  const published = JSON.parse(readFileSync(new URL('../../bench/qualification/readiness.json', import.meta.url), 'utf8')) as ReadinessInput;
  assert.deepEqual([m.update({ readiness: published, signatures: new Map() }).admitted, eligible(m.registry, a)], [0, false]);
  const synthetic = localEntry({ locality: 'synthetic', source: null, runtime: { name: 'synthetic', version: '1' } });
  assert.throws(() => a.admission({ entry: synthetic }), { code: 'MODEL_NOT_LOCAL' });
});

test('an id of a review, or a review by the wrong person, qualifies nothing', () => {
  const cases: [string, Parameters<typeof after>[0], string][] = [
    ['an invented review id', { edit: (_x, a) => { a.signatures.delete(statementDigest(a.evidence.reviews[0]!)); } }, 'NOT_VERIFIED'],
    ['no review', { edit: (x) => { x.reviews = []; } }, 'REVIEW_MISSING'],
    ['an unknown verifier', { edit: (x, a) => { const r = x.reviews[0]!; const signature = a.signatures.get(statementDigest(r))!; r.by = 'agent:nobody'; a.signatures.set(statementDigest(r), { ...signature, principalId: 'agent:nobody', digest: statementDigest(r) }); } }, 'NOT_VERIFIED'],
    ['the same controller', { review: { by: 'agent:reviewer-same-controller', controller: 'org:engineering' } }, 'REVIEWER_NOT_INDEPENDENT'],
    ['the same controller under another name', { review: { by: 'agent:reviewer-same-controller', controller: 'org:independent' } }, 'NOT_VERIFIED'],
    ['a decision by who reviews', { decision: { by: 'agent:reviewer-1', controller: 'org:independent' } }, 'DECIDER_NOT_INDEPENDENT'],
    ['no decision', { edit: (x) => { x.decisions = []; } }, 'DECISION_MISSING'],
    ['a decision about another kind of work', { decision: { specialty: 'security_review' } }, 'DECISION_OF_ANOTHER_USE'],
  ];
  for (const [name, change, reason] of cases) assert.ok(after(change).includes(reason), `${name}: ${after(change).join()}`);
  assert.throws(() => after({ edit: (x) => { x.context = 'test'; } }), { code: 'TEST_EVIDENCE' });
  assert.throws(() => after({ result: { origin: 'synthetic' } }), { code: 'READINESS_INVALID' });
});

test('hardware, runtime, rights, gates and the sealed set are facts of the host, not claims of the file', () => {
  const cases: [string, Parameters<typeof after>[0], string][] = [
    ['another class of machine', { admission: { hardwareTier: 'small-24' } }, 'OTHER_HARDWARE'],
    ['another runtime', { result: { runtime: { name: 'mlx-lm', version: '0.9.0' } } }, 'OTHER_RUNTIME'],
    ['another right to use it', { result: { rights: { decisionId: 'dec_other', expiresAt: null } } }, 'OTHER_RIGHTS'],
    ['no signed gates', { admission: { signedGates: [] } }, 'GATES_NOT_APPROVED'],
    ['changed critical policy', { result: { criticalEvidence: { policy: digestOf('other policy'), evidence: digestOf('fixture') } } }, 'CRITICAL_EVIDENCE_MISSING'],
    ['a run begun before the gate signature', { result: { gateProfile: reviewedProfileFixture('codebase_reasoning', '2026-12-22T00:00:00.000Z').gateProfile } }, 'GATES_NOT_APPROVED'],
    ['newer gates', { admission: { gatesRevision: 2 }, edit: (x) => { x.gatesRevision = 1; } }, 'GATES_CHANGED'],
    ['a sealed set that only the file accepts', { admission: { acceptedPacks: [] }, edit: (x) => { x.packs = [{ digest: PACK, state: 'accepted' }]; } }, 'PACK_NOT_ACCEPTED'],
    ['a sealed set that was used up', { edit: (x) => { x.packs = [{ digest: PACK, state: 'spent' }]; } }, 'PACK_SPENT'],
    ['other settings', { result: { modelDigest: digestOf('other settings') }, edit: (x) => { x.models = [{ modelId: 'rehearsal-small', digest: digestOf('other settings') }]; } }, 'MODEL_CHANGED'],
    ['a run after now', { result: { measuredAt: '2026-12-25T00:00:00.000Z' }, edit: (x) => { x.asOf = '2027-01-01T00:00:00.000Z'; } }, 'MEASURED_LATER'],
  ];
  for (const [name, change, reason] of cases) assert.ok(after(change).includes(reason), `${name}: ${after(change).join()}`);
});

test('the pin has to name these files, be approved, and match the disk', () => {
  const { a, m } = admitted();
  a.disk = digestOf('swapped');
  assert.deepEqual([m.report().model, eligible(m.registry, a)], ['MODEL_CHANGED', false]);
  a.disk = null;
  assert.deepEqual([m.report().model, eligible(m.registry, a)], ['MODEL_MISSING', false]);
  a.disk = undefined;
  assert.ok(eligible(m.registry, a), 'a missing disk withdraws nothing for good');
  // A pin that differs in one part only is another pin.
  for (const part of [{ modelId: 'another-name' }, { revision: 'd'.repeat(40) }, { manifestDigest: digestOf('others') }]) {
    const b = new AdmissionWorld(); b.usePin({ ...b.pin, ...part }); b.complete();
    assert.deepEqual([b.admission().update(evidenceOf(b)).model, eligible(b.admission().registry, b)], ['PIN_OF_ANOTHER_MODEL', false], Object.keys(part)[0]);
  }
  // The operator moves on to other files. The evidence of the first model does not follow.
  const other = { ...a.pin, revision: 'c'.repeat(40), manifestDigest: digestOf('other weights') };
  a.usePin(other);
  assert.deepEqual([m.report().model, eligible(m.registry, a)], ['PIN_OF_ANOTHER_MODEL', false]);
  assert.equal(m.registry.get(a.entry.id), undefined);
  // Going back to the first pin is a decision that still holds, and so is the evidence.
  assert.equal(a.pins.rollback('REGRESSION').revision, a.pin.revision);
  assert.ok(eligible(m.registry, a));
  assert.throws(() => a.pins.rollback('REGRESSION'), { code: 'NO_ROLLBACK_TARGET' });
  assert.deepEqual([m.report().model, eligible(m.registry, a)], ['NO_MODEL', false]);
});

test('each withdrawal counts at the next read, in this view and in one that was opened before', () => {
  const steps: [string, (x: { a: AdmissionWorld; m: ModelAdmission }) => void][] = [
    ['the result', ({ m }) => { m.withdraw('run-1'); }],
    ['the review', ({ m }) => { m.withdraw('rev_synthetic1'); }],
    ['the decision', ({ m }) => { m.withdraw('dec_use1'); }],
    ['the model', ({ a, m }) => { m.withdraw(digestOf(a.entry)); }],
    ['the decision, by the engine', ({ a }) => { assert.ok(a.w.revoke({ type: 'decision', id: 'dec_use1' }).ok); }],
    ['the gate approval', ({ a }) => { assert.ok(a.w.revoke({ type: 'decision', id: GATE_ID }).ok); }],
    ['the reviewer', ({ a }) => { assert.ok(a.w.revoke({ type: 'principal', id: 'agent:reviewer-1' }).ok); }],
    ['who pinned it', ({ a }) => { assert.ok(a.w.revoke({ type: 'principal', id: 'human:approver-1' }).ok); }],
    ['a stop of the project', ({ a }) => { assert.ok(a.w.revoke({ type: 'project', id: PROJECT }, 'agent:reader-1').ok); }],
    ['the end of the permission', ({ a }) => { a.later(20 * 86_400_000); }],
  ];
  for (const [name, withdraw] of steps) {
    const x = admitted(), second = x.a.admission(); second.update(evidenceOf(x.a));
    assert.ok(eligible(second.registry, x.a));
    withdraw(x);
    assert.deepEqual([eligible(x.m.registry, x.a), eligible(second.registry, x.a)], [false, false], name);
    // The same evidence again, also after a restart, does not bring it back.
    const restarted = x.a.admission();
    assert.equal(eligible(restarted.registry, x.a), false, `${name}: nothing is admitted before the evidence is read again`);
    assert.equal(restarted.update(evidenceOf(x.a)).admitted, 0, name);
  }
});

test('a later rejection or failure stays, also when an older copy of the evidence comes back', () => {
  const rejected = admitted(), old = evidenceOf(rejected.a);
  rejected.a.review(rejected.a.evidence.results[0]!, { reviewId: 'rev_no', by: 'human:passer-by', controller: 'org:unknown', verdict: 'rejected' });
  assert.equal(rejected.m.update(evidenceOf(rejected.a)).admitted, 0);
  assert.deepEqual(rejected.m.update(old).results[0]!.reasons, ['REVIEW_REJECTED']);

  const failed = admitted(), before = evidenceOf(failed.a);
  failed.a.later(3_600_000);
  failed.a.result({ gatesPassed: false, accepted: 3, packDigest: digestOf('another pack'), measuredAt: failed.a.w.now() });
  assert.equal(failed.m.update(evidenceOf(failed.a)).admitted, 0);
  assert.deepEqual(failed.a.admission().update(before).results[0]!.reasons, ['FAILED_ON_THIS_USE'], 'in a new process too');
  // A new run on a new set, with its own review and decision, is a new case.
  failed.a.later(3_600_000);
  const pack = digestOf('third pack'), r = failed.a.result({ packDigest: pack, measuredAt: failed.a.w.now() });
  failed.a.later(60_000);
  failed.a.review(r); failed.a.decision(r);
  const again = failed.a.admission({ acceptedPacks: [PACK, pack] });
  assert.equal(again.update(evidenceOf(failed.a)).admitted, 1);
  // An earlier failure on the same sealed set counts too: repeating a run until it passes proves nothing.
  const repeated = admitted(), copy = evidenceOf(repeated.a);
  repeated.a.result({ gatesPassed: false, accepted: 3, measuredAt: '2026-12-24T01:00:00.000Z' });
  assert.equal(repeated.m.update(evidenceOf(repeated.a)).admitted, 0);
  assert.deepEqual(repeated.m.update(copy).results[0]!.reasons, ['FAILED_ON_THIS_USE']);
  // A failure that claims a far date blocks up to now, not for ever.
  const claimed = admitted();
  claimed.a.result({ gatesPassed: false, accepted: 1, packDigest: digestOf('far'), measuredAt: '2027-01-10T00:00:00.000Z' });
  assert.equal(claimed.m.update(evidenceOf(claimed.a)).admitted, 0);
  claimed.a.later(1); const next = claimed.a.result({ packDigest: pack, measuredAt: claimed.a.w.now() }); claimed.a.review(next); claimed.a.decision(next);
  assert.equal(claimed.a.admission({ acceptedPacks: [PACK, pack] }).update(evidenceOf(claimed.a)).admitted, 1);
});

test('evidence that cannot be read leaves no model admitted', () => {
  const { a, m } = admitted();
  assert.throws(() => m.update({ readiness: { ...a.evidence, extra: 1 }, signatures: a.signatures }), { code: 'READINESS_INVALID' });
  assert.deepEqual([m.report().admitted, eligible(m.registry, a)], [0, false]);
  m.update(evidenceOf(a));
  a.w.db.close();
  assert.equal(eligible(m.registry, a), false, 'a state that cannot be read admits nothing');
});

test('dates that contradict each other do not help', () => {
  assert.ok(after({ review: { at: '2026-12-24T09:00:00.000Z' } }).includes('REVIEW_TOO_EARLY'));
  assert.ok(after({ review: { at: '2026-12-24T11:00:00.000Z' } }).includes('NOT_VERIFIED'), 'dated back by an hour');
  assert.ok(after({ decision: { expiresAt: '2026-12-24T12:00:00.000Z' } }).includes('DECISION_EXPIRED'));
  assert.ok(after({ result: { expiresAt: '2026-12-24T11:00:00.000Z' } }).includes('RESULT_EXPIRED'));
  const inactive = directoryDocument(); for (const p of inactive.principals) if (p.id === 'agent:reviewer-1') p.active = false;
  assert.ok(after({ world: new World({ directory: inactive }) }).includes('NOT_VERIFIED'));
});

test('a restored backup admits nothing until people decide again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axal-admission-')); t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const clock = new ManualClock('2026-12-24T12:00:00.000Z');
  const a = new AdmissionWorld({ w: new World({ clock, db: openDatabase(join(dir, STATE_FILE), { clock }) }) });
  new RecordStore(a.w.db, PROJECT);
  // The copy is made before any model was used, so it knows neither the pin nor what is refused later.
  const manifest = await createSnapshot(a.w.db, join(dir, 'b'), { id: 'one', project: PROJECT, clock });
  a.later(1000); a.usePin(); a.complete();
  const evidence = evidenceOf(a), m = a.admission(); m.update(evidence);
  assert.ok(eligible(m.registry, a));
  m.withdraw('dec_use1');
  const withdrawn = withdrawnAuthority(a.w.db);
  a.w.db.close(); a.later(1000);
  const target = join(dir, 'restored.sqlite');
  restoreSnapshot(join(dir, 'b', 'one'), target, { project: PROJECT, policyVersion: POLICY, clock, actorId: 'human:operator-1', approvedDigest: manifest.digest, revocations: { project: PROJECT, asOf: clock_now(clock), revoked: [], authority: withdrawn } });
  a.later(1000);
  const db = openDatabase(target, { clock }); t.after(() => { db.close(); });
  const b = new AdmissionWorld({ w: new World({ clock, db }) }); b.usePin();
  const old = b.admission(), report = old.update(evidence);
  assert.equal(report.model, null, 'the new pin counts');
  assert.deepEqual([report.admitted, report.results[0]!.reasons.includes('REAUTHORIZATION_REQUIRED')], [0, true]);
  b.evidence.results.push(...a.evidence.results); b.evidence.reviews.push(...a.evidence.reviews); for (const [k, s] of a.signatures) b.signatures.set(k, s);
  const again = b.decision(b.evidence.results[0]!, { decisionId: 'dec_again', expiresAt: b.w.now(86_400_000) });
  b.evidence.decisions.push(...a.evidence.decisions);
  assert.equal(old.update(evidenceOf(b)).admitted, 1);
  assert.equal(old.registry.latest(b.entry.id, 'planning', TIER, 'codebase_reasoning')!.expiresAt, again.expiresAt, 'the longer decision from before the restore does not count');
});
const clock_now = (c: ManualClock): string => new Date(c.nowMs()).toISOString();

function served(reply: (x: { a: AdmissionWorld; m: ModelAdmission }) => SyntheticReply) {
  const x = admitted(), { a, m } = x;
  const ledger = new BudgetLedger(a.w.db, { project: PROJECT, policyVersion: POLICY, clock: a.w.clock, isAuthentic: () => true });
  ledger.addRateCard(card('cheap', 1));
  const t = task({ taskId: deriveId('task', 'admission'), budget: { currency: 'USD', maxCostMicros: 1_000_000, maxInputTokens: 100_000, maxOutputTokens: 10_000, maxWallMs: 1_000_000, maxAttempts: 3 } });
  ledger.open({ task: t, maxCalls: 10, decision: budgetDecision({ taskId: t.id, id: deriveId('dec', 'admission'), decisionType: 'budget', subject: linkTo('subject', t), actions: ['budget.reserve'] }) });
  const model = new SyntheticModel(a.entry, () => reply(x));
  const host = new HostMemory(openDatabase(':memory:', { clock: a.w.clock }), { hostId: 'admission-fixture', capacityBytes: 100, clock: a.w.clock });
  const gateway = new InferenceGateway({ policyVersion: POLICY, clock: a.w.clock, registry: m.registry, ledger, authorizer: { authorize: () => ({ allowed: true, reason: 'fixture', humanReviewed: false }), rightsValid: () => true }, adapters: new Map([[a.entry.id, model]]), hardwareProfile: TIER, capacityBytes: 100, host });
  let n = 0;
  const run = (over: Partial<GatewayRequest> = {}) => gateway.run({
    requestId: `req-${n += 1}`, taskId: t.id, taskDigest: t.digest as Sha256Digest, idempotencyKey: `admission:request:${n}`, attempt: 1, capability: 'reason', taskClass: 'planning', specialty: 'codebase_reasoning', sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 900_000, wallMs: 5000,
    input: { kind: 'chat', messages: [{ role: 'user', content: 'plan the synthetic change' }], output: { kind: 'text' }, maxOutputTokens: 100, temperatureMilli: 0, seed: 1 }, ...over,
  });
  return { ...x, model, run, account: () => ledger.account(t.id) };
}

test('the gateway answers with the admitted model, and stops with the permission', async () => {
  const s = served(() => 'synthetic answer');
  assert.equal((await s.run()).status, 'completed');
  assert.equal((await s.run({ specialty: 'security_review', taskClass: 'code_review' })).status, 'refused');
  s.m.withdraw('run-1');
  assert.equal((await s.run()).status, 'refused');
  assert.equal(s.model.calls, 1, 'the model was asked once');
});

test('a withdrawal while the model writes drops the answer and bills the work once', async () => {
  const s = served(({ m }) => { m.withdraw('run-1'); return 'an answer that nobody may see'; });
  const result = await s.run();
  assert.notEqual(result.status, 'completed');
  assert.doesNotMatch(JSON.stringify(result), /nobody may see/);
  const account = s.account();
  assert.deepEqual([account.used.calls, account.reserved.costMicros], [1, 0]);
  assert.ok(account.used.costMicros > 0);
});

test('only this boundary fills a registry outside tests', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = globSync('{src,security,bench,adapters,packages,scripts,drills,eval}/**/*.ts', { cwd: root }).filter((f) => !f.includes('node_modules') && !/(^|\/)(test|testing)\/|\.test\.ts$/.test(f));
  assert.ok(files.length > 100);
  const callers = files.filter((f) => /new ModelRegistry\(|extends ModelRegistry\b|\.qualify\(/.test(readFileSync(join(root, f), 'utf8'))).sort();
  // The simulation of a whole machine (#197, #201) has a registry of its own in memory. All that it qualifies has to be marked as synthetic.
  const simulated = 'bench/models/mixed.ts', real = callers.filter((f) => f !== simulated);
  if (callers.includes(simulated)) { const text = readFileSync(join(root, simulated), 'utf8'); assert.equal(text.split('.qualify(').length, text.split("origin: 'synthetic'").length); assert.doesNotMatch(text, /origin: 'measured'/); }
  assert.deepEqual(real, ['eval/regression/workloads/engine.ts', 'src/operations/admission.ts']);
});

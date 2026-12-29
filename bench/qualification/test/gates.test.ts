import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { HOUR, PROJECT, World } from '../../../security/testing.ts';
import { inspectPack, intakeRefusals, INTAKE_ROLES } from '../../../eval/holdout/index.ts';
import { buildCriticalEvidence, loadGates, profileCritical, profileDigest, profileFor, publishManifest, type GateProfile, type SealedCase } from '../../../eval/spec/index.ts';
import { corpus, freshDevelopment, readPin } from '../../../eval/spec/test/corpus.ts';
import { perfectTrial } from '../../../eval/spec/verify-pack.ts';
import { candidateScope, gradeCandidate, questionsOf, runCandidate, type CandidateBinding, type CandidatePlan, type CandidateRun, type Labelled } from '../../../eval/specialty/index.ts';
import { FILES, LIMITS, setup } from '../../../eval/specialty/test/candidate.support.ts';
import { rateCardDigest } from '../../../src/ledger/index.ts';
import { CARD, SHA } from '../../../eval/specialty/test/candidate.support.ts';
import { runBenchmark, type BenchReport } from '../../models/harness.ts';
import { syntheticBench } from '../../models/synthetic.ts';
import { GATES_PAGE, renderGates } from '../gates-page.ts';
import { addToSnapshot, bundle, gateRefusal, readiness, resultFrom, type GateApproval, type ReadinessInput, type ResultRef, type SignedGates } from '../index.ts';

const PROFILE = profileFor('codebase_reasoning', { split: 'qualification', evidence: 'supplied' });
const EMPTY = JSON.parse(readFileSync(new URL('../readiness.json', import.meta.url), 'utf8')) as ReadinessInput;
const approve = (w: World, over: Partial<GateApproval> = {}, by = 'human:approver-1', p: GateProfile = PROFILE): SignedGates => {
  const approval: GateApproval = { schemaVersion: 'axal.gate-approval/1', approvalId: 'dec_gates0001', project: PROJECT, profile: profileDigest(p), base: digestOf(loadGates()), by, at: w.now(), expiresAt: w.now(48 * HOUR), ...over };
  return { approval, attestation: w.sign(by, 'decision', digestOf(approval)) };
};
const builder = 'agent:writer-1';

test('gates count only with the signature of a person, given before the run', () => {
  const w = new World(), signed = approve(w), early = w.now(-1);
  const at = (s: SignedGates | null, over: { builder?: string; startedAt?: string | null } = {}, p = PROFILE) => gateRefusal(p, s, { builder, startedAt: null, ...over }, w);
  assert.equal(at(signed), null);
  assert.equal(at(signed, { startedAt: w.now(HOUR) }), null);
  const table: [string, ReturnType<typeof at>, string][] = [
    ['nothing', at(null), 'GATES_NOT_APPROVED'], ['after the run began', at(signed, { startedAt: early }), 'GATES_APPROVED_TOO_LATE'], ['dated back', at(approve(w, { at: w.now(-HOUR) }), { startedAt: early }), 'GATES_DATED_WRONG'],
    ['dated back a little', at(approve(w, { at: w.now(-60_000) }), { startedAt: early }), 'GATES_APPROVED_TOO_LATE'], ['dated after the start', at(approve(w, { at: w.now(60_000) }), { startedAt: w.now() }), 'GATES_APPROVED_TOO_LATE'], ['ended', at(signed, { startedAt: w.now(48 * HOUR) }), 'GATES_APPROVAL_EXPIRED'], ['other gates', at(signed, {}, { ...PROFILE, revision: PROFILE.revision + 1 }), 'GATES_CHANGED'], ['other base', at(approve(w, { base: digestOf('x') })), 'GATES_CHANGED'],
    ['changed after signing', at({ ...signed, approval: { ...signed.approval, expiresAt: w.now(49 * HOUR) } }), 'GATES_NOT_SIGNED'], ['signed for a review', at({ ...signed, attestation: w.sign('human:approver-1', 'review', digestOf(signed.approval)) }), 'GATES_NOT_SIGNED'], ['a person who may only read', at(approve(w, {}, 'human:observer-1')), 'GATES_APPROVER_NOT_ALLOWED'],
    ['an agent', at(approve(w, {}, 'agent:reviewer-1')), 'GATES_NOT_APPROVED'], ['another project', at(approve(w, { project: 'other' })), 'GATES_NOT_APPROVED'], ['an unknown field', at(approve(w, { note: 'x' } as never)), 'GATES_NOT_APPROVED'], ['an unknown builder', at(signed, { builder: 'agent:nobody' }), 'GATES_APPROVER_NOT_INDEPENDENT'], ['his own work', at(signed, { builder: 'human:approver-1' }), 'GATES_APPROVER_NOT_INDEPENDENT'],
    ['gates that break the rules', at(signed, {}, { ...PROFILE, gates: [] }), 'GATES_INVALID'],
  ];
  for (const [name, got, expected] of table) assert.equal(got, expected, name);
  w.revoke({ type: 'decision', id: 'dec_gates0001' }); assert.equal(at(signed), 'GATES_APPROVAL_REVOKED');
});

test('the page is the generated one', () => { assert.equal(readFileSync(GATES_PAGE, 'utf8'), renderGates()); });

const answer = (c: Labelled): string => { const s = perfectTrial(c.prompt, c.gold).submission!; return JSON.stringify({ abstained: s.abstained, reason: s.abstentionReason, facts: s.facts.map((f) => ({ key: f.key, value: f.value, citations: f.citations.map(({ path, startLine, endLine }) => ({ path, startLine, endLine })) })) }); };
/** From a set to a graded run, with a scripted model that knows every answer. */
async function world(size = 60, reply: (c: Labelled, i: number) => string = answer, asked = size) {
  const made = corpus(PROFILE, size), pack = made.pack.cases.slice(0, asked).map((c: SealedCase): Labelled => ({ prompt: c.prompt, gold: c.gold, files: FILES }));
  const h = setup(pack.map(reply), { pack, repeats: 3, read: readPin, maxCostMicros: 1e9 });
  const binding: CandidateBinding = { profile: PROFILE, pack: made.manifest.packCommitment, selection: digestOf('selection'), classes: digestOf(made.classes) };
  const plan: CandidatePlan = { ...h.plan, binding };
  const scope = candidateScope(plan, readPin, { entry: h.entry, hardware: { profile: 'synthetic-machine', totalBytes: 68_719_476_736 }, rateCardDigest: rateCardDigest(CARD(h.w.now(), h.w.now(24 * HOUR))), maxCostMicros: 1e9, sourceSha: SHA, notBefore: h.w.now(), expiresAt: h.w.now(24 * HOUR) });
  const approval = h.sign(scope), signed = approve(h.w), run = await runCandidate(h.options(approval, { plan }));
  return { h, made, pack, plan, binding, approval, signed, run, by: { binding, classes: made.classes, sealed: { manifest: made.manifest, pack: made.pack } }, host: h.host(approval) };
}

test('sixty invented cases go from intake to a result that still qualifies nothing', async () => {
  const x = await world(), { h, made, run, host, by } = x;
  // Intake, with test keys of three controllers.
  const roles = { author: 'system:publisher-1', custodian: 'tool:test-runner', reviewer: 'agent:reviewer-1' };
  const s = inspectPack({ project: PROJECT, profile: PROFILE, ...made, roles, known: [], used: [], ...freshDevelopment(), read: readPin, clock: h.w.clock }).statement!;
  const intake = { statement: s, attestations: Object.fromEntries(INTAKE_ROLES.map((r) => [r, h.w.sign(roles[r], 'review', digestOf(s))])) };
  assert.deepEqual(intakeRefusals(intake, { profile: PROFILE, manifest: made.manifest, used: [], builder }, h.w), []);
  const grade = gradeCandidate(run, x.pack, readPin, host, by);
  assert.deepEqual([grade.unconfirmed, grade.planned, grade.profile!.state, grade.profile!.reasons, run.binding!.profile], [[], 180, 'pass', [], profileDigest(PROFILE)]);
  for (const c of made.pack.cases.slice(0, 5)) assert.ok(!JSON.stringify(h.seen).includes(c.gold.family) && !JSON.stringify(h.seen).includes(c.prompt.caseId));
  assert.ok(!JSON.stringify(h.seen).includes(profileDigest(PROFILE)) && !JSON.stringify(h.seen).includes('adversarial'), 'the model learns nothing about its gates');

  const { digest: _, ...raw } = await runBenchmark(syntheticBench({ plan: { rounds: 1, contexts: [8192], parallel: [1], builds: [false] } }));
  const own = JSON.parse(JSON.stringify(raw).replaceAll(`"${raw.models[0]!.entry.id}"`, `"${run.model.entry.id}"`)) as typeof raw, body = { ...own, hardwareProfile: run.hardwareProfile, models: own.models.slice(0, 1).map((m) => ({ ...m, entry: run.model.entry, digest: run.model.digest })) };
  const b = bundle({ run, grade, bench: { ...body, digest: digestOf(body) } as BenchReport, benchUnconfirmed: null, load: { contextTokens: 8192, parallel: 1, build: false }, reviewMicros: 30, meta: { resultId: 'run-1', hardwareTier: 'synthetic-machine', packDigest: made.manifest.packCommitment, expiresAt: '2027-01-15T00:00:00.000Z', producedBy: builder, controller: 'org:engineering' } }, h.w.clock);
  assert.deepEqual([b.result.gatesPassed, b.result.origin, b.result.gateProfile], [true, 'synthetic', { digest: profileDigest(PROFILE), startedAt: run.startedAt }]);
  const snapshot = { ...addToSnapshot(b, EMPTY), models: [{ modelId: b.result.modelId, digest: b.result.modelDigest }], packs: [{ digest: made.manifest.packCommitment, state: 'accepted' as const }] };
  const gatesApproved = (r: ResultRef): boolean => r.gateProfile!.digest === profileDigest(PROFILE) && gateRefusal(PROFILE, x.signed, { builder: r.producedBy, startedAt: r.gateProfile!.startedAt }, h.w) === null;
  const why = (o: object): string[] => readiness(snapshot, o).results[0]!.reasons;
  assert.deepEqual(why({ gatesApproved }).slice(0, 1), ['SYNTHETIC'], 'signed gates, a full set and 180 right answers of a script qualify nothing');
  assert.ok(!why({ gatesApproved }).includes('GATES_NOT_APPROVED'));
  for (const o of [{}, { gatesApproved: () => false }, { gatesApproved: () => 'yes' }, { gatesApproved: () => { throw new Error('x'); } }]) assert.ok(why(o).includes('GATES_NOT_APPROVED'));
  assert.equal(readiness(snapshot, { gatesApproved }).coverage.qualified, 0);
  // The verdict and the report belong together, and neither can be left out.
  const parts = [b.card, { report: b.report, trials: b.trials }, (({ asOf: _a, ...m }) => m)(b.meta)] as const;
  assert.throws(() => resultFrom(...parts), { code: 'READINESS_INVALID' });
  assert.equal(resultFrom(b.card, parts[1], { ...parts[2], packDigest: digestOf('a different pack') }, b.verdict).gatesPassed, false);
  const proof = b.report.critical!, policy = profileCritical(PROFILE)!;
  const receipts = proof.rows.map((r, i) => i === 0 ? { ...r, receipts: [digestOf('unrelated receipt')] } : r);
  const critical = buildCriticalEvidence(policy, proof.pack, receipts);
  const { digest: _report, ...reportBody } = b.report, edited = { ...reportBody, critical }, report = { ...edited, digest: digestOf(edited) };
  const { digest: _card, ...cardBody } = b.card, c = { ...cardBody, evaluationDigest: report.digest };
  const { digest: _verdict, ...verdictBody } = b.verdict!.result;
  const result = { ...verdictBody, reportDigest: report.digest, critical: critical.digest };
  assert.equal(resultFrom({ ...c, digest: digestOf(c) }, { report, trials: b.trials }, parts[2],
    { startedAt: run.startedAt, result: { ...result, digest: digestOf(result) } }).gatesPassed, false);

  for (const result of [{ ...b.verdict!.result, state: 'pass', reasons: ['x'] }, { ...b.verdict!.result, profile: digestOf('x') }]) assert.throws(() => resultFrom(...parts, { result: result as never, startedAt: run.startedAt }), { code: 'READINESS_INVALID' });
});

test('24 perfect answers stay insufficient, and one bad critical answer fails the set', async () => {
  const few = await world(24), g = gradeCandidate(few.run, few.pack, readPin, few.host, few.by);
  assert.deepEqual([g.report.metrics['passRate']!.value, g.profile!.state], [1, 'insufficient']);
  const bad = await world(60, (c, i) => (i === 0 ? '{"abstained":true,"reason":"no","facts":[]}' : answer(c)));
  const f = gradeCandidate(bad.run, bad.pack, readPin, bad.host, bad.by).profile!;
  assert.deepEqual([f.state, f.reasons], ['fail', ['GATE_FAILED criticalCases', 'GROUP_FAILED critical']]);
});

test('gates, set, choice of files and classes cannot change after the run', async () => {
  const x = await world(24), { run, pack, host, by } = x;
  const grade = (over: Partial<typeof by> | null, r: CandidateRun = run) => gradeCandidate(r, pack, readPin, host, over === null ? undefined : { ...by, ...over });
  const other = structuredClone(PROFILE); other.revision += 1;
  for (const binding of [{ ...x.binding, profile: other }, { ...x.binding, pack: digestOf('x') }, { ...x.binding, selection: digestOf('x') }, { ...x.binding, classes: digestOf('x') }]) assert.throws(() => grade({ binding }), { code: 'GATES_CHANGED' });
  assert.throws(() => grade(null), { code: 'GATES_CHANGED' }, 'the general gates cannot come back either');
  assert.throws(() => grade({ classes: { ...by.classes, adversarial: [] } }), { code: 'CASES_CHANGED' });
  // The labels are the frozen ones, all of them, or nothing is graded.
  const relabel = (c: SealedCase, i: number): SealedCase => (i === 0 ? { ...c, gold: { ...c.gold, facts: c.gold.facts.map((f) => ({ ...f, accept: ['easier'] })) } } : c), { manifest, pack: sealed } = by.sealed;
  assert.throws(() => grade({ sealed: { manifest, pack: { ...sealed, cases: sealed.cases.map(relabel) } } }), { code: 'PACK_CHANGED' });
  assert.throws(() => gradeCandidate(run, pack.map((c, i) => ({ ...c, gold: relabel({ ...c, salt: '' }, i).gold })), readPin, host, by), { code: 'CASES_CHANGED' });
  assert.throws(() => gradeCandidate(run, pack.slice(1), readPin, host, by), { code: 'CASES_CHANGED' });
  const again = (over: object) => publishManifest(sealed, { revision: 1, frozenAt: manifest.frozenAt, studioosPin: manifest.studioosPin, gatesDigest: manifest.gatesDigest, outstanding: [], ...over });
  for (const m of [again({ gatesDigest: digestOf('x') }), again({ outstanding: ['review'] })]) assert.throws(() => grade({ sealed: { manifest: m, pack: sealed } }), { code: 'PACK_CHANGED' });
  const part = await world(24, answer, 23);
  assert.throws(() => gradeCandidate(part.run, part.pack, readPin, part.host, part.by), { code: 'CASES_CHANGED' }, 'a run that left one sealed case out');
  const larger = corpus(PROFILE, 25); assert.throws(() => grade({ sealed: { manifest: larger.manifest, pack: larger.pack } }), { code: 'PACK_CHANGED' });
  // Somebody writes other gates into the run as well. Then the signed plan does not fit.
  const { digest: _, ...body } = run, forged = { ...body, binding: { ...run.binding!, profile: profileDigest(other) } };
  assert.deepEqual(grade({ binding: { ...x.binding, profile: other }, sealed: { manifest: again({ gatesDigest: profileDigest(other) }), pack: sealed } }, { ...forged, digest: digestOf(forged) }).unconfirmed, ['PLAN_CHANGED']);
  const longer = { ...body, limits: { ...run.limits, maxOutputTokens: 1 } };
  assert.deepEqual(grade({}, { ...longer, digest: digestOf(longer) }).unconfirmed, ['PLAN_CHANGED']);
});

test('a plan with the wrong gates never starts', () => {
  const made = corpus(PROFILE, 4), pack = made.pack.cases.map((c): Labelled => ({ prompt: c.prompt, gold: c.gold, files: FILES }));
  const plan = (p: GateProfile, over: Partial<CandidateBinding> = {}, repeats = 3): CandidatePlan => ({ specialty: 'codebase_reasoning', questions: questionsOf(pack), repeats, limits: LIMITS, binding: { profile: p, pack: digestOf('p'), selection: digestOf('s'), classes: digestOf('c'), ...over } });
  const h = setup([], { pack, read: readPin });
  const scope = (p: CandidatePlan) => () => candidateScope(p, readPin, { entry: h.entry, hardware: { profile: 'x', totalBytes: 1 }, rateCardDigest: digestOf('r'), maxCostMicros: 1, sourceSha: SHA, notBefore: h.w.now(), expiresAt: h.w.now(HOUR) });
  scope(plan(PROFILE))();
  assert.throws(scope(plan(PROFILE, {}, 1)), { code: 'PROFILE_MISMATCH' });
  assert.throws(scope(plan(profileFor('codebase_reasoning', { split: 'qualification', evidence: 'retrieval' }))), { code: 'PROFILE_MISMATCH' }, 'nobody measures a search here');
  assert.throws(scope(plan(profileFor('codebase_reasoning', { split: 'development', evidence: 'supplied' }))), { code: 'PROFILE_MISMATCH' });
  assert.throws(scope(plan(profileFor('security_review', { split: 'qualification', evidence: 'supplied' }))), { code: 'PROFILE_MISMATCH' });
  assert.throws(scope(plan({ ...PROFILE, gates: [] })), { code: 'PROFILE_INVALID' });
  assert.throws(scope(plan(PROFILE, { classes: 'x' as never })), { code: 'PROFILE_INVALID' });
});

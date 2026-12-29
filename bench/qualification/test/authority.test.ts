import { reviewedProfileFixture } from './support.ts';
/** Signatures, roles and controllers behind a readiness report (#103). All identities and results are synthetic. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import type { Attestation, Purpose } from '../../../security/index.ts';
import { directoryDocument, World, type SyntheticPrincipal } from '../../../security/testing.ts';
import { ModelRegistry, specialtyPreflight } from '../../../src/inference/index.ts';
import { authorityRefusal, readiness, resultDigest, signedAuthority, statementDigest, type QualificationDecision, type ReadinessInput, type ResultRef, type ResultReview } from '../index.ts';

const D = (x: string) => digestOf(x), RUN = '2026-12-24T10:00:00.000Z', AT = '2026-12-24T12:00:00.000Z', LATER = '2027-03-01T00:00:00.000Z';
const result = (over: Partial<ResultRef> = {}): ResultRef => ({
  resultId: 'run-1', modelId: 'small', modelDigest: D('model'), runtime: { name: 'mlx', version: '1.0.0' }, hardwareTier: 'm5-pro-64', specialty: 'security_review', split: 'qualification', packDigest: D('pack'), gatesRevision: 1,
  ...reviewedProfileFixture(over.specialty ?? 'security_review', RUN),
  cardDigest: D('card'), reportDigest: D('report'), trialsDigest: D('trials'), origin: 'measured', cases: 20, accepted: 18, gatesPassed: true, contaminatedTrials: 0, costPerAcceptedMicros: 1, measuredAt: RUN, expiresAt: LATER, producedBy: 'agent:writer-1', controller: 'org:engineering', rights: { decisionId: 'dec_rights', expiresAt: null }, ...over,
});
type Made = { r: ResultRef; review: ResultReview; decision: QualificationDecision; input: ReadinessInput; signatures: Map<string, Attestation>; w: World };
function made(over: { result?: Partial<ResultRef>; review?: Partial<ResultReview>; decision?: Partial<QualificationDecision>; directory?: unknown } = {}): Made {
  const w = new World(over.directory ? { directory: over.directory } : {}), r = result(over.result);
  const review: ResultReview = { reviewId: 'rev_1', subject: resultDigest(r), by: 'agent:reviewer-1', controller: 'org:independent', verdict: 'accepted', at: AT, ...over.review };
  const decision: QualificationDecision = { decisionId: 'dec_use1', subject: resultDigest(r), modelDigest: r.modelDigest, specialty: r.specialty, hardwareTier: r.hardwareTier, by: 'human:approver-1', controller: 'org:owner', at: AT, expiresAt: LATER, ...over.decision };
  const input: ReadinessInput = { schemaVersion: 'axal.readiness-input/1', asOf: '2026-12-25T00:00:00.000Z', context: 'draft', gatesRevision: 1, models: [{ modelId: 'small', digest: D('model') }], packs: [{ digest: D('pack'), state: 'accepted' }], results: [r], reviews: [review], decisions: [decision], withdrawals: [] };
  const signatures = new Map([[statementDigest(review), w.sign(review.by, 'review', digestOf(review))], [statementDigest(decision), w.sign(decision.by, 'decision', digestOf(decision))]]);
  return { r, review, decision, input, signatures, w };
}
const refusals = (m: Made) => [authorityRefusal('review', m.review, m.input, m.signatures, m.w.engine), authorityRefusal('decision', m.decision, m.input, m.signatures, m.w.engine)];
const state = (m: Made) => { const x = readiness(m.input, { gatesApproved: () => true, isAuthentic: signedAuthority(m.input, m.signatures, m.w.engine) }).results[0]!; return [x.state, x.reasons]; };

test('a signed review and a signed decision by the right people count, and only for the signed text', () => {
  const m = made();
  assert.deepEqual([refusals(m), state(m)], [[null, null], ['qualified', []]]);
  for (const change of [(x: ReadinessInput) => { x.reviews[0]!.at = '2026-12-24T12:00:01.000Z'; }, (x: ReadinessInput) => { x.reviews[0]!.reviewId = 'rev_2'; }]) {
    const input = structuredClone(m.input); change(input);
    assert.equal(readiness(input, { gatesApproved: () => true, isAuthentic: signedAuthority(input, m.signatures, m.w.engine) }).results[0]!.state, 'measured');
  }
  const longer = structuredClone(m.input); longer.decisions[0]!.expiresAt = '2027-04-01T00:00:00.000Z';
  assert.deepEqual(readiness(longer, { gatesApproved: () => true, isAuthentic: signedAuthority(longer, m.signatures, m.w.engine) }).results[0]!.reasons, ['NOT_VERIFIED']);
});

test('a signature of another purpose, person or project, and none at all, are refused', () => {
  const swap = (which: 'review' | 'decision', by: SyntheticPrincipal, purpose: Purpose) => { const m = made(); m.signatures.set(digestOf(m[which]), m.w.sign(by, purpose, digestOf(m[which]))); return refusals(m)[which === 'review' ? 0 : 1]; };
  assert.equal(swap('review', 'agent:reviewer-1', 'decision'), 'NOT_SIGNED');
  assert.equal(swap('review', 'agent:writer-1', 'review'), 'NOT_SIGNED');
  assert.equal(swap('decision', 'human:approver-1', 'review'), 'NOT_SIGNED');
  assert.equal(swap('decision', 'human:approver-2', 'decision'), 'NOT_SIGNED');
  const none = made(); none.signatures.clear();
  assert.deepEqual([refusals(none), state(none)], [['NOT_SIGNED', 'NOT_SIGNED'], ['measured', ['NOT_VERIFIED', 'NOT_VERIFIED']]]);
  const foreign = made(); for (const [k, a] of foreign.signatures) foreign.signatures.set(k, { ...a, project: 'another-project' });
  assert.deepEqual(refusals(foreign), ['NOT_SIGNED', 'NOT_SIGNED']);
});

test('the directory decides about roles and controllers, whatever the file claims', () => {
  assert.equal(refusals(made({ review: { by: 'human:observer-1', controller: 'org:observer' } }))[0], 'NOT_AUTHORIZED');
  assert.equal(refusals(made({ review: { by: 'human:approver-1', controller: 'org:owner' } }))[0], 'NOT_AUTHORIZED', 'who approves does not review');
  assert.equal(refusals(made({ decision: { by: 'agent:reviewer-1', controller: 'org:independent' } }))[1], 'NOT_AUTHORIZED');
  assert.equal(refusals(made({ decision: { by: 'human:observer-1', controller: 'org:observer' } }))[1], 'NOT_AUTHORIZED');
  // The reviewer belongs to the producer's controller. The file hides it, or admits it.
  assert.equal(refusals(made({ review: { by: 'agent:reviewer-same-controller', controller: 'org:independent' } }))[0], 'CONTROLLER_MISMATCH');
  assert.equal(refusals(made({ review: { by: 'agent:reviewer-same-controller', controller: 'org:engineering' } }))[0], 'NOT_INDEPENDENT');
  // The producer hides who controls it, so that a colleague looks independent.
  assert.deepEqual(refusals(made({ result: { controller: 'org:elsewhere' }, review: { by: 'agent:reviewer-same-controller', controller: 'org:engineering' } })), ['PRODUCER_UNKNOWN', 'PRODUCER_UNKNOWN']);
  assert.deepEqual(refusals(made({ result: { producedBy: 'agent:nobody' } })), ['PRODUCER_UNKNOWN', 'PRODUCER_UNKNOWN']);
  const inactive = directoryDocument(); for (const p of inactive.principals) if (p.id === 'agent:reviewer-1') p.active = false;
  assert.notEqual(refusals(made({ directory: inactive }))[0], null);
});

test('a statement that was dated back, revoked or is about another result is refused', () => {
  // Signed after the run, but dated as if it came in time, and the other way round.
  const late = made(); late.signatures.set(digestOf(late.review), late.w.sign('agent:reviewer-1', 'review', digestOf(late.review), new ManualClock('2026-12-24T11:54:59.000Z')));
  assert.equal(refusals(late)[0], 'DATED_WRONG');
  const near = made(); near.signatures.set(digestOf(near.review), near.w.sign('agent:reviewer-1', 'review', digestOf(near.review), new ManualClock('2026-12-24T11:55:00.000Z')));
  assert.equal(refusals(near)[0], null);
  const m = made(), other = { ...m.review, subject: D('other') };
  assert.equal(authorityRefusal('review', other, m.input, new Map([[digestOf(other), m.w.sign('agent:reviewer-1', 'review', digestOf(other))]]), m.w.engine), 'RESULT_UNKNOWN');
  const engine = (type: string, id: string) => ({ project: m.w.engine.project, directory: m.w.engine.directory, signatureRefusal: m.w.engine.signatureRefusal.bind(m.w.engine), isRevoked: (t: string, i: string) => t === type && i === id });
  assert.equal(authorityRefusal('decision', m.decision, m.input, m.signatures, engine('decision', 'dec_use1')), 'REVOKED');
  assert.equal(authorityRefusal('decision', m.decision, m.input, m.signatures, engine('decision', 'dec_other')), null);
});

test('a rejection wins over any number of signed acceptances and a signed decision', () => {
  const m = made(); m.input.reviews.push({ reviewId: 'rev_9', subject: resultDigest(m.r), by: 'human:passer-by', controller: 'org:unknown', verdict: 'rejected', at: AT });
  assert.deepEqual(state(m), ['failed', ['REVIEW_REJECTED']]);
  m.input.withdrawals.push({ target: 'run-1', at: AT });
  assert.deepEqual(state(m), ['withdrawn', ['WITHDRAWN', 'REVIEW_REJECTED']]);
});

test('a report that says qualified changes neither the registry nor what the gateway would allow', () => {
  const m = made(), report = readiness(m.input, { gatesApproved: () => true, isAuthentic: signedAuthority(m.input, m.signatures, m.w.engine) });
  assert.deepEqual([report.coverage.qualified, report.grants], [1, 'nothing']);
  const registry = new ModelRegistry();
  const asked = { specialty: 'security_review' as const, project: 'model', commit: 'a'.repeat(40), profile: null, taskType: 'review', mapping: null, policy: null, policyRevision: 'p', sources: [], model: { id: 'small', digest: D('model') }, registry, hardwareProfile: 'm5-pro-64' as const };
  const gates = specialtyPreflight(asked, m.w.clock);
  assert.equal(registry.get('small'), undefined);
  assert.ok(['model', 'qualification', 'policy'].every((g) => gates.open.includes(g as never)));
  // The report cannot change anything, because its modules do not even name what could.
  for (const file of ['readiness.ts', 'authority.ts', 'dashboard.ts', 'import.ts']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /ModelRegistry|\.qualify\(|\.register\(|EngineeringGateway|admitDecision|autonomy/i, file);
  }
});

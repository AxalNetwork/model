import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock, openDatabase, seal, type ContractRecord, type Decision, type Review } from '#shared';
import { parseDirectory } from '../../../security/index.ts';
import { directoryDocument, HOUR, signerOf, World } from '../../../security/testing.ts';
import { attest } from '../../../security/index.ts';
import { appendRevocation, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { ACTIVATE, ADMIT, buildGeneration, ExperienceStore, GenerationStore, ReviewProofs, signedTrust, withdrawalOf } from '../index.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { code, decisionOn, FILE, find, guard, KEY, lesson, NOW, reviewOf, throwsCode } from './support.ts';

const PURPOSE = 'internal_engineering_research', REVIEWER = 'agent:reviewer-1', WRITER = 'agent:writer-1';
const REVISION = lesson().records.flatMap((r) => (r.kind === 'SourceRef' ? [r.revision] : []))[0]!;
const allow = (over: Partial<RightsDecision> = {}): RightsDecision[] => (['storage', 'indexing', 'retrieval'] as const).map((use) => ({ id: `r-${use}`, sourceKey: KEY, revision: REVISION, use, verdict: 'allow', purpose: PURPOSE, evidence: ['licence read'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z', ...over }));

const reseal = (r: Review, id: string): Review => { const { digest: _old, schemaVersion: _v, ...draft } = r; return seal<'Review'>({ ...draft, actor: { ...r.actor, id } } as never); };

/** The real authorization engine, real signatures and the real rights gate. Only the people are invented. */
function signed() {
  const clock = new ManualClock(NOW), world = new World({ clock }), db = openDatabase(':memory:', { clock });
  const proofs = new ReviewProofs(db, world.engine), rights = { decisions: allow(), ledger: [] as LedgerEntry[], broken: false };
  const trust = signedTrust({
    project: world.engine.project, policyVersion: world.policy.version, authority: world.engine, directory: parseDirectory(directoryDocument()), proofs, clock,
    rights: { decisions: (k) => { if (rights.broken) throw new Error('rights store is down'); return rights.decisions.filter((d) => d.sourceKey === k); }, ledger: () => rights.ledger, purpose: PURPOSE },
  });
  const s = new ExperienceStore(db, { clock, trust, guard: guard() });
  const sign = (r: Review, by = r.actor.id) => attest(signerOf(by), { purpose: 'review', project: world.engine.project, digest: r.digest }, clock);
  const decide = (d: Decision, by = d.actor.id) => world.engine.admitDecision(d, attest(signerOf(by), { purpose: 'decision', project: world.engine.project, digest: d.digest }, clock));
  /** Every record as this directory knows its people. */
  const make = (reviewer = REVIEWER) => {
    const x = lesson({ author: WRITER }), outcome = x.records.find((r): r is Review => r.kind === 'Review')!;
    const own = reseal(outcome, REVIEWER), records: ContractRecord[] = x.records.map((r) => (r.id === own.id ? own : r));
    const l = lesson({ author: WRITER, evidence: x.lesson.evidence.map((e) => (e.id === own.id ? { ...e, digest: own.digest } : e)) }).lesson;
    const review = reviewOf(l, { actor: { type: reviewer.split(':')[0] as 'agent', id: reviewer, profile: null } }), decision = decisionOn(l, ADMIT, { createdAt: NOW, policyVersion: world.policy.version });
    return { l, records, own, review, decision };
  };
  const good = () => { const m = make(); proofs.put(m.own, sign(m.own)); proofs.put(m.review, sign(m.review)); assert.equal(decide(m.decision).ok, true); s.stage(m.l, m.records, []); return m; };
  const admitted = () => { const m = good(); assert.equal(s.admit(m.l.id, m.review, m.decision, []).state, 'verified'); return m; };
  const file = () => lesson().lesson.sourceKeys[0]!.file!;
  return { file, clock, world, db, proofs, rights, trust, s, sign, decide, make, good, admitted };
}
const revoke = (w: World, target: { type: 'key' | 'principal' | 'decision'; id: string }) => assert.equal(w.revoke(target).ok, true);
const keyOf = (id: string) => signerOf(id).keyId;

test('a lesson is admitted on signatures that the real engine checks, and served', () => {
  const x = signed(), m = x.admitted();
  assert.deepEqual(find(x.s), [m.l.id]);
});

test('without a signature, or with one by somebody else, nothing is admitted', () => {
  const x = signed(), m = x.make();
  x.s.stage(m.l, m.records, []);
  const admit = () => x.s.admit(m.l.id, m.review, m.decision, []);
  assert.throws(admit, throwsCode('NOT_AUTHENTIC'));
  assert.throws(() => x.proofs.put(m.review, x.sign(m.review, WRITER)), throwsCode('NOT_AUTHENTIC'), 'the author signs as the reviewer');
  assert.throws(() => x.proofs.put(m.review, x.sign(m.own)), throwsCode('NOT_AUTHENTIC'), 'the signature of another review');
  assert.throws(() => x.proofs.put(m.review, { ...x.sign(m.review), purpose: 'decision' }), throwsCode('NOT_AUTHENTIC'));
  x.proofs.put(m.review, x.sign(m.review));
  x.decide(m.decision);
  assert.throws(admit, throwsCode('NOT_AUTHENTIC'), 'the review of the change itself is still unsigned');
  x.proofs.put(m.own, x.sign(m.own));
  assert.equal(admit().state, 'verified');
});

test('a decision that nobody signed admits nothing', () => {
  const x = signed(), m = x.make();
  x.proofs.put(m.own, x.sign(m.own)); x.proofs.put(m.review, x.sign(m.review));
  x.s.stage(m.l, m.records, []);
  assert.throws(() => x.s.admit(m.l.id, m.review, m.decision, []), throwsCode('NOT_AUTHENTIC'));
});

test('a reviewer who answers to the same controller as the author is not independent, however good the signature', () => {
  const x = signed(), m = x.make('agent:reviewer-same-controller');
  x.proofs.put(m.own, x.sign(m.own)); x.proofs.put(m.review, x.sign(m.review)); x.decide(m.decision);
  x.s.stage(m.l, m.records, []);
  assert.throws(() => x.s.admit(m.l.id, m.review, m.decision, []), throwsCode('NOT_AUTHENTIC'));
});

test('a principal without the review role cannot review', () => {
  const x = signed(), m = x.make('human:observer-1');
  x.proofs.put(m.own, x.sign(m.own)); x.proofs.put(m.review, x.sign(m.review)); x.decide(m.decision);
  x.s.stage(m.l, m.records, []);
  assert.throws(() => x.s.admit(m.l.id, m.review, m.decision, []), throwsCode('NOT_AUTHENTIC'));
});

test('revoking a key, a person or the decision hides the lesson at the next read', () => {
  for (const target of [{ type: 'key', id: keyOf(REVIEWER) }, { type: 'principal', id: REVIEWER }, { type: 'key', id: keyOf('human:approver-1') }, { type: 'principal', id: 'human:approver-1' }] as const) {
    const x = signed(); x.admitted();
    revoke(x.world, target);
    assert.deepEqual(find(x.s), [], `${target.type} ${target.id}`);
  }
  const x = signed(), m = x.admitted();
  revoke(x.world, { type: 'decision', id: m.decision.id });
  assert.deepEqual(find(x.s), []);
});

test('a reviewer can take a review back, for good, and nobody else can', () => {
  for (const which of ['review', 'own'] as const) {
    const x = signed(), m = x.admitted(), r = m[which], sign = (by: string, purpose: 'revocation' | 'review' = 'revocation', digest: string = withdrawalOf(r)) => attest(signerOf(by), { purpose, project: x.world.engine.project, digest }, x.clock);
    for (const bad of [sign(WRITER), sign(REVIEWER, 'review'), sign(REVIEWER, 'revocation', r.digest)]) assert.throws(() => x.proofs.withdraw(r, bad), throwsCode('NOT_AUTHENTIC'));
    assert.deepEqual(find(x.s), [m.l.id]);
    x.proofs.withdraw(r, sign(REVIEWER)); assert.deepEqual(find(x.s), [], which);
    assert.throws(() => x.proofs.put(r, x.sign(r)), throwsCode('NOT_AUTHENTIC'), 'signing again does not bring it back');
  }
});

test('a decision under an older policy admits nothing', () => {
  const x = signed(), m = x.make(), old = decisionOn(m.l, ADMIT, { createdAt: NOW, policyVersion: 'policy-2025.1.0' });
  x.proofs.put(m.own, x.sign(m.own)); x.proofs.put(m.review, x.sign(m.review)); x.decide(old); x.s.stage(m.l, m.records, []);
  assert.throws(() => x.s.admit(m.l.id, m.review, old, []), throwsCode('ADMISSION_REFUSED'));
});

test('a source, licence, permission, dependency or code change each hides the lesson', () => {
  const cases: [string, (x: ReturnType<typeof signed>) => string[]][] = [
    ['source withdrawn', (x) => find(x.s, {}, appendRevocation([], { sourceKey: KEY, uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW }))],
    ['withdrawn in the rights ledger only', (x) => { x.rights.ledger = appendRevocation([], { sourceKey: KEY, uses: ['retrieval'], reason: 'withdrawn', actor: 'owner', at: NOW }); return find(x.s); }],
    ['the bytes were withdrawn under another key', (x) => { x.rights.ledger = appendRevocation([], { sourceKey: 'src_other', contentDigest: x.file(), uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW }); return find(x.s); }],
    ['licence now denies', (x) => { x.rights.decisions = [...allow(), ...allow({ verdict: 'deny' }).map((d) => ({ ...d, id: `${d.id}-deny` }))]; return find(x.s); }],
    ['permission for another purpose', (x) => { x.rights.decisions = allow({ purpose: 'marketing' }); return find(x.s); }],
    ['permission for another revision', (x) => { x.rights.decisions = allow({ revision: 'f'.repeat(40) }); return find(x.s); }],
    ['permission gone', (x) => { x.rights.decisions = []; return find(x.s); }],
    ['rights cannot be read', (x) => { x.rights.broken = true; return find(x.s); }],
    ['permission ran out', (x) => { x.clock.advance(50 * 24 * HOUR); return find(x.s); }],
    ['dependency changed', (x) => find(x.s, { dependency: () => '5.0.0' })],
    ['code changed', (x) => find(x.s, { symbolDigest: () => null })],
  ];
  for (const [name, change] of cases) { const x = signed(), m = x.admitted(); assert.deepEqual(find(x.s), [m.l.id], name); assert.deepEqual(change(x), [], name); }
});

test('a source without current rights cannot even be staged', () => {
  const x = signed(), m = x.make();
  x.rights.decisions = [];
  assert.throws(() => x.s.stage(m.l, m.records, []), throwsCode('RIGHTS_NOT_CURRENT'));
});

test('a generation made while rights held is not activated after they ended', () => {
  const x = signed(); x.admitted();
  const g = buildGeneration(x.s.verified([]), { project: x.world.engine.project, sequence: 1, createdBy: 'system:builder', createdAt: NOW, activateAt: NOW, ledger: [] });
  const d = decisionOn(g.manifest, ACTIVATE, { createdAt: NOW, policyVersion: x.world.policy.version }); assert.equal(x.decide(d).ok, true);
  const store = new GenerationStore({ root: mkdtempSync(join(tmpdir(), 'gen-')), clock: x.clock, trust: x.trust, allowedSources: [KEY] });
  x.rights.decisions = [];
  assert.throws(() => store.activate(g, d, () => []), throwsCode('RIGHTS_NOT_CURRENT'));
  // On the day it was made the rights still held. They ended before it was activated.
  x.rights.decisions = allow({ expiresAt: new Date(Date.parse(NOW) + HOUR).toISOString() }); x.clock.advance(2 * HOUR);
  assert.throws(() => store.activate(g, d, () => []), throwsCode('RIGHTS_NOT_CURRENT'));
  x.rights.decisions = allow();
  store.activate(g, d, () => []);
  assert.equal(store.lookup({ paths: [FILE], code: code(), ledger: () => [] }).lessons.length, 1);
});

test('a signature alone is not authority: the actions, the role and an active account are asked for as well', () => {
  const m = signed().make(), who = parseDirectory(directoryDocument()), rights = { decisions: () => allow(), ledger: () => [], purpose: PURPOSE };
  const t = (may: boolean, active = true) => signedTrust({ project: 'p', policyVersion: 'v', clock: new ManualClock(NOW), rights, proofs: { refusal: () => null }, authority: { isAuthentic: () => true, mayDecide: () => may, signatureRefusal: () => null }, directory: { project: 'p', get: (id: string) => { const x = who.get(id); return x && { ...x, active }; } } as never });
  assert.equal(t(true).isAuthentic(m.decision), true); assert.equal(t(true).isAuthentic(m.review), true);
  assert.equal(t(false).isAuthentic(m.decision), false);
  assert.equal(t(true).isAuthentic({ ...m.decision, actions: [] }), false);
  assert.equal(t(true, false).isAuthentic(m.review), false);
});

test('a reviewer who answers to the same controller as the author of the change is not independent either', () => {
  const x = signed(), author = 'human:observer-1', base = lesson({ author }), outcome = base.records.find((r): r is Review => r.kind === 'Review')!, own = reseal(outcome, REVIEWER);
  const records = base.records.map((r) => (r.id === own.id ? own : r)), l = lesson({ author, evidence: base.lesson.evidence.map((e) => (e.id === own.id ? { ...e, digest: own.digest } : e)) }).lesson;
  const review = reviewOf(l, { actor: { type: 'agent', id: 'agent:reviewer-same-controller', profile: null } }), decision = decisionOn(l, ADMIT, { createdAt: NOW, policyVersion: x.world.policy.version });
  assert.equal(own.authorId, WRITER);
  x.proofs.put(own, x.sign(own)); x.proofs.put(review, x.sign(review)); x.decide(decision); x.s.stage(l, records, []);
  assert.throws(() => x.s.admit(l.id, review, decision, []), throwsCode('SELF_PROMOTION'));
});

test('a file whose bytes were never noted is hidden as soon as any bytes are withdrawn', () => {
  const x = signed(), source = lesson().records.find((r) => r.kind === 'SourceRef')!, may = (file: string | null) => x.trust.mayUse(source, KEY, file, NOW);
  assert.deepEqual([may(x.file()), may(null)], [true, true]);
  x.rights.ledger = appendRevocation([], { sourceKey: 'src_other', contentDigest: `sha256:${'9'.repeat(64)}`, uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW });
  assert.deepEqual([may(x.file()), may(null)], [true, false]);
});

test('nobody can withdraw or replace the review of somebody else by putting their own name beside its digest', () => {
  const x = signed(), m = x.admitted(), mine = { ...m.review, actor: { ...m.review.actor, id: WRITER } } as Review;
  assert.throws(() => x.proofs.withdraw(mine, attest(signerOf(WRITER), { purpose: 'revocation', project: x.world.engine.project, digest: withdrawalOf(m.review) }, x.clock)), throwsCode('NOT_AUTHENTIC'));
  assert.throws(() => x.proofs.put(mine, x.sign(m.review, WRITER)), throwsCode('NOT_AUTHENTIC'));
  assert.deepEqual(find(x.s), [m.l.id]);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, ManualClock, openDatabase, seal, type ContractRecord, type Decision, type Review } from '#shared';
import { parseDirectory, type Directory } from '../../../security/index.ts';
import { directoryDocument, HOUR, signerOf, World } from '../../../security/testing.ts';
import { attest } from '../../../security/index.ts';
import { appendRevocation, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { ACTIVATE, ADMIT, buildGeneration, ExperienceStore, GenerationStore, ReviewProofs, signedTrust, withdrawalOf, type CodeState } from '../index.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apart } from '../admission.ts';
import { choose, code, decisionOn, FILE, find, guard, KEY, lesson, NOW, reviewOf, throwsCode } from './support.ts';

const PURPOSE = 'internal_engineering_research', REVIEWER = 'agent:reviewer-1', WRITER = 'agent:writer-1';
const REVISION = lesson().records.flatMap((r) => (r.kind === 'SourceRef' ? [r.revision] : []))[0]!;
const allow = (over: Partial<RightsDecision> = {}): RightsDecision[] => (['storage', 'indexing', 'retrieval'] as const).map((use) => ({ id: `r-${use}`, sourceKey: KEY, revision: REVISION, use, verdict: 'allow', purpose: PURPOSE, evidence: ['licence read'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z', ...over }));

const reseal = (r: Review, id: string): Review => { const { digest: _old, schemaVersion: _v, ...draft } = r; return seal<'Review'>({ ...draft, actor: { ...r.actor, id } } as never); };

/** The real authorization engine, real signatures and the real rights gate. Only the people are invented. */
type Who = ReturnType<typeof directoryDocument>['principals'][number];
/** The directory with one entry changed, or taken out by returning `null`. */
const people = (id: string, change: (p: Who) => Who | null) => { const d = directoryDocument(); return parseDirectory({ ...d, principals: d.principals.flatMap((p) => (p.id === id ? [change(p)].filter((x) => x !== null) : [p])) }); };
const under = (id: string, controller: string) => people(id, (p) => ({ ...p, controller } as Who));
const APPROVER = 'human:approver-1';
function signed(o: { directory?: Directory; path?: string } = {}) {
  const clock = new ManualClock(NOW), world = new World({ clock }), db = openDatabase(o.path ?? ':memory:', { clock });
  /** Who answers to whom, as this machine knows it now. */
  const known = { directory: o.directory ?? parseDirectory(directoryDocument()) };
  const proofs = new ReviewProofs(db, world.engine), rights = { decisions: allow(), ledger: [] as LedgerEntry[], broken: false };
  const trust = signedTrust({
    project: world.engine.project, policyVersion: world.policy.version, authority: world.engine, directory: { get project() { return known.directory.project; }, get: (id: string) => known.directory.get(id) } as Directory, proofs, clock,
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
  return { known, file, clock, world, db, proofs, rights, trust, s, sign, decide, make, good, admitted };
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
  const g = buildGeneration(x.s.verified([]), { project: x.world.engine.project, sequence: 1, createdBy: 'human:observer-1', createdAt: NOW, activateAt: NOW, ledger: [] });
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

test('whoever writes a lesson or its change cannot admit it through another account of the same controller', () => {
  for (const [name, directory] of [['the writer of the change and the approver answer to one controller', under(APPROVER, 'engineering')], ['the approver is not in the directory', people(APPROVER, () => null)], ['the writer is not in the directory', people(WRITER, () => null)]] as const) {
    const x = signed({ directory }), m = x.make();
    x.proofs.put(m.own, x.sign(m.own)); x.proofs.put(m.review, x.sign(m.review)); assert.equal(x.decide(m.decision).ok, true, 'the signature itself is good');
    x.s.stage(m.l, m.records, []);
    assert.throws(() => x.s.admit(m.l.id, m.review, m.decision, []), (e) => ['SELF_PROMOTION', 'NOT_AUTHENTIC'].includes((e as { code: string }).code), name);
    assert.equal(x.s.state(m.l.id), 'staged', name); assert.deepEqual(find(x.s), [], name);
  }
  const x = signed({ directory: under(APPROVER, 'engineering') }), m = x.make();
  x.proofs.put(m.own, x.sign(m.own)); x.proofs.put(m.review, x.sign(m.review)); x.decide(m.decision); x.s.stage(m.l, m.records, []);
  assert.throws(() => x.s.admit(m.l.id, m.review, m.decision, []), throwsCode('SELF_PROMOTION'));
});

test('a controller that changes later hides the lesson, in the store and in an active generation, and so does a missing entry', () => {
  for (const [name, directory] of [['the approver moved to the writers', under(APPROVER, 'engineering')], ['the writer moved to the approver', under(WRITER, 'owner')], ['the reviewer moved to the writers', under(REVIEWER, 'engineering')], ['the approver is gone', people(APPROVER, () => null)], ['the writer is gone', people(WRITER, () => null)]] as const) {
    const x = signed(), m = x.admitted();
    const g = buildGeneration(x.s.verified([]), { project: x.world.engine.project, sequence: 1, createdBy: 'human:observer-1', createdAt: NOW, activateAt: NOW, ledger: [] });
    const d = decisionOn(g.manifest, ACTIVATE, { createdAt: NOW, policyVersion: x.world.policy.version }); assert.equal(x.decide(d).ok, true);
    const held = new GenerationStore({ root: mkdtempSync(join(tmpdir(), 'gen-')), clock: x.clock, trust: x.trust, allowedSources: [KEY] }), read = () => held.lookup({ paths: [FILE], code: code(), ledger: () => [] }).lessons.map((l) => l.id);
    held.activate(g, d, () => []);
    assert.deepEqual([find(x.s), read()], [[m.l.id], [m.l.id]], name);
    x.known.directory = directory;
    assert.deepEqual([find(x.s), read(), x.s.verified([])], [[], [], []], name);
  }
});

test('whoever builds a generation cannot activate it through another account of the same controller', () => {
  const start = (directory?: Directory, createdBy: string = WRITER) => {
    const x = signed(), m = x.admitted(), g = buildGeneration(x.s.verified([]), { project: x.world.engine.project, sequence: 1, createdBy, createdAt: NOW, activateAt: NOW, ledger: [] });
    const d = decisionOn(g.manifest, ACTIVATE, { createdAt: NOW, policyVersion: x.world.policy.version }); assert.equal(x.decide(d).ok, true, 'the signature itself is good');
    const held = new GenerationStore({ root: mkdtempSync(join(tmpdir(), 'gen-')), clock: x.clock, trust: x.trust, allowedSources: [KEY] });
    if (directory) x.known.directory = directory;
    return { x, m, g, d, held, read: () => held.lookup({ paths: [FILE], code: code(), ledger: () => [] }) };
  };
  const good = start(); good.held.activate(good.g, good.d, () => []); assert.deepEqual(good.read().lessons.map((l) => l.id), [good.m.l.id]);
  // The builder alone moves to the approver, so that no lesson has a reason of its own to be hidden.
  const BUILDER = 'human:observer-1', other = start(undefined, BUILDER), same = under(BUILDER, parseDirectory(directoryDocument()).get(APPROVER)!.controller);
  other.held.activate(other.g, other.d, () => []); assert.equal(other.read().status, 'ok');
  for (const [name, directory] of [['one controller', same], ['the builder is not in the directory', people(BUILDER, () => null)]] as const) {
    const s = start(directory, BUILDER); assert.throws(() => s.held.activate(s.g, s.d, () => []), throwsCode('SELF_PROMOTION'), name); assert.equal(s.read().status, 'stopped', name);
    other.x.known.directory = directory; assert.deepEqual([other.read().status, other.read().lessons], ['stopped', []], `${name}, later`);
    assert.throws(() => other.held.rollback(other.g.manifest.id, other.d, () => []), throwsCode('SELF_PROMOTION'), `${name}, going back`);
  }
  assert.throws(() => { const s = start(undefined, 'human:nobody-9'); s.held.activate(s.g, s.d, () => []); }, throwsCode('SELF_PROMOTION'), 'a name that the sender made up');
});

test('one controller cannot settle a conflict in favour of its own lesson, nor of its rival', () => {
  const x = signed(), sources = new Map<string, Review[]>();
  const make = (tag: string, author: string, guidance: string) => {
    const a = lesson({ tag, author, guidance, writer: author }), outcome = a.records.find((r): r is Review => r.kind === 'Review')!, own = reseal(outcome, REVIEWER);
    const b = lesson({ tag, author, guidance, writer: author, evidence: a.lesson.evidence.map((e) => (e.id === own.id ? { ...e, digest: own.digest } : e)) }), records = a.records.map((r) => (r.id === own.id ? own : r));
    const review = reviewOf(b.lesson, { actor: { type: 'agent', id: REVIEWER, profile: null } }), decision = decisionOn(b.lesson, ADMIT, { createdAt: NOW, policyVersion: x.world.policy.version });
    x.proofs.put(own, x.sign(own)); x.proofs.put(review, x.sign(review)); assert.equal(x.decide(decision).ok, true);
    x.s.stage(b.lesson, records, []); sources.set(tag, [own, review]);
    return { l: b.lesson, state: x.s.admit(b.lesson.id, review, decision, []).state };
  };
  const one = make('one', WRITER, 'Stop after five deliveries.'), two = make('two', 'human:observer-1', 'Never stop retrying.');
  assert.deepEqual([one.state, two.state], ['verified', 'conflicting']);
  for (const [winner, loser] of [[one.l, two.l], [two.l, one.l]] as const) {
    const pick = choose(winner, [loser], { createdAt: NOW, policyVersion: x.world.policy.version }); assert.equal(x.decide(pick).ok, true);
    x.known.directory = under(APPROVER, 'engineering');
    assert.throws(() => x.s.resolve(winner.id, pick), throwsCode('SELF_PROMOTION'));
    x.known.directory = parseDirectory(directoryDocument());
  }
  const pick = choose(one.l, [two.l], { createdAt: NOW, policyVersion: x.world.policy.version, id: deriveId('dec', 'final') }); assert.equal(x.decide(pick).ok, true);
  assert.deepEqual(x.s.resolve(one.l.id, pick), [two.l.id]);
});

test('after a restart nothing is served that has ended meanwhile: rights that ran out, a reverted fix, another decision or a symbol from an older graph', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'mem-')), 'memory.db'), x = signed({ path }), m = x.admitted(); x.db.close();
  const db = openDatabase(path, { clock: x.clock }), rights = { decisions: allow() };
  const again = (over: Partial<CodeState> = {}) => {
    const proofs = new ReviewProofs(db, x.world.engine), trust = signedTrust({ project: x.world.engine.project, policyVersion: x.world.policy.version, authority: x.world.engine, directory: parseDirectory(directoryDocument()), proofs, clock: x.clock, rights: { decisions: () => rights.decisions, ledger: () => [], purpose: PURPOSE } });
    return find(new ExperienceStore(db, { clock: x.clock, trust, guard: guard() }), over);
  };
  assert.deepEqual(again({ change: () => 'merged' }), [m.l.id], 'it is still there after the restart');
  assert.deepEqual(again({ change: () => 'reverted' }), []); assert.deepEqual(again({ change: () => null }), []);
  assert.deepEqual(again({ decision: () => null }), []); assert.deepEqual(again({ symbolDigest: () => `sha256:${'7'.repeat(64)}` }), []);
  // Nobody withdrew anything. The permission simply ended.
  rights.decisions = allow({ expiresAt: new Date(Date.parse(NOW) + HOUR).toISOString() }); assert.deepEqual(again(), [m.l.id]);
  x.clock.advance(2 * HOUR); assert.deepEqual(again(), []);
  db.close();
});

test('a directory that fails, or answers anything but yes, proves no independence', () => {
  const t = signed().trust, ask = (independent: () => unknown) => apart({ ...t, independent: independent as typeof t.independent }, APPROVER, [WRITER]);
  assert.equal(ask(() => true), true);
  assert.equal(ask(() => { throw new Error('the directory cannot be read'); }), false);
  for (const odd of [false, undefined, null, 'no', 1, Promise.resolve(true)]) assert.equal(ask(() => odd), false);
});

test('lookup rechecks signed review, controller and expiry after its last ledger read', () => {
  for (const change of [
    (x: ReturnType<typeof signed>, m: ReturnType<ReturnType<typeof signed>['admitted']>) => {
      x.proofs.withdraw(m.review, attest(signerOf(REVIEWER), { purpose: 'revocation', project: x.world.engine.project, digest: withdrawalOf(m.review) }, x.clock));
    },
    (x: ReturnType<typeof signed>) => { x.known.directory = under(APPROVER, 'engineering'); },
    (x: ReturnType<typeof signed>) => { x.clock.advance(Date.parse('2027-02-01T00:00:00.000Z') - x.clock.nowMs()); },
  ]) {
    const x = signed(), m = x.admitted();
    try {
      assert.deepEqual(find(x.s), [m.l.id]);
      let reads = 0;
      const found = x.s.lookup({ paths: [FILE], code: code(), ledger: () => {
        if (++reads === 2) change(x, m);
        return [];
      } });
      assert.deepEqual(found, []);
    } finally { x.db.close(); }
  }
});

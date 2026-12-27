import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, ManualClock, openDatabase, seal, type ContractRecord, type Review } from '#shared';
import { attest, parseDirectory } from '../../../security/index.ts';
import { directoryDocument, signerOf, World } from '../../../security/testing.ts';
import { ADMIT, boundGuard, holdoutPort, holdoutQuestion, signedMemory, type HoldoutAnswer, type HoldoutPort, type HoldoutReceipt, type HoldoutScope } from '../index.ts';
import type { RightsDecision } from '../../intake/index.ts';
import { admit, decisionOn, find, guard, KEY, lesson, NOW, reviewOf, SEALED, store, throwsCode } from './support.ts';

/** The one who answers for the sealed set answers to another controller than the writers do. */
const KEEPER = 'agent:reviewer-1', WRITER = 'agent:writer-1', PURPOSE = 'internal_engineering_research';
const SCOPE: HoldoutScope = { pack: digestOf('synthetic pack'), split: 'qualification', version: 'q-1', policy: digestOf('gates'), candidate: 'a'.repeat(40) };

function setup(change: (a: HoldoutAnswer) => unknown = (a) => a, over: object = {}) {
  const clock = new ManualClock(NOW), world = new World({ clock }), receipts: HoldoutReceipt[] = [], asked: unknown[] = [];
  const sign = (digest: string, by = KEEPER, purpose: 'review' | 'decision' = 'review') => attest(signerOf(by), { purpose, project: world.engine.project, digest }, clock);
  const real = holdoutPort({ guard: guard(), scope: SCOPE, reviewer: KEEPER, clock, sign }), port: HoldoutPort = { check: (q) => { asked.push(q); return change(real.check(q)) as HoldoutAnswer; } };
  const options = { port, clock, authority: world.engine, directory: parseDirectory(directoryDocument()), scope: SCOPE, reviewer: KEEPER, cases: 1, maxKeysOnly: 0, record: (r: HoldoutReceipt) => { receipts.push(r); }, ...over };
  return { clock, world, sign, options, receipts, asked, bound: () => boundGuard(options) };
}
const none = throwsCode('HOLDOUT_GUARD_UNAVAILABLE');

test('a signed answer says clear or overlap, and tells nothing about the case', () => {
  const x = setup(), g = x.bound();
  assert.equal(g.overlaps(['The relay retries five times.'], []), false);
  assert.equal(g.overlaps([SEALED], []), true);
  assert.deepEqual(x.receipts.map((r) => [r.verdict, r.coverage]), [['clear', { cases: 1, keysOnly: 0 }], ['overlap', { cases: 1, keysOnly: 0 }]]);
  const said = JSON.stringify(x.receipts); for (const secret of ['nightly', 'case-1', 'synthetic-salt', 'share', 'limit']) assert.ok(!said.includes(secret), secret);
});

test('no answer, an unsigned one, or one about anything else counts as no guard', () => {
  const again = (r: HoldoutReceipt, over: object) => { const { digest: _d, ...b } = { ...r, ...over }; return { ...b, digest: digestOf(b) } as HoldoutReceipt; };
  const x0 = setup(), signed = (a: HoldoutAnswer, over: object, by = KEEPER, purpose: 'review' | 'decision' = 'review') => { const r = again(a.receipt, over); return { receipt: r, proof: x0.sign(r.digest, by, purpose) }; };
  const cases: [string, (a: HoldoutAnswer) => unknown][] = [
    ['it fails', () => { throw new Error('down'); }], ['nothing', () => null], ['a bare word', () => ({ receipt: 'clear' })], ['no proof', (a) => ({ receipt: a.receipt })],
    ['the verdict was turned and the old signature kept', (a) => ({ ...a, receipt: { ...a.receipt, verdict: 'overlap' } })], ['the keeper signs in the name of another', (a) => signed(a, { reviewer: 'agent:reviewer-same-controller' })], ['changed and not signed again', (a) => ({ ...a, receipt: again(a.receipt, { verdict: 'clear', guard: digestOf('x') }) })],
    ['signed by a writer', (a) => signed(a, {}, WRITER)], ['signed for another purpose', (a) => signed(a, {}, KEEPER, 'decision')], ['in the name of another', (a) => signed(a, { reviewer: 'agent:reviewer-same-controller' }, 'agent:reviewer-same-controller')],
    ['another text', (a) => signed(a, { subject: digestOf('other') })], ['an older version of the set', (a) => signed(a, { scope: { ...SCOPE, version: 'q-0' } })], ['a superseded policy', (a) => signed(a, { scope: { ...SCOPE, policy: digestOf('old gates') } })],
    ['the development split', (a) => signed(a, { scope: { ...SCOPE, split: 'development' } })], ['another pack', (a) => signed(a, { scope: { ...SCOPE, pack: digestOf('x') } })], ['another candidate', (a) => signed(a, { scope: { ...SCOPE, candidate: 'b'.repeat(40) } })],
    ['too old', (a) => signed(a, { checkedAt: '2026-12-24T14:00:00.000Z' })], ['from the future', (a) => signed(a, { checkedAt: '2026-12-24T16:00:00.000Z' })],
    ['half of the set', (a) => signed(a, { coverage: { cases: 0, keysOnly: 0 } })], ['known by name only', (a) => signed(a, { coverage: { cases: 1, keysOnly: 1 } })], ['no coverage', (a) => signed(a, { coverage: undefined })], ['another word', (a) => signed(a, { verdict: 'probably' })], ['an extra field', (a) => signed(a, { nearest: 'case-1' })],
  ];
  for (const [name, change] of cases) { const x = setup(change); assert.throws(() => x.bound().overlaps(['some text'], []), none, name); assert.equal(x.receipts.length, 0, name); }
  const gone = setup(); assert.ok(gone.world.revoke({ type: 'principal', id: KEEPER }).ok); assert.throws(() => gone.bound().overlaps(['t'], []), none, 'the keeper was revoked');
  // Whoever answers for the set has to be an active reviewer, even if the host names them and the signature is good.
  const doc = directoryDocument(), idle = parseDirectory({ ...doc, principals: doc.principals.map((p) => (p.id === KEEPER ? { ...p, active: false } : p)) });
  const real = setup(); assert.throws(() => boundGuard({ ...real.options, directory: idle }).overlaps(['t'], []), none, 'no longer active');
  const observer = holdoutPort({ guard: guard(), scope: SCOPE, reviewer: 'human:observer-1', clock: real.clock, sign: (d) => real.sign(d, 'human:observer-1') });
  assert.throws(() => boundGuard({ ...real.options, port: observer, reviewer: 'human:observer-1' }).overlaps(['t'], []), none, 'without the review role');
  for (const over of [{ cases: 0 }, { maxKeysOnly: 1 }, { scope: { ...SCOPE, pack: '' } }]) assert.throws(() => setup(undefined, over).bound(), none);
});

test('the side with the set answers for its own scope only', () => {
  const x = setup(), q = { scope: { ...SCOPE, version: 'q-2' }, subject: digestOf({ texts: ['a'], names: [] }), texts: ['a'], names: [] };
  assert.throws(() => x.options.port.check(q), none); assert.throws(() => x.options.port.check({ ...q, scope: SCOPE, texts: ['b'] }), none);
});

test('signed memory admits a lesson only with signatures, rights, an independent reviewer and the sealed set in place', () => {
  const run = (o: { change?: (a: HoldoutAnswer) => unknown; holdout?: null; rights?: RightsDecision[]; reviewer?: string; sign?: boolean; sealed?: boolean } = {}) => {
    const x = setup(o.change), { clock, world } = x, { port, scope, reviewer: keeper, cases, maxKeysOnly, record } = x.options, project = world.engine.project;
    const revision = lesson().records.flatMap((r) => (r.kind === 'SourceRef' ? [r.revision] : []))[0]!;
    const rights = o.rights ?? (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => ({ id: `r-${use}`, sourceKey: KEY, revision, use, verdict: 'allow', purpose: PURPOSE, evidence: ['licence read'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z' }));
    const { memory, proofs } = signedMemory({ root: mkdtempSync(join(tmpdir(), 'mem-')), role: 'curator', project, policyVersion: world.policy.version, authority: world.engine, directory: x.options.directory, clock, proofs: openDatabase(':memory:', { clock }), rights: { decisions: () => rights, ledger: () => [], purpose: PURPOSE }, holdout: o.holdout === null ? null : { port, scope, reviewer: keeper, cases, maxKeysOnly, record } });
    const s = memory.experience(), base = lesson({ author: WRITER, ...(o.sealed ? { guidance: SEALED } : {}) }), reviewer = o.reviewer ?? KEEPER;
    const resealed = (r: Review): Review => { const { digest: _d, schemaVersion: _v, ...draft } = r; return seal<'Review'>({ ...draft, actor: { ...r.actor, id: KEEPER } } as never); };
    const own = resealed(base.records.find((r): r is Review => r.kind === 'Review')!), records: ContractRecord[] = base.records.map((r) => (r.id === own.id ? own : r));
    const l = lesson({ author: WRITER, ...(o.sealed ? { guidance: SEALED } : {}), evidence: base.lesson.evidence.map((e) => (e.id === own.id ? { ...e, digest: own.digest } : e)) }).lesson;
    const review = reviewOf(l, { actor: { type: 'agent', id: reviewer, profile: null } }), decision = decisionOn(l, ADMIT, { createdAt: NOW, policyVersion: world.policy.version });
    if (o.sign !== false) { proofs.put(own, x.sign(own.digest)); proofs.put(review, x.sign(review.digest, reviewer)); }
    assert.ok(world.engine.admitDecision(decision, attest(signerOf(decision.actor.id), { purpose: 'decision', project, digest: decision.digest }, clock)).ok);
    s.stage(l, records, []); s.admit(l.id, review, decision, []);
    return { x, s, id: l.id };
  };
  const good = run(); assert.deepEqual(find(good.s), [good.id]); assert.equal(good.x.receipts.length, 2, 'asked when staged and again when admitted');
  for (const [name, o, code] of [
    ['no guard', { holdout: null }, 'HOLDOUT_GUARD_UNAVAILABLE'], ['the guard is down', { change: () => { throw new Error('down'); } }, 'HOLDOUT_GUARD_UNAVAILABLE'], ['a sealed text', { sealed: true }, 'HOLDOUT_OVERLAP'],
    ['no rights', { rights: [] }, 'RIGHTS_NOT_CURRENT'], ['no signature', { sign: false }, 'NOT_AUTHENTIC'], ['the same controller', { reviewer: 'agent:reviewer-same-controller' }, 'NOT_AUTHENTIC'],
  ] as const) assert.throws(() => run(o as never), throwsCode(code), name);
});

test('when a new set is sealed, lessons in service are asked about again', () => {
  let hit = false, down = false;
  const { s, id } = (() => { const x = storeWith({ overlaps: () => { if (down) throw new Error('down'); return hit; } }); return { s: x.s, id: x.id }; })();
  down = true; assert.throws(() => s.recheckHoldout()); assert.deepEqual(find(s), [id], 'no answer changes nothing');
  down = false; assert.deepEqual(s.recheckHoldout(), []);
  hit = true; assert.deepEqual(s.recheckHoldout(), [id]); assert.deepEqual([find(s), s.state(id)], [[], 'stale']);
  assert.equal(s.history(id).at(-1)!.code, 'HOLDOUT_OVERLAP'); assert.deepEqual(s.problems(), []);
});
function storeWith(g: { overlaps: () => boolean }) { const { s } = store({ guard: g as never }), x = lesson(); admit(s, x); return { s, id: x.lesson.id }; }

test('a guard that answers anything but a plain no refuses', () => { assert.throws(() => storeWith({ overlaps: () => undefined as never }), throwsCode('HOLDOUT_OVERLAP')); });

test('the host can name the question before memory asks it, and it is the same one at staging and at admission', () => {
  const x = setup(), l = lesson(), { s } = store({ guard: x.bound() as never });
  admit(s, l);
  const { lesson: id, ...q } = holdoutQuestion(l.lesson, l.records, SCOPE);
  assert.equal(id, l.lesson.digest);
  assert.deepEqual(x.asked, [q, q]);
  assert.notEqual(holdoutQuestion(lesson({ guidance: 'Stop after four deliveries.' }).lesson, l.records, SCOPE).subject, q.subject);
});

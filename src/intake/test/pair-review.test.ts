import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '#shared';
import { attest, parseDirectory, type Attestation } from '../../../security/index.ts';
import { directoryDocument, keyIdOf, PROJECT, signerOf } from '../../../security/testing.ts';
import { openPairReviews, runIntake, type IntakeConfig } from '../cli.ts';
import { sha256 } from '../canonical.ts';
import { draftPairReview, openTrust, pairPacket, pairWithdrawalOf, sealPairReview, verifyPairReviews, type PairReview, type PairTrust, type SignedPairReview, type TrustFile } from '../pair-review.ts';
import { reconcile } from '../reconcile.ts';
import { readTab } from '../register.ts';
import { allowRag, config, EXCLUDED, keyOf, observe, ROOT, tabsOf, type Row } from './synthetic.ts';

const PREPARER = 'agent:writer-1', REVIEWER = 'agent:reviewer-1', NOW = '2026-01-16T00:00:00Z', POLICY = 'policy/1';
const clockAt = (t: string) => new ManualClock(new Date(t).toISOString());
const file = (over: Partial<TrustFile> = {}): TrustFile => ({ schemaVersion: 'intake-reviewers/1', policyVersion: POLICY, directory: directoryDocument(), revokedKeys: [], revokedPrincipals: [], withdrawnReviews: [], ...over });
const trustOf = (over: Partial<TrustFile> = {}, now = NOW): PairTrust => { const b = Buffer.from(JSON.stringify(file(over))); return openTrust(b, sha256(b), sha256, clockAt(now)); };
const signWith = (by: string, digest: string, purpose: 'review' | 'revocation' = 'review', project = PROJECT, at = '2026-01-12T00:00:00Z'): Attestation => attest(signerOf(by), { purpose, project, digest }, clockAt(at));

const RES: Row[] = [['A-1', 1], ['A-2', 2], ['B-2', 3]], EV: Row[] = [['A-1', 1], ['A-E2', 2]];
const cfg = (over: Partial<IntakeConfig> = {}) => config({ observations: [observe(1), observe(2)], decisions: [...allowRag(1), ...allowRag(2)], ...over });
const run = (reviews: readonly unknown[], o: { trust?: PairTrust; cfg?: IntakeConfig; res?: Row[]; ev?: Row[] } = {}) => runIntake(tabsOf(o.res ?? RES, o.ev ?? EV), o.cfg ?? cfg(), false, { trust: o.trust ?? trustOf(), reviews: () => reviews });
const packet = (res = RES, ev = EV, c = cfg()) => { const r = runIntake(tabsOf(res, ev), c); return pairPacket(r.reconciliation.candidates, r.at, trustOf(), PREPARER); };
const PAIR = packet().pairs.find((p) => p.resource.entryId === 'A-2')!, OTHER = packet().pairs.find((p) => p.resource.entryId === 'B-2')!;
const say = (p: { resourceRow: string; evidenceRow: string }, verdict: 'accept' | 'reject' = 'accept') => ({ resourceRow: p.resourceRow, evidenceRow: p.evidenceRow, verdict, evidence: ['private note 7'] });
const draft = (pairs = [say(PAIR)], over: object = {}) => draftPairReview(packet(), { reviewer: REVIEWER, decidedAt: '2026-01-12T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z', pairs, ...over }, trustOf());
const edit = (r: PairReview, over: Partial<PairReview>): PairReview => { const { digest: _d, schemaVersion: _s, ...x } = { ...r, ...over }; return sealPairReview(x); };
const sign = (review: PairReview, by = review.reviewer): SignedPairReview => ({ review, proof: signWith(by, review.digest) });
const settled = (r: ReturnType<typeof run>) => r.reconciliation.links.filter((l) => l.basis === 'adjudicated').map((l) => `${l.resource.entryId}=${l.evidence.entryId}`);
const reasons = (r: ReturnType<typeof run>) => r.summary.rejectedAdjudications;

test('a signed review by somebody under another controller joins exactly the rows it names', () => {
  const r = run([sign(draft())]);
  assert.deepEqual([settled(r), reasons(r), r.manifest.entries.map((e) => e.sourceKey).sort()], [['A-2=A-E2'], {}, [keyOf(1), keyOf(2)].sort()]);
  assert.deepEqual(r.manifest.entries.map((e) => e.linkedBy), r.manifest.entries.map((e) => (e.sourceKey === keyOf(2) ? [draft().digest] : undefined)));
  assert.ok(r.manifest.quarantine.some((q) => q.sourceKey === keyOf(3)), 'the other candidate stays held');
  assert.deepEqual(run([sign(draft()), sign(draft())]).reconciliation, r.reconciliation, 'the same review twice changes nothing');
});

test('signed synthetic register scales from 500 to 5,000 rows per side without granting rights', (t) => {
  for (const size of [500, 5_000]) {
    const exact = size * 4 / 5;
    const res = Array.from({ length: size }, (_, i): Row => [`R-${i}`, i]);
    const ev = Array.from({ length: size }, (_, i): Row => [i < exact ? `R-${i}` : `E-${i}`, i]);
    const tabs = tabsOf(res, ev), c = config(), trust = trustOf();
    const unreviewed = runIntake(tabs, c);
    assert.deepEqual([unreviewed.reconciliation.counts.exactIds, unreviewed.reconciliation.candidates.length], [exact, size - exact]);
    const packet = pairPacket(unreviewed.reconciliation.candidates, unreviewed.at, trust, PREPARER);
    const review = draftPairReview(packet, { reviewer: REVIEWER, decidedAt: '2026-01-12T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z', pairs: packet.pairs.slice(0, 1).map((p) => say(p)) }, trust);
    const proof = sign(review), start = performance.now();
    const reviewed = runIntake(tabs, c, false, { trust, reviews: () => [proof] });
    const elapsedMs = Math.round(performance.now() - start);
    assert.deepEqual([reviewed.reconciliation.counts.exactIds, settled(reviewed).length, reviewed.reconciliation.candidates.length, reviewed.manifest.entries.length], [exact, 1, size - exact - 1, 0]);
    assert.ok(reviewed.summary.everyRowHasOneDisposition);
    assert.doesNotMatch(JSON.stringify(reviewed.summary), /SYNTHETIC|private note/);
    t.diagnostic(JSON.stringify({ rowsPerSide: size, exact, remainingCandidates: size - exact - 1, elapsedMs }));
  }
});

test('nothing unsigned joins a pair, whatever names it carries', () => {
  const old = { resourceRow: PAIR.resourceRow, evidenceRow: PAIR.evidenceRow, verdict: 'accept', preparedBy: 'a', reviewer: 'b', evidence: ['note'], decidedAt: '2026-01-12T00:00:00Z' };
  const bare = runIntake(tabsOf(RES, EV), cfg({ adjudications: [old, old] }));
  assert.deepEqual([settled(bare), reasons(bare), bare.manifest.entries.length], [[], { unsigned: 2 }, 1]);
  assert.deepEqual(reasons(run([old, null, 7, {}, { review: draft() }])), { unsigned: 5 });
  const nobody = runIntake(tabsOf(RES, EV), cfg({ adjudications: [sign(draft())] }));
  assert.deepEqual([settled(nobody), reasons(nobody)], [[], { unsigned: 1 }], 'the config is no place for reviews');
  const t = tabsOf(RES, EV), c = config();
  assert.throws(() => reconcile(readTab(t, c.resource).rows, readTab(t, c.evidence).rows, { pairs: [{ ...say(PAIR), until: '2026-06-01T00:00:00Z', review: 'x' }], refused: [] }), /verified first/);
});

test('every fault of a review has its own reason, and none joins anything', () => {
  const good = draft(), signed = sign(good);
  const cases: [string, unknown, PairTrust?, IntakeConfig?][] = [
    ['malformed', { ...signed, note: 'x' }], ['malformed', { ...signed, review: { ...good, pairs: [] } }], ['malformed', sign(edit(good, { pairs: [say(PAIR), say(PAIR, 'reject')] }))],
    ['malformed', sign(edit(good, { pairs: [{ ...say(PAIR), evidence: [' '] }] }))], ['malformed', sign(edit(good, { expiresAt: good.decidedAt }))], ['malformed', sign(edit(good, { decidedAt: 'yesterday' }))],
    ['digest_differs', { ...signed, review: { ...good, expiresAt: '2030-01-01T00:00:00Z' } }],
    ['other_project', sign(edit(good, { project: 'other-project' }))], ['other_purpose', sign(edit(good, { purpose: 'training' }))], ['other_policy', signed, trustOf({ policyVersion: 'policy/2' })],
    ['reviewer_unknown', { ...signed, review: edit(good, { reviewer: 'agent:nobody' }) }], ['preparer_unknown', sign(edit(good, { preparedBy: 'agent:nobody' }))],
    ['controller_differs', sign(edit(good, { preparerController: 'somebody-else' }))], ['controller_differs', sign(edit(good, { reviewerController: 'somebody-else' }))],
    // Another name, the same controller.
    ['reviewer_not_independent', sign(edit(good, { reviewer: 'agent:reviewer-same-controller', reviewerController: 'engineering' }))],
    ['reviewer_not_independent', sign(edit(good, { preparedBy: REVIEWER, preparerController: 'independent' }))],
    ['not_a_reviewer', sign(edit(good, { reviewer: 'tool:test-runner', reviewerController: 'verification' }))],
    ['signature_refused', { review: good, proof: signWith(PREPARER, good.digest) }], ['signature_refused', { review: good, proof: { ...signWith(PREPARER, good.digest), principalId: REVIEWER, keyId: keyIdOf(REVIEWER) } }],
    ['signature_refused', { review: good, proof: signWith(REVIEWER, sha256('another')) }], ['signature_refused', { review: good, proof: signWith(REVIEWER, good.digest, 'revocation') }],
    ['signature_refused', { review: good, proof: signWith(REVIEWER, good.digest, 'review', 'other-project') }], ['signature_refused', { review: good, proof: {} }],
    ['signature_refused', { review: good, proof: signWith(REVIEWER, good.digest, 'review', PROJECT, '2026-02-01T00:00:00Z') }],
    ['signature_refused', signed, trustOf({ revokedKeys: [keyIdOf(REVIEWER)] })], ['signature_refused', signed, trustOf({ revokedPrincipals: [REVIEWER] })], ['withdrawn', signed, trustOf({ withdrawnReviews: [good.digest] })],
    ['withdrawn', { ...signed, withdrawal: signWith(REVIEWER, pairWithdrawalOf(good), 'revocation') }],
    ['not_yet_effective', sign(edit(good, { decidedAt: '2026-01-15T12:00:00Z' }))], ['not_yet_effective', sign(edit(good, { decidedAt: '2026-01-15T00:00:01Z' }))],
    // An `asOf` from before the end does not help: the clock counts too.
    ['expired', sign(edit(good, { expiresAt: '2026-01-15T12:00:00Z' }))], ['expired', signed, trustOf({}, '2026-06-01T00:00:00Z')], ['expired', signed, trustOf(), cfg({ asOf: '2026-06-02T00:00:00Z' })],
    ['other_scope', signed, trustOf(), cfg({ scope: { approvedFolders: [ROOT, 'SYNTHETIC-more'], excludedFolders: [EXCLUDED] } })],
  ];
  for (const [want, review, trust, c] of cases) { const r = run([review], { ...(trust ? { trust } : {}), ...(c ? { cfg: c } : {}) }); assert.deepEqual([settled(r), reasons(r)], [[], { [want]: 1 }], want); }
  // Decided after the clock of today, though before the day that the config claims.
  assert.deepEqual(reasons(run([sign(edit(good, { decidedAt: '2026-01-18T00:00:00Z' }))], { cfg: cfg({ asOf: '2026-01-20T00:00:00Z' }) })), { not_yet_effective: 1 });
  assert.deepEqual(reasons(run([sign(edit(good, { project: 'other-project' }))], { trust: { ...trustOf(), project: 'other-project', signatureRefusal: () => null } })), { other_project: 1 });
  assert.deepEqual(verifyPairReviews([signed], null, { register: good.register, scope: good.scope, purpose: good.purpose, asOf: NOW }), { pairs: [], refused: [{ index: 0, reason: 'nobody_to_verify' }] });
  // Signed by the right person, about two rows that do not even look alike.
  const odd = run([sign(edit(good, { pairs: [say({ ...PAIR, evidenceRow: run([]).reconciliation.outcomes.find((o) => o.side === 'evidence' && o.row.entryId === 'A-1')!.row.rowDigest })] }))]);
  assert.deepEqual([settled(odd), reasons(odd)], [[], { no_such_candidate: 1 }]);
  const broken: PairTrust = { ...trustOf(), signatureRefusal: () => { throw new Error('down'); } };
  assert.deepEqual(reasons(run([signed], { trust: broken })), { signature_refused: 1 });
  const inactive = directoryDocument(); inactive.principals.find((p) => p.id === REVIEWER)!.active = false;
  assert.deepEqual(reasons(run([signed], { trust: trustOf({ directory: inactive }) })), { not_a_reviewer: 1 });
});

test('a withdrawal that somebody else signed takes nothing back', () => {
  const good = draft();
  for (const w of [signWith(PREPARER, pairWithdrawalOf(good), 'revocation'), signWith(REVIEWER, pairWithdrawalOf(good)), signWith(REVIEWER, good.digest, 'revocation')]) assert.equal(settled(run([{ ...sign(good), withdrawal: w }])).length, 1);
});

test('a changed, added, swapped or superseded row sends the pair back', () => {
  const signed = sign(draft()), at = (res: Row[], ev = EV) => { const r = run([signed], { res, ev }); return [settled(r).length, Object.keys(reasons(r)), r.manifest.entries.some((e) => e.sourceKey === keyOf(2))]; };
  assert.deepEqual(at([...RES].reverse()), [1, [], true], 'the order of the rows means nothing');
  const gone = [0, ['other_register'], false];
  assert.deepEqual(at([RES[0]!, ['A-2', 2, 'r1', 'active', '', 'Another title'], RES[2]!]), gone);
  assert.deepEqual(at([RES[0]!, ['A-2', 2, 'r1', 'superseded'], RES[2]!]), gone);
  assert.deepEqual(at([...RES, ['C-2', 4]]), gone, 'a row the reviewer never saw could fit better');
  assert.deepEqual(at(RES, [...EV, EV[1]!]), gone);
});

test('reviewers who disagree settle nothing until one of them takes the review back', () => {
  const second = 'human:second-reviewer', dir = directoryDocument(), like = dir.principals.find((p) => p.id === 'agent:reviewer-1')!;
  dir.principals.push({ ...like, id: second as never, controller: 'third-party' as never, keys: [{ ...like.keys[0]!, id: keyIdOf(second), publicKey: Buffer.alloc(32, 7).toString('base64url') }] });
  const base = trustOf({ directory: dir }), trust: PairTrust = { ...base, signatureRefusal: (p, e) => (e.principalId === second ? ((p as { by?: string }).by === `${second} ${e.purpose}` ? null : 'PROOF_INVALID') : base.signatureRefusal(p, e)) };
  assert.equal(parseDirectory(dir).get(second)!.controller, 'third-party');
  const by = (pairs: PairReview['pairs']) => ({ review: edit(draft(pairs), { reviewer: second, reviewerController: 'third-party' }), proof: { by: `${second} review` } });
  for (const [name, b] of [['the same pair', by([say(PAIR, 'reject')])], ['another resource', by([say(OTHER)])]] as const) for (const order of [[sign(draft()), b], [b, sign(draft())]]) {
    const r = run(order, { trust });
    assert.deepEqual([settled(r), reasons(r), r.summary.counts.candidatePairs], [[], { conflicting: 1 }, 2], name);
    assert.equal(settled(run(order.map((x) => (x === b ? { ...b, withdrawal: { by: `${second} revocation` } } : x)), { trust })).length, 1, 'taken back');
  }
  const agree = run([sign(draft()), by([say(PAIR)])], { trust });
  assert.deepEqual([settled(agree), reasons(agree), agree.reconciliation.links.find((l) => l.reviews)!.reviews!.length], [['A-2=A-E2'], {}, 2]);
});

test('a refusal ends the candidate, and several evidence rows may support one resource', () => {
  const no = run([sign(draft([say(PAIR, 'reject')]))]);
  assert.deepEqual([settled(no), no.summary.counts.candidatePairs, reasons(no)], [[], 1, {}]);
  const ev: Row[] = [['A-E2', 2], ['A-E2', 2, 'r1', '', '', 'A second note']], res: Row[] = [['A-2', 2]], p = packet(res, ev);
  const many = run([sign(draftPairReview(p, { reviewer: REVIEWER, decidedAt: '2026-01-12T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z', pairs: p.pairs.map((x) => say(x)) }, trustOf()))], { res, ev });
  assert.deepEqual(settled(many), ['A-2=A-E2', 'A-2=A-E2']);
  assert.equal(many.manifest.entries[0]!.evidenceRefs.length, 2);
});

test('a link gives no right: not to store, search, show or train', () => {
  const signed = [sign(draft())], none = run(signed, { cfg: cfg({ decisions: allowRag(1) }) });
  assert.deepEqual([settled(none).length, none.manifest.entries.some((e) => e.sourceKey === keyOf(2)), none.manifest.quarantine.find((q) => q.sourceKey === keyOf(2))!.reasons], [1, false, ['rights_unknown']]);
  const some = run(signed).manifest.entries.find((e) => e.sourceKey === keyOf(2))!;
  assert.deepEqual([some.grants.retrieval.allowed, some.grants.training.reason, some.grants.redistribution.reason], [true, 'unknown', 'unknown']);
});

test('a review taken back while the manifest is made stops the run', () => {
  const good = sign(draft()); let asked = 0;
  assert.throws(() => runIntake(tabsOf(RES, EV), cfg(), false, { trust: trustOf(), reviews: () => (asked++ ? [] : [good]) }), /changed while/);
});

test('only pairs from the packet can be decided, by people in the list, under the approved list', () => {
  assert.throws(() => draft([{ ...say(PAIR), resourceRow: sha256('x') }]), /not in the packet/);
  assert.throws(() => draft([say(PAIR)], { reviewer: 'agent:nobody' }), /not in the list/);
  const r = runIntake(tabsOf(RES, EV), cfg());
  assert.throws(() => pairPacket(r.reconciliation.candidates, r.at, trustOf(), 'agent:nobody'), /not in the list/);
  const b = Buffer.from(JSON.stringify(file()));
  for (const pin of ['', sha256('x')]) assert.throws(() => openTrust(b, pin, sha256, clockAt(NOW)), /approved/);
  const extra = Buffer.from(JSON.stringify({ ...file(), more: 1 }));
  assert.throws(() => openTrust(extra, sha256(extra), sha256, clockAt(NOW)), /malformed/);
  assert.equal(openPairReviews(undefined, undefined), null);
  assert.throws(() => openPairReviews('r.json', undefined), /list of reviewers/);
});

/** 80% of the ids agree, 20% differ only in their spelling, as in the register that was counted earlier. Everything is invented. */
const big = (n: number) => { const id = (i: number, e: boolean) => `AX-${e && i > n * 0.8 ? 'E' : ''}${String(i).padStart(5, '0')}`, make = (e: boolean): Row[] => Array.from({ length: n }, (_, i) => [id(i + 1, e), i + 1]); return [make(false), make(true)] as const; };
const settleAll = (res: Row[], ev: Row[], c: IntakeConfig) => { const p = packet(res, ev, c); return [p, sign(draftPairReview(p, { reviewer: REVIEWER, decidedAt: '2026-01-12T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z', pairs: p.pairs.map((x) => say(x)) }, trustOf()))] as const; };

test('500 by 500 with 400 equal ids, doubled rows and collisions: every row has one place', () => {
  const [res, ev] = big(500), c = cfg(), plain = run([], { res, ev });
  assert.deepEqual([plain.summary.counts.exactIds, plain.summary.counts.candidatePairs, plain.summary.everyRowHasOneDisposition], [400, 100, true]);
  const [p, all] = settleAll(res, ev, c), done = run([all], { res, ev });
  assert.deepEqual([p.pairs.length, settled(done).length, done.summary.counts.candidatePairs], [100, 100, 0]);
  const messy: Row[] = [...res, res[0]!, ['AX-00001', 900], ['', 901]], m = run([all], { res: messy, ev });
  assert.deepEqual([settled(m).length, reasons(m), m.summary.everyRowHasOneDisposition], [0, { other_register: 1 }, true]);
});

test('5,000 by 5,000 rows with 1,000 reviewed pairs are settled in seconds', () => {
  const [res, ev] = big(5000), c = cfg(), [, all] = settleAll(res, ev, c), t = performance.now(), r = run([all], { res, ev }), ms = performance.now() - t;
  assert.equal(settled(r).length, 1000);
  assert.ok(ms < 10_000, `${Math.round(ms)} ms`);
});

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
test('from the packet to the manifest on the command line, with nothing private on the screen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pairs-')), at = (n: string) => join(dir, n), put = (n: string, x: unknown) => { writeFileSync(at(n), JSON.stringify(x), { mode: 0o600 }); return at(n); };
  put('register.json', { tabs: tabsOf(RES, EV) }); put('config.json', cfg()); put('reviewers.json', file());
  let screen = '';
  const cli = (command: string, o: Record<string, string>, pin = sha256(readFileSync(at('reviewers.json')))) => { const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, command, ...Object.entries(o).flatMap(([k, x]) => [`--${k}`, x])], { encoding: 'utf8', env: { ...process.env, AXAL_REVIEWERS_SHA256: pin } }); screen += r.stdout + r.stderr; return r; };
  const base = { register: at('register.json'), config: at('config.json'), reviewers: at('reviewers.json') };
  assert.equal(JSON.parse(cli('pairs', { ...base, as: PREPARER, 'private-out': at('out') }).stdout).openPairs, 2);
  assert.equal(statSync(at('out/pairs.json')).mode & 0o777, 0o600);
  const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString();
  put('config.json', cfg({ asOf: iso(now) }));
  put('decided.json', { decidedAt: iso(now - 60_000), expiresAt: iso(now + 86_400_000), pairs: [say(PAIR)] });
  const toSign = JSON.parse(cli('draft', { packet: at('out/pairs.json'), decided: at('decided.json'), 'private-out': at('out'), reviewers: base.reviewers, as: REVIEWER }).stdout).toSign;
  // The private key stays with the reviewer. The program only ever sees the signature.
  const review = JSON.parse(readFileSync(at('out/review.json'), 'utf8')) as PairReview;
  put('reviews.json', [{ review, proof: attest(signerOf(REVIEWER), toSign, clockAt(iso(now - 30_000))) }]);
  assert.deepEqual(JSON.parse(cli('verify', { ...base, reviews: at('reviews.json') }).stdout), { settledPairs: 1, openPairs: 0, refused: {}, withdrawnReviews: '0:genesis' });
  assert.match(cli('verify', { ...base, reviews: at('reviews.json') }, sha256('x')).stderr, /not the one that the host approved/);
  assert.equal(cli('reconcile', { ...base, reviews: at('reviews.json'), 'private-out': at('out') }).status, 0);
  const before = readFileSync(at('out/manifest.json'), 'utf8');
  assert.equal(cli('reconcile', { ...base, reviews: at('reviews.json'), 'private-out': at('out') }).status, 0);
  assert.equal(readFileSync(at('out/manifest.json'), 'utf8'), before, 'the same input gives the same manifest');
  // A run that fails leaves the last good manifest whole and nothing half written.
  put('reviews.json', { not: 'a list' });
  assert.equal(cli('reconcile', { ...base, reviews: at('reviews.json'), 'private-out': at('out') }).status, 1);
  assert.equal(readFileSync(at('out/manifest.json'), 'utf8'), before);
  assert.deepEqual(readdirSync(at('out')).filter((n) => n.endsWith('.tmp')), []);
  put('reviews.json', []);
  assert.equal(JSON.parse(cli('verify', { ...base, reviews: at('reviews.json') }).stdout).settledPairs, 0, 'without the review the pair is held again');
  for (const leak of ['Synthetic study', 'SYNTHETIC-file', 'A-E2', 'A-2', 'private note', REVIEWER, dir]) assert.ok(!screen.includes(leak), leak);
  assert.ok(!existsSync(join(process.cwd(), 'pairs.json')));
});

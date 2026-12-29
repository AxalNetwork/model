import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { attest } from '../../../security/index.ts';
import { directoryDocument, keyIdOf, PROJECT, signerOf } from '../../../security/testing.ts';
import { digestOf, sha256 } from '../canonical.ts';
import { openPairReviews, runIntake, WITHDRAWN, type PairReviews } from '../cli.ts';
import { ingest } from '../ingest.ts';
import { draftPairReview, pairPacket, pairWithdrawalOf, type PairReview, type SignedPairReview, type TrustFile } from '../pair-review.ts';
import { openWithdrawn, type WithdrawnFile } from '../withdrawn-reviews.ts';
import { privateFolder } from './private-folder.ts';
import { allowRag, config, keyOf, observe, tabsOf, type Row } from './synthetic.ts';

const PREPARER = 'agent:writer-1', REVIEWER = 'agent:reviewer-1', NOW = '2026-01-16T00:00:00Z', SIGNED = '2026-01-12T00:00:00Z';
const RES: Row[] = [['A-1', 1], ['A-2', 2]], EV: Row[] = [['A-1', 1], ['A-E2', 2]];
const clockAt = (t: string) => new ManualClock(new Date(t).toISOString());
const TEXT = Buffer.from('# Study\n\nThe invented cohort holds nine companies.\n');
const cfg = () => config({ observations: [observe(1), observe(2, { contentDigest: sha256(TEXT) })], decisions: [...allowRag(1), ...allowRag(2)] });
const sign = (digest: string, purpose: 'review' | 'revocation' = 'review', by = REVIEWER) => attest(signerOf(by), { purpose, project: PROJECT, digest }, clockAt(SIGNED));

/** A private folder with the files of an operator. `open` is a new start of the program. */
function office() {
  const dir = privateFolder(mkdtempSync(join(tmpdir(), 'withdrawn-')), 'private'), at = (n: string) => join(dir, n), put = (n: string, x: unknown) => writeFileSync(at(n), JSON.stringify(x), { mode: 0o600 });
  const people = (over: Partial<TrustFile> = {}) => put('reviewers.json', { schemaVersion: 'intake-reviewers/1', policyVersion: 'policy/1', directory: directoryDocument(), revokedKeys: [], revokedPrincipals: [], withdrawnReviews: [], ...over });
  const open = (seen = '', now = NOW): PairReviews => openPairReviews(at('reviews.json'), at('reviewers.json'), sha256(readFileSync(at('reviewers.json'))), clockAt(now), seen)!;
  const run = (seen = '', now = NOW) => runIntake(tabsOf(RES, EV), cfg(), false, open(seen, now));
  people(); put('reviews.json', []);
  const p = pairPacket(run().reconciliation.candidates, run().at, open().trust, PREPARER);
  const make = (decidedAt = SIGNED): SignedPairReview => { const review = draftPairReview(p, { reviewer: REVIEWER, decidedAt, expiresAt: '2026-06-01T00:00:00Z', pairs: p.pairs.map((x) => ({ resourceRow: x.resourceRow, evidenceRow: x.evidenceRow, verdict: 'accept' as const, evidence: ['private note'] })) }, open().trust); return { review, proof: sign(review.digest) }; };
  const back = (r: SignedPairReview): SignedPairReview => ({ ...r, withdrawal: sign(pairWithdrawalOf(r.review), 'revocation') });
  const seen = (by = open()) => { const h = by.head!(); return `${h.seq}:${h.digest}`; };
  const record = () => (existsSync(at(WITHDRAWN)) ? (JSON.parse(readFileSync(at(WITHDRAWN), 'utf8')) as WithdrawnFile) : null);
  return { at, put, people, open, run, make, back, seen, record };
}
const joined = (r: ReturnType<typeof runIntake>) => [r.manifest.entries.some((e) => e.sourceKey === keyOf(2)), r.summary.rejectedAdjudications];
const HELD = [false, { withdrawn: 1 }], JOINED = [true, {}];

test('a review that was taken back stays out of force when an older list of reviews comes back', () => {
  const o = office(), r = o.make();
  o.put('reviews.json', [r]);
  assert.deepEqual(joined(o.run()), JOINED);
  assert.equal(o.record(), null, 'nothing is written while nothing is withdrawn');
  o.put('reviews.json', [o.back(r)]);
  assert.deepEqual(joined(o.run()), HELD);
  assert.equal(statSync(o.at(WITHDRAWN)).mode & 0o777, 0o600);
  // The backup from before the withdrawal, and a new start of the program.
  o.put('reviews.json', [r]);
  assert.deepEqual([joined(o.run()), joined(o.run())], [HELD, HELD]);
  assert.equal(o.record()!.entries.length, 1, 'the same withdrawal is written down once');
  // A new review of the same pair counts. Only the old one is gone.
  o.put('reviews.json', [r, o.make('2026-01-13T00:00:00Z')].map((x, i) => (i ? { ...x, proof: attest(signerOf(REVIEWER), { purpose: 'review', project: PROJECT, digest: x.review.digest }, clockAt('2026-01-13T00:00:00Z')) } : x)));
  assert.deepEqual(joined(o.run()), [true, { withdrawn: 1 }]);
});

test('what the operator withdrew survives an older list of reviewers', () => {
  const o = office(), r = o.make();
  o.put('reviews.json', [r]); o.people({ withdrawnReviews: [r.review.digest] });
  assert.deepEqual(joined(o.run()), HELD);
  o.people();
  assert.deepEqual(joined(o.run()), HELD);
});

test('the withdrawal still counts after the key that signed it is revoked or the review has ended', () => {
  const o = office(), r = o.make();
  o.put('reviews.json', [o.back(r)]); o.run('', '2026-07-01T00:00:00Z');
  assert.equal(o.record()!.entries.length, 1, 'an expired review can still be taken back');
  o.people({ revokedKeys: [keyIdOf(REVIEWER)] }); o.put('reviews.json', [r]);
  assert.ok(o.open().withdrawn!().has(r.review.digest));
});

test('only the reviewer can fill the record', () => {
  const o = office(), r = o.make(), good = pairWithdrawalOf(r.review);
  const other = { ...r.review, expiresAt: '2026-05-01T00:00:00Z' } as PairReview;
  for (const x of [{ ...r, withdrawal: sign(good, 'revocation', PREPARER) }, { ...r, withdrawal: sign(good) }, { ...r, withdrawal: {} }, { review: other, proof: r.proof, withdrawal: sign(good, 'revocation') }, { withdrawal: sign(good, 'revocation') }]) {
    o.put('reviews.json', [x, r]); o.run();
    assert.equal(o.record(), null);
  }
});

test('a record that was deleted, cut short, edited or swapped is refused', () => {
  const o = office(), a = o.make(), b = o.make('2026-01-11T00:00:00Z');
  o.put('reviews.json', [o.back(a)]); o.run();
  const first = o.record()!, one = o.seen();
  o.put('reviews.json', [o.back(a), o.back(b)]); o.run();
  const whole = o.record()!, two = o.seen();
  o.put('reviews.json', []);
  assert.deepEqual([whole.entries.length, joined(o.run(one)), joined(o.run(two))], [2, [false, {}], [false, {}]], 'the record may be longer than what was seen');
  o.put(WITHDRAWN, first); assert.throws(() => o.run(two), /older than one already seen/);
  rmSync(o.at(WITHDRAWN)); assert.throws(() => o.run(one), /older than one already seen/);
  o.put(WITHDRAWN, { ...whole, entries: whole.entries.slice(1) }); assert.throws(() => o.run(), /broken at entry 1/);
  o.put(WITHDRAWN, { ...whole, entries: [whole.entries[0], { ...whole.entries[1]!, review: sha256('x') }] }); assert.throws(() => o.run(), /broken at entry 2/);
  const { digest: _d, ...body } = { ...first.entries[0]!, review: sha256('x') };
  o.put(WITHDRAWN, { ...first, entries: [{ ...body, digest: digestOf(body) }] }); assert.throws(() => o.run(one), /another history/, 'a whole new chain does not carry the known head');
  o.put(WITHDRAWN, { ...whole, entries: [{ ...body, digest: digestOf(body) }, whole.entries[1]] }); assert.throws(() => o.run(), /broken at entry 2/, 'the first entry was swapped for another whole one');
  for (const bad of [{ entries: [] }, { ...whole, more: 1 }, []]) { o.put(WITHDRAWN, bad); assert.throws(() => o.run(), /malformed/); }
  for (const bad of ['x', '1', '-1:genesis', `1:${'a'.repeat(64)}`]) assert.throws(() => openWithdrawn(null, bad), /number:digest/);
  assert.deepEqual(openWithdrawn(null, '0:genesis'), []);
});

test('an older manifest does not bring back a source whose link was taken back', async () => {
  const o = office(), r = o.make();
  o.put('reviews.json', [r]);
  const { manifest } = o.run(), entry = manifest.entries.find((e) => e.sourceKey === keyOf(2))!;
  assert.deepEqual(entry.linkedBy, [r.review.digest]);
  let reads = 0, mid = () => {};
  const go = () => ingest({ manifest, decisions: cfg().decisions!, revocations: () => [], now: () => NOW, only: new Set([keyOf(2)]), withdrawnReviews: o.open().withdrawn!, reader: { read: async () => { reads++; mid(); return { revision: 'r1', trashed: false, mimeType: 'text/markdown', body: new Uint8Array(TEXT) }; } } });
  assert.equal((await go()).outcomes[0]!.status, 'ingested');
  // Taken back while the file is being read, then before anything is read.
  mid = () => o.put('reviews.json', [o.back(r)]);
  assert.deepEqual([(await go()).outcomes, reads], [[{ sourceKey: keyOf(2), status: 'refused', reason: 'rights_link_withdrawn' }], 2]);
  mid = () => {}; o.put('reviews.json', [r]);
  assert.deepEqual([(await go()).outcomes[0]!.reason, reads], ['rights_link_withdrawn', 2]);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { attest } from '../../../security/index.ts';
import { directoryDocument, PROJECT, signerOf } from '../../../security/testing.ts';
import { appendRevocation, openExport, runExport, runIntake, sha256, type Authority, type ExportIndex, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { draftPairReview, openTrust, pairPacket, withdrawnIn, type SignedPairReview } from '../../intake/pair-review.ts';
import { allowRag, config, keyOf, PURPOSE, ROOT, tabsOf, url, type Row } from '../../intake/test/synthetic.ts';
import { ask, EvidenceStore, syncResearch } from '../index.ts';

/** Two documents. The ids of the second differ between the two lists, so only a signed review joins its rows. */
const TEXTS: Record<number, string> = { 1: '# Sessions\n\nA member session ends after 45 minutes without a request.\n', 2: '# Relay\n\nThe relay queue retries a failed delivery at most 5 times.\n' };
const RES: Row[] = [['A-1', 1], ['A-2', 2]], EV: Row[] = [['A-1', 1], ['A-E2', 2]], RIGHTS = [...allowRag(1), ...allowRag(2)];
const RELAY = 'How many times does the relay queue retry a failed delivery?', SESSION = 'After how many minutes does a member session end?';
const file = Buffer.from(JSON.stringify({ schemaVersion: 'intake-reviewers/1', policyVersion: 'policy/1', directory: directoryDocument(), revokedKeys: [], revokedPrincipals: [], withdrawnReviews: [] }));

function world() {
  const home = mkdtempSync(join(tmpdir(), 'review-end-')), dir = join(home, 'export'), db = join(home, 'evidence.db'), state = { now: '2026-01-20T00:00:00Z', ledger: [] as LedgerEntry[] };
  mkdirSync(join(dir, 'files'), { recursive: true });
  for (const n of [1, 2]) writeFileSync(join(dir, 'files', `${n}.md`), TEXTS[n]!);
  const index: ExportIndex = { schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: [1, 2].map((n) => ({ file: `files/${n}.md`, locator: url(n), revision: 'r1', mimeType: 'text/markdown', parents: [ROOT], isShortcut: false, trashed: false })) };
  writeFileSync(join(dir, 'export.json'), JSON.stringify(index));
  const trust = () => openTrust(file, sha256(file), sha256, new ManualClock(new Date(state.now).toISOString()));
  const review = (decidedAt: string, expiresAt: string, reviewer = 'agent:reviewer-1'): SignedPairReview => {
    const r = runIntake(tabsOf(RES, EV), config({ asOf: decidedAt })), t = openTrust(file, sha256(file), sha256, new ManualClock(new Date(decidedAt).toISOString())), packet = pairPacket(r.reconciliation.candidates, r.at, t, 'agent:writer-1'), pair = packet.pairs.find((p) => p.resource.entryId === 'A-2')!;
    const signed = draftPairReview(packet, { reviewer, decidedAt, expiresAt, pairs: [{ resourceRow: pair.resourceRow, evidenceRow: pair.evidenceRow, verdict: 'accept', evidence: ['invented note'] }] }, t);
    return { review: signed, proof: attest(signerOf(reviewer), { purpose: 'review', project: PROJECT, digest: signed.digest }, new ManualClock(new Date(decidedAt).toISOString())) };
  };
  /** One import with an index that is opened anew, as after a restart. */
  const sync = async (reviews: SignedPairReview[], o: { decisions?: RightsDecision[]; share?: number; onRead?: () => void } = {}) => {
    const decisions = o.decisions ?? RIGHTS, e = openExport(dir), authority: Authority = { decisions: () => decisions, revocations: () => state.ledger, now: () => state.now };
    const withdrawn = () => new Set(withdrawnIn(reviews, trust()));
    const { manifest } = runExport(tabsOf(RES, EV), config({ asOf: state.now, decisions, revocations: state.ledger }), e, authority, { trust: trust(), reviews: () => reviews, withdrawn }), store = new EvidenceStore(db);
    try { return { manifest, receipt: await syncResearch({ store, manifest, decisions, revocations: () => state.ledger, reader: { read: (x, still) => { o.onRead?.(); return e.reader.read(x, still); } }, now: () => state.now, scope: 'engineering', maxRemovedShare: o.share ?? 0.5, withdrawnReviews: withdrawn }) }; } finally { store.close(); }
  };
  const answer = async (q: string) => { const store = new EvidenceStore(db); try { return await ask(q, { store, reader: { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research'] }, now: () => state.now, ledger: () => state.ledger }); } finally { store.close(); } };
  return { db, state, review, sync, answer };
}

test('a document that a review joined is served until the review ends, without another import', async () => {
  const w = world(), r = await w.sync([w.review('2026-01-12T00:00:00Z', '2026-02-01T00:00:00Z')]);
  assert.deepEqual([r.receipt.added, r.manifest.entries.map((e) => e.linkedUntil)], [2, r.manifest.entries.map((e) => (e.sourceKey === keyOf(2) ? '2026-02-01T00:00:00Z' : undefined))]);
  w.state.now = '2026-01-31T23:59:59Z';
  assert.match((await w.answer(RELAY)).answer, /5 times/); // Kept as an answer, which must not outlive the review either.
  w.state.now = '2026-02-01T00:00:00Z';
  const late = await w.answer(RELAY);
  assert.deepEqual([late.status, late.leads, JSON.stringify(late).includes('5 times')], ['abstained', [], false]);
  assert.match((await w.answer(SESSION)).answer, /45 minutes/, 'the other document has rights of its own');
  const next = await w.sync([w.review('2026-01-12T00:00:00Z', '2026-02-01T00:00:00Z')]);
  assert.deepEqual([next.receipt.unchanged, next.receipt.failed], [1, {}]);
  assert.ok(!readFileSync(w.db).includes('5 times'), 'the text is deleted');
});

test('a new review before the end keeps the document, and the earliest end of several counts', async () => {
  const w = world(), first = w.review('2026-01-12T00:00:00Z', '2026-02-01T00:00:00Z'), longer = w.review('2026-01-13T00:00:00Z', '2026-06-01T00:00:00Z');
  const both = await w.sync([longer, first]);
  assert.equal(both.manifest.entries.find((e) => e.sourceKey === keyOf(2))!.linkedUntil, '2026-02-01T00:00:00Z');
  w.state.now = '2026-01-25T00:00:00Z';
  assert.equal((await w.sync([longer])).receipt.unchanged, 2, 'nothing is read again for a later end');
  w.state.now = '2026-03-01T00:00:00Z';
  assert.match((await w.answer(RELAY)).answer, /5 times/);
  w.state.now = '2026-06-01T00:00:00Z';
  assert.equal((await w.answer(RELAY)).status, 'abstained');
});

test('a review never makes a right last longer, or turns a denial around', async () => {
  const w = world(), long = w.review('2026-01-12T00:00:00Z', '2026-12-01T00:00:00Z');
  await w.sync([long]);
  w.state.now = '2026-07-11T00:00:00Z';
  assert.equal((await w.answer(RELAY)).status, 'abstained', 'the right itself ended');
  const v = world(), denied = allowRag(2).map((d) => ({ ...d, id: `${d.id}-no`, verdict: 'deny' as const }));
  assert.equal((await v.sync([v.review('2026-01-12T00:00:00Z', '2026-02-01T00:00:00Z')], { decisions: [...RIGHTS, ...denied] })).receipt.added, 1);
  assert.equal((await v.answer(RELAY)).status, 'abstained');
});

test('a review that ends while the import reads lets that document in no more', async () => {
  const w = world();
  const { receipt } = await w.sync([w.review('2026-01-12T00:00:00Z', '2026-02-01T00:00:00Z')], { onRead: () => { w.state.now = '2026-02-01T00:00:00Z'; } });
  assert.deepEqual([receipt.added, Object.values(receipt.failed)], [1, [1]]);
  assert.ok(!readFileSync(w.db).includes('5 times'));
});

test('an index put back from before a withdrawal shows nothing of it, and the next import deletes it again', async () => {
  const w = world(), reviews = [w.review('2026-01-12T00:00:00Z', '2026-06-01T00:00:00Z')];
  await w.sync(reviews);
  const old = readFileSync(w.db);
  w.state.ledger = appendRevocation([], { sourceKey: keyOf(1), uses: 'all', reason: 'withdrawn', actor: 'owner', at: w.state.now });
  await w.sync(reviews);
  assert.ok(!readFileSync(w.db).includes('45 minutes'));
  writeFileSync(w.db, old);
  assert.equal((await w.answer(SESSION)).status, 'abstained');
  assert.match((await w.answer(RELAY)).answer, /5 times/);
  const again = await w.sync(reviews);
  assert.deepEqual([again.receipt.withdrawn.remaining, again.receipt.unchanged], [0, 1]);
  assert.ok(!readFileSync(w.db).includes('45 minutes'));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../canonical.ts';
import { runIntake } from '../cli.ts';
import { GDOC, GoogleContentReader, type Content } from '../content.ts';
import { DriveAccessError, GoogleReader, type FetchLike } from '../drive.ts';
import { ingest } from '../ingest.ts';
import type { ManifestEntry } from '../manifest.ts';
import { bytes, pdf, say } from './pdf-maker.ts';
import { appendRevocation, type LedgerEntry } from '../revocations.ts';
import { allowRag, AS_OF, config, fileId, keyOf, observe, tabsOf } from './synthetic.ts';

const TEXT = '# T\n\nThe relay retries five times.\n', body = Buffer.from(TEXT);
const setup = (over = {}) => {
  const decisions = allowRag(1);
  const { manifest } = runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [observe(1, { contentDigest: sha256(body), ...over })], decisions }));
  let ledger: LedgerEntry[] = [];
  const reads: string[] = [];
  const go = (make: (e: ManifestEntry) => Content | Promise<Content>, now = () => AS_OF, ds = decisions) => ingest({ manifest, decisions: ds, revocations: () => ledger, now, reader: { read: async (e) => { reads.push(e.sourceKey); return make(e); } } });
  return { manifest, go, reads, revoke: () => { ledger = appendRevocation(ledger, { sourceKey: keyOf(1), uses: 'all', reason: 'x', actor: 'y', at: AS_OF }); } };
};
const good = { revision: 'r1', trashed: false, mimeType: 'text/markdown', body: new Uint8Array(body) };

test('an approved source becomes chunks', async () => {
  const r = await setup().go(() => good);
  assert.deepEqual(r.outcomes, [{ sourceKey: keyOf(1), status: 'ingested', reason: 'clean' }]);
  assert.equal(r.sources[0]!.chunks[0]!.text, 'The relay retries five times.');
});

test('rights are read again at use: a lapse or withdrawal since the manifest means no read at all', async () => {
  const a = setup();
  assert.equal((await a.go(() => good, () => '2027-01-01T00:00:00Z')).outcomes[0]!.reason, 'rights_storage_expired');
  assert.equal((await a.go(() => good, undefined, [])).outcomes[0]!.reason, 'rights_storage_unknown');
  a.revoke();
  assert.equal((await a.go(() => good)).outcomes[0]!.reason, 'rights_revoked');
  assert.deepEqual(a.reads, []);
});

test('a withdrawal that lands during the read discards what was read', async () => {
  const a = setup();
  const r = await a.go(() => { a.revoke(); return good; });
  assert.deepEqual([r.sources.length, r.outcomes[0]!.reason], [0, 'rights_revoked']);
});

test('a withdrawal after fetching a held PDF supplies no review payload or citation', async () => {
  const covered = bytes(pdf(`${say('Synthetic covered material')}1 g 40 690 350 30 re f`));
  const a = setup({ contentDigest: sha256(covered), mimeType: 'application/pdf' });
  const read = { revision: 'r1', mimeType: 'application/pdf', trashed: false, body: covered };
  const permitted = await a.go(() => read);
  assert.equal(permitted.outcomes[0]?.held?.pages[0]?.disposition, 'uncertain_visibility');
  const withdrawn = await a.go(() => { a.revoke(); return read; });
  assert.deepEqual(withdrawn, { sources: [], outcomes: [{ sourceKey: keyOf(1), status: 'refused', reason: 'rights_revoked' }] });
});

test('changed, removed, retyped or unreadable sources are quarantined without quoting them', async () => {
  const cases: [string, Partial<Content> | (() => never)][] = [
    ['source_removed', { trashed: true }], ['revision_changed', { revision: 'r2' }], ['type_changed', { mimeType: 'application/pdf' }],
    ['digest_mismatch', { body: new Uint8Array(Buffer.from('other')) }], ['access_403', () => { throw new DriveAccessError(403); }],
    ['unreadable', () => { throw new Error('PRIVATE passage'); }],
  ];
  for (const [reason, c] of cases) {
    const r = await setup().go(typeof c === 'function' ? c : () => ({ ...good, ...c }));
    assert.deepEqual([r.sources.length, r.outcomes[0]!.status, r.outcomes[0]!.reason], [0, 'quarantined', reason]);
  }
  const broken = Buffer.from('%PDF-broken'), s = setup({ mimeType: 'application/pdf', contentDigest: sha256(broken) });
  assert.match((await s.go(() => ({ ...good, mimeType: 'application/pdf', body: new Uint8Array(broken) }))).outcomes[0]!.reason, /^pdf: /);
});

test('a tampered manifest is refused', async () => {
  const { manifest } = setup();
  await assert.rejects(ingest({ manifest: { ...manifest, purpose: 'x' }, decisions: [], revocations: () => [], now: () => AS_OF, reader: { read: async () => good } }), /digest/);
});

test('the Google reader pins the revision on both sides of the read and never touches another host', async () => {
  const entry = { ...setup().manifest.entries[0]!, revision: 'v7@2026-01-01T00:00:00Z', mimeType: GDOC };
  let metaReads = 0, drift = false;
  const urls: string[] = [];
  const f: FetchLike = async (url) => {
    urls.push(url);
    const u = new URL(url);
    const v = u.hostname === 'docs.googleapis.com' ? { title: 'secret', revisionId: 'x', body: { content: [] } } : { id: fileId(1), mimeType: GDOC, version: drift && metaReads++ ? '8' : '7', modifiedTime: '2026-01-01T00:00:00Z' };
    return { ok: true, status: 200, text: async () => JSON.stringify(v), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const r = new GoogleContentReader(new GoogleReader(() => 't', f));
  assert.deepEqual((await r.read(entry, () => {})).body, { body: { content: [] } });
  assert.ok(urls[1]!.includes('PREVIEW_WITHOUT_SUGGESTIONS'));
  drift = true;
  await assert.rejects(r.read(entry, () => {}), /changed while/);
  await assert.rejects(r.read({ ...entry, locator: 'https://example.com/a' }, () => {}), /no reader/);
  urls.length = 0;
  assert.equal((await r.read({ ...entry, revision: 'v1@old' }, () => {})).revision.startsWith('v'), true);
  assert.equal(urls.length, 1, 'a source at another revision is not read');
});

/** Withdrawal defects that another session found and reproduced, kept so that they cannot come back. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, sha256 } from '../canonical.ts';
import { runIntake } from '../cli.ts';
import { ingest } from '../ingest.ts';
import { deletionManifest } from '../manifest.ts';
import { isRevoked } from '../rights.ts';
import { appendRevocation, type LedgerEntry } from '../revocations.ts';
import type { Revocation } from '../types.ts';
import { allowRag, AS_OF, config, keyOf, observe, tabsOf } from './synthetic.ts';

const body = Buffer.from('# T\n\nThe relay retries five times.\n'), good = { revision: 'r1', trashed: false, mimeType: 'text/markdown', body: new Uint8Array(body) };
const seen = (n: number) => observe(n, { contentDigest: sha256(body) });
const revoke = (n: number, l: LedgerEntry[] = [], uses: Revocation['uses'] = 'all') => appendRevocation(l, { sourceKey: keyOf(n), uses, reason: 'x', actor: 'y', at: AS_OF });

test('I1 a source withdrawn while a later one is read is not handed on', async () => {
  const decisions = [...allowRag(1), ...allowRag(2)];
  const { manifest } = runIntake(tabsOf([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-2', 2]]), config({ observations: [seen(1), seen(2)], decisions }));
  const first = manifest.entries[0]!.sourceKey;
  let ledger: LedgerEntry[] = [];
  const r = await ingest({ manifest, decisions, revocations: () => ledger, now: () => AS_OF, reader: { read: async (e) => { if (e.sourceKey !== first) ledger = appendRevocation([], { sourceKey: first, uses: 'all', reason: 'x', actor: 'y', at: AS_OF }); return good; } } });
  assert.deepEqual([r.sources.some((s) => s.entry.sourceKey === first), r.outcomes.find((o) => o.sourceKey === first)!.status], [false, 'refused']);
});
test('I2 a ledger from another history is refused even when it is long enough', async () => {
  const decisions = allowRag(1), known = revoke(1, [], ['indexing']), foreign = revoke(9);
  const { manifest } = runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [seen(1)], decisions, revocations: known }));
  assert.equal(manifest.entries[0]!.grants.indexing.allowed, false);
  await assert.rejects(ingest({ manifest, decisions, revocations: () => foreign, now: () => AS_OF, reader: { read: async () => good } }));
});
test('I3a the deletion list covers every copy whose use the ledger blocks: training rests on storage', () => {
  const l = revoke(1, [], ['storage']);
  assert.equal(isRevoked(l, { sourceKey: keyOf(1), use: 'training' }), true);
  assert.ok(deletionManifest(l)[0]!.targets.includes('training_set'), JSON.stringify(deletionManifest(l)[0]!.targets));
});
test('I3b memory drops a lesson on an indexing or retrieval withdrawal, so the list names it', () => {
  for (const u of ['indexing', 'retrieval'] as const) assert.ok(deletionManifest(revoke(1, [], [u]))[0]!.targets.includes('memory_evidence'), JSON.stringify(deletionManifest(revoke(1, [], [u]))[0]!.targets));
});
test('I3c a use nobody recognises withdraws everything, in the deletion list too', () => {
  const b = { sourceKey: keyOf(1), uses: ['rag'] as never, reason: 'x', actor: 'y', at: AS_OF, seq: 1, prev: 'genesis' }, l = [{ ...b, digest: digestOf(b) }] as LedgerEntry[];
  assert.equal(isRevoked(l, { sourceKey: keyOf(1), use: 'storage' }), true);
  assert.deepEqual(deletionManifest(l)[0]!.targets, deletionManifest(revoke(1))[0]!.targets);
  assert.deepEqual(deletionManifest(l)[0]!.uses, deletionManifest(revoke(1))[0]!.uses);
});
test('a ledger that gets shorter during the run is refused', async () => {
  const decisions = [...allowRag(1), ...allowRag(2)];
  const { manifest } = runIntake(tabsOf([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-2', 2]]), config({ observations: [seen(1), seen(2)], decisions }));
  let calls = 0;
  await assert.rejects(ingest({ manifest, decisions, revocations: () => (calls++ ? [] : revoke(9)), now: () => AS_OF, reader: { read: async () => good } }), /older than the manifest/);
});

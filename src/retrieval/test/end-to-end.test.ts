import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../../intake/canonical.ts';
import { runIntake } from '../../intake/cli.ts';
import { appendRevocation, ingest, type LedgerEntry } from '../../intake/index.ts';
import { allowRag, AS_OF, config, keyOf, observe, PURPOSE, tabsOf } from '../../intake/test/synthetic.ts';
import { ask, EvidenceStore, sourceFromIngest, sourcesFromGit } from '../index.ts';
import { terms } from '../text.ts';

test('register to manifest to chunks to a cited answer, and back to a refusal after a withdrawal', async () => {
  const text = '# Relay study\n\nThe relay queue retries a failed delivery at most 5 times.\n', bytes = new Uint8Array(Buffer.from(text));
  const decisions = allowRag(1);
  // Source 2 is a near match only, so it must never be fetched.
  const { manifest } = runIntake(tabsOf([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-E2', 2]]), config({ observations: [observe(1, { contentDigest: sha256(bytes) }), observe(2)], decisions: [...decisions, ...allowRag(2)] }));
  let ledger: LedgerEntry[] = [];
  const read: string[] = [];
  const { sources } = await ingest({ manifest, decisions, revocations: () => ledger, now: () => AS_OF, reader: { read: async (e) => { read.push(e.sourceKey); return { revision: 'r1', trashed: false, mimeType: 'text/markdown', body: bytes }; } } });
  assert.deepEqual(read, [keyOf(1)]);
  const store = new EvidenceStore(':memory:');
  store.putDecisions(decisions);
  for (const s of sources) store.putSource(sourceFromIngest(s, 'engineering', AS_OF), { purpose: PURPOSE, now: AS_OF, ledger });
  const o = { store, reader: { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research' as const] }, now: () => AS_OF, ledger: () => ledger };
  const a = await ask('How often does the relay queue retry a failed delivery?', o), c = a.claims[0]!.citations[0]!;
  assert.deepEqual([c.sourceId, c.revision, c.locator], [keyOf(1), 'r1', { kind: 'lines', start: 3, end: 3 }]);
  assert.ok(!/google|SYNTHETIC-file/.test(JSON.stringify(a)));
  // Pinned fault: in an index this small, "overnight" is in no passage and so outweighs the words that match.
  assert.equal((await ask('How often does the relay queue retry a failed delivery overnight?', o)).reason, 'weak_evidence');
  ledger = appendRevocation(ledger, { sourceKey: keyOf(1), uses: 'all', reason: 'withdrawn', actor: 'owner', at: AS_OF });
  assert.equal((await ask('How often does the relay queue retry a failed delivery?', o)).status, 'abstained');
  assert.equal(store.purge(ledger, AS_OF).remaining, 0);
});

test('question words carry no weight', () => {
  assert.deepEqual(terms('How does it do that, where, before these, and while there?'), []);
});

test('a short commit id or an unsafe path is refused', () => {
  const o = { rightsKey: 'k', scope: 's', observedAt: AS_OF };
  assert.throws(() => sourcesFromGit('.', 'main', [], o), /full commit/);
  assert.throws(() => sourcesFromGit('.', 'a'.repeat(40), ['../x'], o), /bad path/);
  assert.throws(() => sourcesFromGit('.', 'a'.repeat(40), ['a\nb'], o), /bad path/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../../intake/canonical.ts';
import { appendRevocation, runIntake, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { allowRag, config, keyOf, observe, PURPOSE, tabsOf, type Row } from '../../intake/test/synthetic.ts';
import { ask, EvidenceStore, syncResearch } from '../index.ts';

/** The shape that was reported for the real register: 500 and 500 rows, 400 equal IDs, 100 left over on each side. Every value is invented. */
const COLOURS = ['amber', 'birch', 'cobalt', 'dune', 'ember', 'fjord', 'garnet', 'hazel', 'indigo', 'jade'], THINGS = ['anchor', 'beacon', 'canyon', 'dynamo', 'engine', 'falcon', 'glacier', 'harbor', 'island', 'jungle'], PLACES = ['north', 'south', 'east', 'west', 'central'];
const name = (n: number) => `${COLOURS[n % 10]} ${THINGS[Math.floor(n / 10) % 10]} ${PLACES[Math.floor(n / 100) % 5]}`;
const id = (n: number) => `LAI-${String(n).padStart(4, '0')}`, text = (n: number) => Buffer.from(`# Study\n\nThe ${name(n)} benchmark reached ${1000 + n} tokens for each second.\n`);
const resources = Array.from({ length: 500 }, (_, n): Row => [id(n), n]), evidence = Array.from({ length: 500 }, (_, n): Row => [n < 400 ? id(n) : `EV-${String(n).padStart(4, '0')}`, n]);
const observations = resources.map((_, n) => observe(n, { contentDigest: sha256(text(n)) }));
const decisions = resources.flatMap((_, n) => allowRag(n));
const at = '2026-01-20T00:00:00Z';

test('the reported counts are reproduced, both leftovers are held back with a reason, and none of them can be retrieved', async () => {
  const build = (d: RightsDecision[] = decisions, asOf = '2026-01-15T00:00:00Z', obs = observations, r = resources, e = evidence) => runIntake(tabsOf(r, e), config({ observations: obs, decisions: d, asOf }));
  const { reconciliation: { counts }, manifest, summary } = build();
  assert.deepEqual([counts.resourceRows, counts.evidenceRows, counts.resourceIds, counts.evidenceIds, counts.exactIds], [500, 500, 500, 500, 400]);
  assert.ok(summary.everyRowHasOneDisposition);
  assert.deepEqual([counts.resourceByDisposition, counts.evidenceByDisposition], [{ exact_match: 400, candidate_only: 100 }, { exact_match: 400, candidate_only: 100 }]);
  // Equal file, title and number are not enough. The 100 pairs stay out until a reviewer signs each one.
  assert.deepEqual([manifest.entries.length, manifest.quarantine.length], [400, 100]);
  assert.equal(build().manifest.digest, manifest.digest, 'the same input gives the same manifest');
  assert.ok(!JSON.stringify(summary).includes('SYNTHETIC') && !JSON.stringify(summary).includes('LAI-'));

  const store = new EvidenceStore(':memory:'), state = { ledger: [] as LedgerEntry[] }, reads: string[] = [], numberOf = new Map(resources.map((_, n) => [keyOf(n), n]));
  const sync = (m: typeof manifest, d = decisions) => syncResearch({ store, manifest: m, decisions: d, revocations: () => state.ledger, now: () => at, scope: 'engineering', reader: { read: async (x) => { reads.push(x.sourceKey); return { revision: x.revision, trashed: false, mimeType: 'text/markdown', body: new Uint8Array(text(numberOf.get(x.sourceKey)!)) }; } } });
  const o = { store, reader: { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research' as const] }, now: () => at, ledger: () => state.ledger };
  const q = (n: number) => ask(`How many tokens for each second did the ${name(n)} benchmark reach?`, o), says = async (n: number) => (await q(n)).answer.includes(String(1000 + n));
  assert.equal((await sync(manifest)).added, 400);
  assert.ok(reads.every((k) => numberOf.get(k)! < 400), 'a source that is held back is never read');
  for (const n of [0, 137, 399]) assert.ok(await says(n), name(n));
  for (const n of [400, 455, 499]) assert.ok(!(await says(n)), name(n));

  // One withdrawn, one denied beside its approval, one moved to a revision that nobody reviewed, one repeated with other contents.
  state.ledger = appendRevocation([], { sourceKey: keyOf(10), uses: 'all', reason: 'withdrawn', actor: 'owner', at });
  const d2 = [...decisions, { ...allowRag(11)[2]!, id: 'd-11-no', verdict: 'deny' as const }, { ...allowRag(11)[0]!, id: 'd-11-no-storage', verdict: 'deny' as const }];
  const obs2 = observations.map((x, n) => (n === 12 ? { ...x, revision: 'r2' } : x)), r2: Row[] = [...resources, [id(13), 14]];
  const next = build(d2, '2026-01-16T00:00:00Z', obs2, r2).manifest, receipt = await sync(next, d2);
  assert.deepEqual([receipt.withdrawn.sources, receipt.unchanged, receipt.added], [1, 395, 0]);
  for (const n of [10, 11, 12, 13]) assert.ok(!(await says(n)), name(n));
  assert.ok(await says(200));
});

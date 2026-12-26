import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deletionManifest } from '../manifest.ts';
import { appendRevocation, verifyLedger, type LedgerEntry } from '../revocations.ts';
import { evaluateRights } from '../rights.ts';
import { USES, type RightsDecision, type Use } from '../types.ts';
import { allow, allowRag, AS_OF, keyOf, PURPOSE } from './synthetic.ts';

const ask = (ds: RightsDecision[], use: Use, over = {}, ledger: LedgerEntry[] = []) => evaluateRights(ds, ledger, { sourceKey: keyOf(1), revision: 'r1', use, purpose: PURPOSE, now: AS_OF, ...over });
const revoke = (l: LedgerEntry[], uses: Use[] | 'all', extra = {}) => appendRevocation(l, { sourceKey: keyOf(1), uses, reason: 'withdrawn', actor: 'owner', at: '2026-01-14T00:00:00Z', ...extra });

test('each use is separate and unknown means denied', () => {
  for (const u of USES) assert.deepEqual(ask([], u).allowed, false);
  assert.equal(ask(allowRag(1), 'retrieval').allowed, true);
  for (const u of ['training', 'commercial_use', 'redistribution'] as const) assert.equal(ask(allowRag(1), u).reason, 'unknown');
  assert.equal(ask([allow(1, 'retrieval')], 'retrieval').reason, 'storage_unknown', 'retrieval rests on storage and indexing');
});

test('every defect in a decision denies', () => {
  const cases: [string, Partial<RightsDecision>, object?][] = [
    ['invalid_decision', { reviewer: 'preparer' }], ['invalid_decision', { evidence: [] }], ['invalid_decision', { evidence: ['  '] }],
    ['invalid_decision', { expiresAt: 'never' }], ['invalid_decision', { expiresAt: '2026-02-30T00:00:00Z' }], ['invalid_decision', { reviewer: '' }],
    ['purpose_not_covered', { purpose: 'marketing' }], ['revision_not_reviewed', { revision: 'r0' }],
    ['expired', { expiresAt: AS_OF }], ['not_yet_effective', { decidedAt: '2026-01-16T00:00:00Z' }],
    ['denied', { verdict: 'deny' }], ['denied', { verdict: 'maybe' as 'deny' }],
  ];
  for (const [reason, over] of cases) assert.deepEqual([ask([allow(1, 'storage', over)], 'storage').allowed, ask([allow(1, 'storage', over)], 'storage').reason], [false, reason]);
});

test('a denial is not outvoted, outlived or limited to one revision', () => {
  const deny = allow(1, 'storage', { id: 'no', verdict: 'deny', revision: 'r0', expiresAt: '2026-01-12T00:00:00Z' });
  assert.equal(ask([...allowRag(1), deny], 'retrieval').reason, 'storage_denied');
});

test('revoking a use blocks everything that rests on it, and copies with the same bytes', () => {
  assert.equal(ask(allowRag(1), 'retrieval', {}, revoke([], ['indexing'])).reason, 'revoked');
  assert.equal(ask(allowRag(1), 'storage', {}, revoke([], ['indexing'])).allowed, true);
  const byBytes = revoke([], 'all', { sourceKey: 'src_other', contentDigest: 'abc' });
  assert.equal(ask(allowRag(1), 'storage', { contentDigest: 'abc' }, byBytes).reason, 'revoked');
});

test('the ledger detects a dropped, edited or reordered entry', () => {
  const l = revoke(revoke([], ['retrieval']), 'all');
  verifyLedger(l);
  for (const bad of [l.slice(1), [l[1]!, l[0]!], [{ ...l[0]!, uses: ['training'] as Use[] }, l[1]!]]) assert.throws(() => verifyLedger(bad));
  assert.throws(() => revoke([], []));
  const [first, second] = deletionManifest(l);
  assert.deepEqual(first!.targets, ['answer_cache', 'memory_evidence', 'reader_snapshot']);
  assert.ok(second!.targets.includes('private_original') && second!.targets.includes('embedding'));
});

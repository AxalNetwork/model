import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalLocator } from '../locator.ts';
import { appendRevocation } from '../revocations.ts';
import { evaluateRights } from '../rights.ts';
import { allowRag, AS_OF, keyOf, PURPOSE } from './synthetic.ts';

test('a withdrawal that names an unknown use is refused, and blocks everything if it gets in anyway', () => {
  const r = { sourceKey: keyOf(1), uses: ['Retrieval'] as never, reason: 'withdrawn', actor: 'owner', at: AS_OF };
  assert.throws(() => appendRevocation([], r), /unknown use/);
  const q = { sourceKey: keyOf(1), revision: 'r1', use: 'retrieval' as const, purpose: PURPOSE, now: AS_OF };
  assert.equal(evaluateRights(allowRag(1), [], q).allowed, true);
  assert.equal(evaluateRights(allowRag(1), [{ ...r, seq: 1 }], q).reason, 'revoked');
});

test('one damaged link does not stop the whole reconciliation', () => {
  assert.equal(canonicalLocator('https://doi.org/10.1/a%zz'), null);
  assert.equal(canonicalLocator('https://doi.org/10.1/A%2Fb'), 'doi:10.1/a/b');
});

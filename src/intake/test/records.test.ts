import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkTo } from '#shared';
import { actor, decision, sourceRef, T1, T2 } from '#test-support/records';
import { evaluateRights } from '../rights.ts';
import { RIGHTS_ACTIONS, rightsFromDecision } from '../records.ts';

const source = sourceRef(), ctx = { sourceKey: 'src_x', purpose: 'research', now: T1 };
const make = (over = {}) => decision({ decisionType: 'rights', subject: linkTo('subject', source), actions: [RIGHTS_ACTIONS.storage, RIGHTS_ACTIONS.indexing], ...over });
const may = (ds: ReturnType<typeof rightsFromDecision>, use: 'indexing' | 'retrieval', now = T1) => evaluateRights(ds, [], { sourceKey: 'src_x', revision: source.revision, use, purpose: 'research', now }).allowed;

test('a shared rights decision grants only the uses it names, until it expires', () => {
  const ds = rightsFromDecision(make(), source, ctx);
  assert.equal(may(ds, 'indexing'), true);
  assert.equal(may(ds, 'retrieval'), false);
  assert.equal(may(ds, 'indexing', T2), false);
});
test('an approval of another type, subject or time gives nothing, and a refusal outlives its expiry', () => {
  assert.deepEqual(rightsFromDecision(make({ decisionType: 'publication' }), source, ctx), []);
  assert.deepEqual(rightsFromDecision(make(), sourceRef({ startLine: 2 }), ctx), []);
  assert.deepEqual(rightsFromDecision(make(), source, { ...ctx, now: T2 }), []);
  const no = rightsFromDecision(make({ outcome: 'denied', actions: [], expiresAt: null, actor: actor('human', 'approver-2') }), source, { ...ctx, now: T2 });
  assert.equal(no[0]!.verdict, 'deny');
  assert.equal(may([...rightsFromDecision(make(), source, ctx), ...no], 'indexing'), false);
});

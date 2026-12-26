import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '#shared';
import { actor, POLICY, PROJECT, SOURCE_SHA, T0, TASK_ID } from '#test-support/records';
import { appendRevocation } from '../../intake/index.ts';
import { ask, EvidenceStore, toRecords } from '../index.ts';
import { build, corpus, decide, PURPOSE, rights, toSource } from './corpus.ts';

const Q = 'How many times does the relay queue retry a failed delivery?';
const held = (s: EvidenceStore) => s.cachedAnswers;

test('an approval cannot take the place of a denial by using its id', () => {
  const s = new EvidenceStore(':memory:'), [a, ...rest] = decide('src_x', 'r1');
  s.putDecisions([{ ...a!, verdict: 'deny' }, ...rest]);
  assert.throws(() => s.putDecisions([a!]), /already says something else/);
  assert.throws(() => s.putSource({ ...toSource(corpus.documents[0]!), rightsKey: 'src_x' }, { purpose: PURPOSE, now: corpus.now, ledger: [] }), /refused/);
});

test('re-indexing a document removes answers cached from its old text', async () => {
  const b = build(), d = corpus.documents.find((x) => x.id === 'r-queue')!;
  assert.equal((await ask(Q, b.options)).status, 'answered');
  assert.equal(held(b.store), 1);
  b.store.putDecisions(decide(rights(d), 'r2'));
  b.store.putSource(toSource({ ...d, revision: 'r2', text: '# Queue\n\nThe relay queue is retired.\n' }), { purpose: PURPOSE, now: corpus.now, ledger: b.state.ledger });
  assert.equal(held(b.store), 0);
});

test('a citation names the file it came from, so a withdrawal of the same bytes elsewhere finds it', async () => {
  const b = build(), a = await ask(Q, b.options), d = corpus.documents.find((x) => x.id === 'r-queue')!;
  const { sources, sourceKeys } = toRecords(a, { project: PROJECT, taskId: TASK_ID, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: T0, actor: actor('agent', 'reader-1'), repository: 'github:AxalNetwork/StudioOS' });
  assert.deepEqual(sourceKeys, [{ source: sources[0]!.id, key: 'src_r-queue', file: sha256(d.text) }]);
  // The planner checks the span by this digest.
  assert.equal(sources[0]!.contentDigest, sha256(a.claims[0]!.citations[0]!.quote));
  b.state.ledger = appendRevocation(b.state.ledger, { sourceKey: 'src_copy', contentDigest: sourceKeys[0]!.file!, uses: 'all', reason: 'withdrawn', actor: 'owner', at: corpus.now });
  assert.equal((await ask(Q, b.options)).status, 'abstained');
});

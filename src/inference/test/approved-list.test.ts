/** The host's list of #9 and the models of #11 together, with the real parts of both. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { sha256 } from '../../intake/index.ts';
import { localModelsDriver, openAdapters, readRegistry } from '../../retrieval/index.ts';
import { LocalModels, type ApprovedModel } from '../index.ts';
import { entry, gateway } from './support.ts';

const E = entry('embedder', { capabilities: ['embed'], embeddingDimensions: 8, maxOutputTokens: 0, contextTokens: 100_000 });
const K = entry('reranker', { capabilities: ['rerank'], maxOutputTokens: 0, contextTokens: 100_000 });
const END = '2027-06-01T00:00:00.000Z', LATE = '2028-01-01T00:00:00.000Z';
const ref = (e: typeof E): string => `${e.id}@${digestOf(e)}`;

function setup() {
  const g = gateway({ models: [{ entry: E, qualify: { taskClass: 'embedding' } }, { entry: K, qualify: { taskClass: 'reranking' } }], options: { capacityBytes: 100 } });
  const context = () => { const { capability: _c, taskClass: _t, sensitivity: _s, input: _i, ...rest } = g.request(); return rest; };
  const shelf = (expiresAt: string): LocalModels => {
    const approve = (e: typeof E, use: ApprovedModel['use']): ApprovedModel => ({ id: e.id, digest: digestOf(e), use, sensitivity: 'internal', expiresAt });
    return new LocalModels({ gateway: g.gw, registry: g.registry, clock: g.clock, context, approved: [approve(E, 'embed'), approve(K, 'rerank')] });
  };
  const open = (models: LocalModels, expiresAt: string, over: object = {}) => {
    const row = { driver: 'local', approvedBy: 'human:synthetic', approvedAt: '2026-01-01T00:00:00.000Z', expiresAt };
    const adapters = [{ ...row, name: 'e', kind: 'embedder', model: E.id, digest: digestOf(E), dims: 8, ...over }, { ...row, name: 'r', kind: 'reranker', model: K.id, digest: digestOf(K) }];
    const file = Buffer.from(JSON.stringify({ schemaVersion: 'retrieval-adapters/1', adapters }));
    const { embedder, reranker } = openAdapters(readRegistry(file, sha256(file)), ['e', 'r'], { local: localModelsDriver(models) }, () => new Date(g.clock.nowMs()).toISOString());
    return { embedder: embedder!, reranker: reranker! };
  };
  return { ...g, shelf, open };
}

test('a model in both lists works, and stops when the first of the two approvals ends', async () => {
  const s = setup();
  const shelfEnds = s.open(s.shelf(END), LATE), listEnds = s.open(s.shelf(LATE), END);
  for (const a of [shelfEnds, listEnds]) {
    assert.equal((await a.embedder.embed(['a', 'b'])).length, 2);
    assert.deepEqual(await a.reranker.score('red fox', ['blue', 'red fox', 'red']), [0, 2, 1]);
  }
  s.clock.advance(Date.parse(END) - s.clock.nowMs());
  const calls = s.ledger.attempts([s.task.id]).length;
  await assert.rejects(async () => shelfEnds.embedder.embed(['a']), { code: 'MODEL_APPROVAL_EXPIRED' });
  await assert.rejects(async () => shelfEnds.reranker.score('q', ['a']), { code: 'MODEL_APPROVAL_EXPIRED' });
  await assert.rejects(async () => listEnds.embedder.embed(['a']), /not in force/);
  await assert.rejects(async () => listEnds.reranker.score('q', ['a']), /not in force/);
  assert.equal(s.ledger.attempts([s.task.id]).length, calls, 'nothing ran after the end');
});

test('a model that only one list names is not opened, and a withdrawal reaches an open one', async () => {
  const s = setup(), models = s.shelf(LATE);
  assert.throws(() => s.open(models, LATE, { digest: digestOf('x') }), { code: 'MODEL_NOT_APPROVED' });
  assert.throws(() => s.open(models, LATE, { model: '../models' }), { code: 'MODEL_REF_INVALID' });
  const { embedder } = s.open(models, LATE);
  models.withdraw(ref(E));
  await assert.rejects(async () => embedder.embed(['a']), { code: 'MODEL_WITHDRAWN' });
});

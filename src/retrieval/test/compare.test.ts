import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arms, ask, compareSearch, OverlapReranker, table, TrigramEmbedder, type AskOptions, type CaseSet, type Embedder } from '../index.ts';
import { related } from '../expand.ts';
import { roleOf, wants } from '../rank.ts';
import { build, cases, corpus } from './corpus.ts';

const gauge = () => { let t = 0; return { clock: () => (t += 1), memory: () => 5 * 2 ** 20 }; };

test('every search runs on the same questions, and the synthetic models go through the real path', async () => {
  const b = build(), real = new TrigramEmbedder(), batches: number[] = [], embedder: Embedder = { local: true, model: real.model, dims: real.dims, embed: (t) => { batches.push(t.length); return real.embed(t); } };
  const r = await compareSearch(cases as CaseSet, b.options, arms({ embedder, reranker: new OverlapReranker() }), gauge());
  assert.deepEqual(r.rows.map((x) => x.arm), ['words', 'expanded', 'context', 'ranked', 'linked', 'reranked', 'linked + trigram-hash/1', 'linked + word-overlap/1', 'linked + trigram-hash/1 + word-overlap/1']);
  assert.equal(new Set(r.rows.map((x) => x.caseDigest)).size, 1);
  for (const x of r.rows) {
    assert.equal(x.recallAt5.of, 30); assert.equal(x.correctAbstentions.of, 15); assert.equal(x.unauthorizedRetrievals, 0, x.arm);
    assert.equal(x.qualified, false, 'a synthetic corpus never qualifies'); assert.ok(x.blockers.includes('corpus_is_synthetic'));
    assert.ok(x.indexBytes > 0 && x.memoryBytes > 0 && x.latencyMs.p95 > 0);
  }
  assert.ok(batches.some((n) => n > 5), 'the passages were embedded, not only the questions');
  assert.equal(table(r).split('\n').filter((l) => l.startsWith('|')).length, 11);
  assert.ok(r.comparable); assert.deepEqual(r.unavailable, [{ arm: 'linked + code graph', reason: 'no_graph' }]);
  assert.deepEqual(r.rows.map((x) => x.modelCalls > 0), [false, false, false, false, false, false, true, true, true]);
});

test('a model that is not local is refused before it sees a passage', () => {
  let seen = 0;
  const hosted = { local: false, model: 'hosted', dims: 3, embed: async () => { seen++; return []; } } as unknown as Embedder;
  assert.throws(() => arms({ embedder: hosted }), /local/);
  assert.equal(seen, 0);
});

test('a reranker reorders and never adds, and a wrong shape is an error', async () => {
  const q = 'How many times does the relay queue retry a failed delivery?';
  const with_ = (score: (q: string, t: string[]) => Promise<number[]>): AskOptions => ({ ...build().options, reranker: { local: true, model: 'm', score } });
  assert.equal((await ask(q, with_(new OverlapReranker().score))).status, 'answered');
  await assert.rejects(ask(q, with_(async () => [])), /wrong shape/);
  await assert.rejects(ask(q, with_(async (_q, t) => t.map(() => NaN))), /wrong shape/);
});

test('a question can be narrowed to some sources, which only ever takes away', async () => {
  const b = build(), q = 'What is SESSION_TTL_MINUTES?', cited = async (where: AskOptions['where']) => { const a = await ask(q, { ...b.options, ...(where ? { where } : {}) }); return a.claims.flatMap((c) => c.citations.map((x) => x.sourceId)); };
  assert.ok((await cited({ types: ['ts'] })).every((s) => s.endsWith('.ts')));
  assert.ok(!(await cited({ types: ['sql'] })).includes('src/session.ts'));
  assert.ok((await cited({ paths: ['src/'] })).includes('src/session.ts'));
  assert.ok(!(await cited({ paths: ['src/session'] })).length, 'half a file name is not a folder');
  assert.ok(!(await cited({ roles: ['schema'] })).includes('src/session.ts'));
  assert.ok(!(await cited({ lanes: ['research'] })).includes('src/session.ts'));
  const secret = corpus.documents.find((d) => d.scope)!;
  assert.deepEqual((await ask(secret.title, { ...b.options, where: { paths: [secret.id] } })).claims, [], 'naming a hidden source does not open it');
});

test('narrowing is part of the cache key', async () => {
  const b = build(), q = 'What is SESSION_TTL_MINUTES?', o = { ...b.options, useCache: true };
  assert.equal((await ask(q, o)).status, 'answered');
  assert.equal((await ask(q, { ...o, where: { roles: ['schema'] } })).status, 'abstained');
});

test('what a file is and what a question wants are read from their form', () => {
  assert.deepEqual(['docs/decisions/0004.md', 'docs/a.md', 'm/1.sql', 'a.yml', 'src/a.ts'].map(roleOf), ['decision', 'guide', 'schema', 'config', 'code']);
  assert.deepEqual(['How long does a session last?', 'How many retries are allowed?', 'Which table holds visits?', 'Why was it removed?', 'Which file sets it?'].map(wants), ['duration', 'amount', 'table', 'reason', 'place']);
  assert.ok(!related('zebra').length);
});

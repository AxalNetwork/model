import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { appendRevocation, type LedgerEntry } from '../../intake/index.ts';
import { ask, EvidenceStore, type AskOptions } from '../index.ts';
import { exact } from './exact.ts';
import { decisions, DIMS, EACH, fillVectors, filter, generator, MODEL, NOW, PURPOSE, queries, sources, vectorOf } from './scale.ts';
import { Top } from '../top.ts';

const all = sources(1000), related = (t: string) => (t === 'w3q' ? ['w1q', 'w2q'] : []);
function make(t: TestContext, list = all) {
  const dir = mkdtempSync(join(tmpdir(), 'scale-')), path = join(dir, 'e.db'), store = new EvidenceStore(path); t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  store.putDecisions(decisions()); for (const s of list) store.putSource(s, { purpose: PURPOSE, now: NOW, ledger: [] });
  fillVectors(path); return { store, path };
}
/** Names and order have to be equal. Scores may differ in the last digits, because sums may be taken in another order. */
function same(got: ReturnType<EvidenceStore['search']>, want: ReturnType<typeof exact>, note: string) {
  assert.deepEqual(got.hits.map((h) => h.chunkId), want.hits.map((h) => h.chunkId), note); assert.equal(got.allowed, want.allowed, note);
  got.hits.forEach((h, i) => { for (const k of ['score', 'passageScore', 'fileScore'] as const) assert.ok(Math.abs(h[k] - want.hits[i]![k]) <= 1e-9, `${note} ${k}`); });
}

test('the best rows are those that sorting everything would give, whatever the order they come in', () => {
  const next = generator(1), sort = (l: [number, number][]) => [...l].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  for (let round = 0; round < 300; round++) {
    const rows = Array.from({ length: Math.floor(next() * 80) }, (_, i): [number, number] => [i, Math.floor(next() * 6) - 2]), size = Math.floor(next() * 30), top = new Top(size);
    for (const [id, s] of [...rows].sort(() => next() - 0.5)) top.add(id, s);
    assert.deepEqual(top.sorted(), sort(rows).slice(0, size));
  }
});
test('the search returns what the slow one returns: common words, equal scores, vectors, whole files, limits', (t) => {
  const { store, path } = make(t), open = new Set(all.filter((s) => s.scope === 'open').map((s) => s.sourceId)); let ties = 0;
  for (const [i, q] of queries(24).entries()) for (const limit of [1, 20, 700]) for (const vector of [undefined, { model: MODEL, query: q.vector }]) for (const o of [{}, { related, file: 0.5, deep: 3 }]) {
    const got = store.search(q.text, filter(), limit, vector, o); same(got, exact(path, q.text, open, limit, vector, o), `question ${i}, ${limit}, ${!!vector}, ${'file' in o}`);
    ties += got.hits.filter((h, k) => h.score === got.hits[k + 1]?.score).length; assert.ok(got.hits.every((h) => open.has(h.sourceId)));
  }
  assert.ok(ties > 100, 'equal scores do occur');
});
test('the order of loading changes neither rights nor scores', (t) => {
  const next = generator(3), a = make(t), b = make(t, [...all].sort(() => next() - 0.5));
  for (const q of queries(12)) { const view = (s: EvidenceStore) => s.search(q.text, filter(), 200, undefined, { related, file: 0.5 }).hits.map((h) => `${h.score.toFixed(9)} ${h.chunkId}`).sort(); const [x, y] = [view(a.store), view(b.store)];
    // At the cut, equal scores may let in another one of the same.
    assert.deepEqual(x.map((l) => l.split(' ')[0]), y.map((l) => l.split(' ')[0])); same(b.store.search(q.text, filter(), 20), exact(b.path, q.text, new Set(all.filter((s) => s.scope === 'open').map((s) => s.sourceId)), 20), q.text); }
});
test('hidden sources change nothing in what a reader gets, and a path or a withdrawal takes effect', (t) => {
  const { store, path } = make(t), only = make(t, all.filter((s) => s.scope === 'open')), names = (f: ReturnType<typeof filter>, q: string, s = store) => s.search(q, f, 20, undefined, { related, file: 0.5 }).hits.map((h) => [h.chunkId, h.score]);
  for (const q of queries(12)) assert.deepEqual(names(filter(), q.text), names(filter(), q.text, only.store), 'as if the closed sources were not there');
  const some = { ...filter(), where: { paths: ['doc-1', 'doc-4', 'doc-7'] } }, q = queries(1)[0]!; same(store.search(q.text, some, 20, { model: MODEL, query: q.vector }), exact(path, q.text, new Set(some.where.paths), 20, { model: MODEL, query: q.vector }), 'paths');
  const ledger: LedgerEntry[] = appendRevocation([], { sourceKey: 'k1', uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW }), left = new Set(all.filter((s) => s.scope === 'open' && s.rightsKey !== 'k1').map((s) => s.sourceId));
  same(store.search(q.text, { ...filter(), ledger }, 20, { model: MODEL, query: q.vector }), exact(path, q.text, left, 20, { model: MODEL, query: q.vector }), 'withdrawn');
  store.purge(ledger, NOW); same(store.search(q.text, { ...filter(), ledger }, 20, { model: MODEL, query: q.vector }), exact(path, q.text, left, 20, { model: MODEL, query: q.vector }), 'purged');
});
test('answers, citations and refusals are the same with and without the cache', async (t) => {
  const { store } = make(t), o: AskOptions = { store, reader: filter().reader, now: () => NOW, ledger: () => [] }; const seen = new Set<string>();
  for (const q of queries(12)) { const x = await ask(q.text, o); seen.add(x.status); assert.deepEqual(await ask(q.text, o), x); assert.deepEqual(await ask(q.text, { ...o, useCache: false }), x); }
  assert.ok(seen.size > 0);
});
test('models of several sizes stand side by side, and a broken vector stops the search without harm', (t) => {
  const { store, path } = make(t), next = generator(5), q = queries(1)[0]!, open = new Set(all.filter((s) => s.scope === 'open').map((s) => s.sourceId));
  for (const dims of [1, 7, 64]) { fillVectors(path, dims, `m${dims}`, dims); const v = { model: `m${dims}`, query: vectorOf(next, dims) }; same(store.search(q.text, filter(), 20, v), exact(path, q.text, open, 20, v), `${dims} numbers`); }
  assert.throws(() => store.search(q.text, filter(), 20, { model: 'm7', query: new Float32Array(8) }), /another size/);
  const last = `(SELECT max(c.id) FROM chunk c JOIN source s ON s.id=c.source WHERE s.scope='open')`;
  for (const [bad, why] of [[new Uint8Array(DIMS * 4 - 1), /another size/], [new Uint8Array(0), /another size/], [new Uint8Array(new Float32Array(DIMS).fill(NaN).buffer), /not made of numbers/]] as const) {
    const d = new DatabaseSync(path); d.prepare(`UPDATE vector SET data=? WHERE model=? AND chunk=${last}`).run(bad, MODEL); d.close();
    assert.throws(() => store.search(q.text, filter(), 20, { model: MODEL, query: q.vector }), why); assert.equal(store.search(q.text, filter()).hits.length, EACH, 'the store still works');
  }
});
test('a search can be stopped, and the next one is whole', (t) => {
  const { store, path } = make(t), q = queries(2)[1]!, open = new Set(all.filter((s) => s.scope === 'open').map((s) => s.sourceId)); let asked = 0;
  assert.throws(() => store.search(q.text, filter(), 20, { model: MODEL, query: q.vector }, { stop: () => ++asked > 1 }), /was stopped/); assert.equal(asked, 2);
  asked = 0; assert.throws(() => store.search('w0q', filter(), 20, undefined, { stop: () => ++asked > 1 }), /was stopped/, 'also while it reads one word');
  asked = 0; assert.throws(() => store.search('zzzz', filter(), 20, { model: MODEL, query: q.vector }, { stop: () => ++asked > 1 }), /was stopped/, 'also while it reads vectors');
  same(store.search(q.text, filter(), 20, undefined, { stop: () => false }), exact(path, q.text, open, 20), 'after');
  store.cache('k', 'still writable', [], store.generation); assert.equal(store.cached('k'), 'still writable');
});

test('dense ties have the same ordered chunk IDs across imports and never add lexical hits', (t) => {
  const a = make(t), b = make(t, [...all].reverse());
  for (const { path } of [a, b]) {
    const db = new DatabaseSync(path);
    db.prepare('UPDATE vector SET data = ? WHERE model = ?').run(new Uint8Array(DIMS * 4), MODEL);
    db.prepare("DELETE FROM vector WHERE chunk IN (SELECT c.id FROM chunk c JOIN source s ON s.id=c.source WHERE s.source_id='doc-1')").run();
    db.close();
  }
  const input = { model: MODEL, query: new Float32Array(DIMS), mode: 'dense' as const };
  const expected = all.filter((s) => s.scope === 'open' && s.sourceId !== 'doc-1').flatMap((s) => s.chunks.map((c) => c.id)).sort().slice(0, 20);
  for (const { store } of [a, b]) {
    const r = store.search('w0q', filter(), 20, input, { deep: 10 });
    assert.deepEqual(r.hits.map((h) => h.chunkId), expected);
    assert.deepEqual(r.hits.map((h) => h.score), expected.map((_, i) => 1 / (60 + i)));
  }
});

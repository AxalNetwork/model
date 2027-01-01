import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arms, ask, compareSearch, diagnose, OverlapReranker, stageTable, table, TrigramEmbedder, type CaseSet, type CodeGraph, type Embedder } from '../index.ts';
import { build, cases, corpus, rights, withdraw } from './corpus.ts';
import { questions, studio } from './venture.ts';

const set = cases as CaseSet, gauge = { clock: () => 0, memory: () => 1 };
/** Rights of the lapsed document end at 06:00. An hour earlier it can still be read. */
const EARLY = '2026-01-15T05:00:00Z', LATE = '2026-01-15T07:00:00Z', lapsed = corpus.documents.find((d) => d.rights === 'expired')!;
const early = () => { const b = build(); b.state.now = EARLY; b.state.ledger = []; return b; };

test('every failed case is named with the one stage that lost it', async () => {
  for (const n of ['b', 'd'] as const) {
    const q = questions(n), t = await diagnose(q, studio(n).options);
    assert.deepEqual(t.map((x) => x.id), q.cases.map((c) => c.id));
    for (const x of t) {
      assert.equal(x.right, x.lostAt === null, x.id);
      if (x.lostAt === 'query') assert.equal(x.searchRank, null, x.id);
      if (x.lostAt === 'refusal') assert.ok(x.outcome === 'abstained' && x.reason, x.id);
      if (x.lostAt === 'answered_anyway') assert.ok(!x.needs && x.outcome === 'answered', x.id);
    }
    const last = stageTable(t).split('\n').at(-1)!.split('|').slice(3, -1).map(Number);
    assert.equal(last.reduce((a, b) => a + b, 0), t.filter((x) => !x.right).length, 'the columns add up to the failures');
  }
});
test('everyday questions of set D: where they are lost', async () => {
  const t = (await diagnose(questions('d'), studio('d').options)).filter((x) => x.kind === 'everyday'), n = (s: string) => t.filter((x) => x.lostAt === s).length;
  assert.deepEqual([t.length, t.filter((x) => x.right).length, n('query'), n('search'), n('ranking'), n('support'), n('refusal')], [32, 3, 2, 0, 21, 0, 6]);
});
test('a trace holds no question, no source and no quotation', async () => {
  const b = build(), text = JSON.stringify(await diagnose(set, b.options));
  for (const c of set.cases) assert.ok(!text.includes(c.question) && c.expect.every((e) => !text.includes(e)), c.id);
});

test('gains and losses are counted case by case, and a cell that was not measured says why', async () => {
  const b = build(), r = await compareSearch(set, b.options, arms({}), gauge), of = (name: string) => r.rows.find((x) => x.arm === name)!;
  assert.deepEqual(r.unavailable.map((u) => u.reason), ['no_approved_driver', 'no_graph']);
  for (const m of r.matched) { assert.equal(m.against, 'linked'); assert.equal(of(m.arm).correctAnswers.passed, of('linked').correctAnswers.passed + m.answersGained.length - m.answersLost.length); assert.equal(of(m.arm).correctAbstentions.passed, of('linked').correctAbstentions.passed + m.refusalsGained.length - m.refusalsLost.length); }
  assert.match(table(r), /not measured: linked \+ a local model \(no_approved_driver\)/);
});

test('on questions that are often answered wrongly, gains less losses is the difference of the totals', async () => {
  const r = await compareSearch(questions('d'), studio('d').options, arms({}).filter((a) => a.name !== 'context' && a.name !== 'ranked'), gauge), of = (n: string) => r.rows.find((x) => x.arm === n)!, words = r.matched.find((m) => m.arm === 'words')!;
  assert.ok(words.answersGained.length + words.answersLost.length > 0);
  for (const m of r.matched) { assert.equal(of(m.arm).correctAnswers.passed - of('linked').correctAnswers.passed, m.answersGained.length - m.answersLost.length); assert.equal(of(m.arm).correctAbstentions.passed - of('linked').correctAbstentions.passed, m.refusalsGained.length - m.refusalsLost.length); }
});
test('a right that ends by the clock alone, between two arms, spoils the comparison', async () => {
  const b = early(), before = b.store.view({ reader: b.options.reader, now: EARLY, ledger: [], commit: corpus.commit });
  assert.notEqual(before, b.store.view({ reader: b.options.reader, now: LATE, ledger: [], commit: corpus.commit }), 'the ledger is the same and the view is not');
  // The clock passes six when the third arm starts.
  let measured = 0;
  const r = await compareSearch(set, b.options, arms({}), { clock: () => 0, memory: () => { if (++measured === 2) b.state.now = LATE; return 1; } });
  assert.equal(r.comparable, false);
  assert.deepEqual(r.rows.map((x) => x.arm), ['words', 'expanded']); assert.deepEqual(r.matched, []);
  assert.deepEqual(r.unavailable.slice(0, 3), ['context', 'ranked', 'linked'].map((arm) => ({ arm, reason: 'conditions_changed' })));
  assert.match(table(r), /^\*\*Not comparable/);
});
test('a right that ends while passages are embedded leaves no vector, and what was measured with it is thrown away', async () => {
  const b = early(), real = new TrigramEmbedder(); let calls = 0;
  const embedder: Embedder = { local: true, model: 'slow', dims: real.dims, embed: async (t) => { if (++calls === 1) b.state.now = LATE; return real.embed(t); } };
  const r = await compareSearch(set, b.options, arms({ embedder }).filter((a) => a.name.startsWith('linked')), gauge);
  assert.equal(r.comparable, false); assert.deepEqual(r.rows.map((x) => x.arm), ['linked']);
  // The clock is set back, so only a vector that was kept could show the document.
  b.state.now = EARLY;
  const q = (await real.embed([lapsed.text]))[0]!, seen = b.store.search('zzzz', { reader: b.options.reader, now: EARLY, ledger: [], commit: corpus.commit }, 200, { model: 'slow', query: q }).hits;
  assert.ok(seen.length > 0); assert.ok(!seen.some((h) => h.sourceId === lapsed.id));
});
test('a model that breaks while a right ends does not hide that the right ended', async () => {
  const b = early(), embedder: Embedder = { local: true, model: 'slow', dims: 3, embed: async () => { b.state.now = LATE; throw new Error('gone'); } };
  const r = await compareSearch(set, b.options, arms({ embedder }).slice(-1), gauge);
  assert.deepEqual([r.comparable, r.unavailable[0]], [false, { arm: 'linked + slow', reason: 'conditions_changed' }]);
});
test('after its right has ended a source is neither quoted nor named', async () => {
  const b = early(), q = lapsed.text.split('\n').filter((l) => l && !l.startsWith('#'))[0]!;
  assert.ok(JSON.stringify(await ask(q, b.options)).includes(lapsed.id)); b.state.now = LATE;
  assert.ok(!JSON.stringify(await ask(q, b.options)).includes(lapsed.id));
});
test('a withdrawal in the middle of a question, a graph that changes and rights that cannot be read all stop the comparison', async () => {
  const b = build(), doc = corpus.documents.find((d) => d.lane === 'research' && !d.rights)!; let n = 0;
  const reranker = { local: true as const, model: 'slow', score: async (_: string, t: string[]) => { if (++n === 3) b.state.ledger = withdraw(b.state.ledger, rights(doc)); return t.map(() => 0); } };
  assert.deepEqual((await compareSearch(set, b.options, arms({ reranker }).slice(-1), gauge)).unavailable[0], { arm: 'linked + slow', reason: 'conditions_changed' });

  const c = build(), info = { commit: corpus.commit, digest: 'sha256:1' }, graph = { info: () => ({ ...info }), definitions: () => [], routes: () => [], tables: () => [], callees: () => [], find: () => [] } as unknown as CodeGraph;
  const seen: string[] = [], r = await compareSearch(set, { ...c.options, graph }, arms({}), { clock: () => 0, memory: () => { seen.push('x'); if (seen.length === 1) info.digest = 'sha256:2'; return 1; } });
  assert.deepEqual([r.comparable, r.rows.length], [false, 1]);

  const d = build(), lost = await compareSearch(set, { ...d.options, ledger: () => { throw new Error('offline'); } }, arms({}), gauge);
  assert.deepEqual([lost.comparable, lost.rows.length, new Set(lost.unavailable.slice(0, 5).map((u) => u.reason))], [false, 0, new Set(['rights_unreadable'])]);
});
test('a driver that breaks costs its own cell and no other', async () => {
  const real = new TrigramEmbedder(), broken: [string, Partial<Embedder>][] = [
    ['short', { embed: async (t) => (await real.embed(t)).map((v) => v.slice(0, 10)) }], ['fewer', { embed: async (t) => (await real.embed(t)).slice(1) }],
    ['nan', { embed: async (t) => t.map(() => new Float32Array(real.dims).fill(NaN)) }], ['gone', { embed: async () => { throw new Error('missing model'); } }],
    ['resized', { embed: async (t) => (t.length === 1 ? [new Float32Array(real.dims + 1).fill(1)] : real.embed(t)) }],
  ];
  for (const [model, over] of broken) {
    const r = await compareSearch(set, build().options, arms({ embedder: { local: true, model, dims: real.dims, embed: (t) => real.embed(t), ...over }, reranker: new OverlapReranker() }), gauge);
    assert.ok(r.comparable, model); assert.equal(r.rows.length, 8, model);
    assert.deepEqual(r.unavailable.filter((u) => u.reason === (model === 'gone' ? 'driver_failed' : 'malformed_embedding')).map((u) => u.arm), [`dense + ${model}`, `linked + ${model}`, `linked + ${model} + word-overlap/1`], model);
  }
});

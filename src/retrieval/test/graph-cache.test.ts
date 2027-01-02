/** An answer that leaned on a code graph may be used again only with that very graph. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendRevocation } from '../../intake/index.ts';
import { ask, EvidenceStore, type AskOptions, type CodeGraph } from '../index.ts';
import { POLICY } from '../ask.ts';
import { build, corpus, reader } from './corpus.ts';

const Q = 'What does listInvoices return?', PLAIN = 'How many times does the relay queue retry a failed delivery?';
const FILE = 'src/routes/invoices.ts', sha = (c: string) => `sha256:${c.repeat(64)}`;
const INFO = { schemaVersion: 'axal.graph/1', repository: 'github:synthetic/studio', commit: corpus.commit, manifestDigest: sha('a'), indexerVersion: 'indexer/1', digest: sha('b') };
/** A graph that counts how often it is read. `line` is where it says the function starts. */
function graphOf(over: Partial<Record<keyof typeof INFO, unknown>> = {}, line = 6) {
  const state = { info: { ...INFO, ...over } as Record<string, unknown>, reads: 0, infos: 0, down: false };
  const found = <T>(results: T[]) => { state.reads++; return { commit: state.info['commit'] as string, outcome: 'found', results }; }, ref = () => ({ commit: state.info['commit'] as string, path: FILE, startLine: line, endLine: line + 2 });
  const graph: CodeGraph = { info: () => { state.infos++; if (state.down) throw new Error('the graph file is gone'); return state.info as { commit: string }; }, definition: () => found([{ id: `${FILE}#listInvoices`, ref: ref() }]), callers: () => found([]) };
  return { graph, state };
}
const without = (...keys: (keyof typeof INFO)[]) => Object.fromEntries(keys.map((k) => [k, undefined]));
function world(path?: string) {
  const b = path ? build(path) : build(), o = b.options;
  return { ...b, get kept() { return b.store.cachedAnswers; }, go: (graph: CodeGraph | undefined, over: Partial<AskOptions> = {}, q = Q) => ask(q, { ...o, ...(graph ? { graph } : {}), ...over }) };
}
const places = (a: Awaited<ReturnType<typeof ask>>) => a.claims.flatMap((c) => c.citations.map((x) => [x.chunkId, x.quote]));

test('the same graph gives the same citations cold and warm, and a warm answer reads only its label', async () => {
  const w = world(), g = graphOf(), cold = await w.go(g.graph); assert.equal(cold.status, 'answered'); assert.equal(w.kept, 1);
  const reads = g.state.reads; assert.ok(reads > 0);
  const warm = await w.go(g.graph), fresh = await w.go(g.graph, { useCache: false });
  assert.deepEqual([places(warm), warm], [places(cold), fresh]); assert.equal(g.state.reads - reads, reads, 'only the uncached question read the graph again');
  // Another reading of the same graph is the same graph.
  const again = graphOf(); assert.deepEqual(await w.go(again.graph), cold); assert.equal(again.state.reads, 0);
});

test('a graph of another commit, or one that cannot be read, is refused whether or not an answer is kept', async () => {
  const w = world(), g = graphOf(); await w.go(g.graph);
  for (const useCache of [true, false]) {
    await assert.rejects(w.go(graphOf({ commit: 'd'.repeat(40) }).graph, { useCache }), /another commit/);
    const down = graphOf(); down.state.down = true; await assert.rejects(w.go(down.graph, { useCache }), /cannot be read/);
    for (const odd of [undefined, null, 7]) await assert.rejects(w.go(graphOf({ commit: odd }).graph, { useCache }), /another commit/);
  }
  assert.equal(w.kept, 1);
});

test('a graph that differs in anything it says about itself does not get the answer of another', async () => {
  for (const [name, over] of [['rebuilt', { digest: sha('c') }], ['another manifest', { manifestDigest: sha('c') }], ['another repository', { repository: 'github:synthetic/other' }], ['another indexer', { indexerVersion: 'indexer/2' }], ['another schema', { schemaVersion: 'axal.graph/2' }]] as const) {
    const w = world(); await w.go(graphOf().graph);
    const other = graphOf(over); await w.go(other.graph); assert.ok(other.state.reads > 0, name); assert.equal(w.kept, 2, name);
    const back = graphOf(); await w.go(back.graph); assert.equal(back.state.reads, 0, `${name}: the first answer is still good for the first graph`);
  }
  // With and without a graph are two questions as well.
  const w = world(); await w.go(undefined); const g = graphOf(); await w.go(g.graph); assert.ok(g.state.reads > 0); assert.equal(w.kept, 2);
});

test('a graph that does not say enough about itself is used, and nothing is kept or reused', async () => {
  for (const gap of [without('repository', 'manifestDigest', 'indexerVersion', 'digest'), without('digest'), without('manifestDigest'), without('repository'), without('indexerVersion'), without('schemaVersion'), { digest: '' }, { digest: 7 }, { digest: 'recent' }, { manifestDigest: 'recent' }]) {
    const w = world(), g = graphOf(gap), a = await w.go(g.graph), n = g.state.reads, b = await w.go(g.graph);
    assert.equal(a.status, 'answered'); assert.deepEqual(a, b); assert.equal(w.kept, 0, JSON.stringify(gap)); assert.ok(g.state.reads > n);
  }
});

test('a graph that is replaced while the question runs gives no answer and leaves none behind', async () => {
  const slow = (then: () => void) => ({ local: true as const, model: 'slow', score: async (_q: string, t: string[]) => { then(); return t.map(() => 1); } });
  for (const [name, change] of [['rebuilt at the same commit', { digest: sha('c') }], ['moved to another commit', { commit: 'd'.repeat(40) }]] as const) {
    const w = world(), g = graphOf();
    await assert.rejects(w.go(g.graph, { reranker: slow(() => { Object.assign(g.state.info, change); }) }), /changed while|another commit/, name); assert.equal(w.kept, 0, name);
  }
  const w = world(), g = graphOf(); await assert.rejects(w.go(g.graph, { reranker: slow(() => { g.state.down = true; }) }), /cannot be read/); assert.equal(w.kept, 0);
  // Replaced for one reading and put back before the end: the answer would mix two graphs, and the label at the end would not show it.
  const x = world(), h = graphOf(), sly: CodeGraph = { ...h.graph, definition: (q) => { h.state.info['digest'] = sha('c'); return h.graph.definition(q); } };
  await assert.rejects(x.go(sly, { reranker: slow(() => { h.state.info['digest'] = sha('b'); }) }), /changed while/); assert.equal(x.kept, 0);
  // A refusal rests on the graph as well.
  const y = world(), k = graphOf(), hopeless = 'What does listInvoices of Zorbex return?'; assert.equal((await y.go(k.graph, {}, hopeless)).status, 'abstained');
  await assert.rejects(y.go(k.graph, { reranker: slow(() => { k.state.info['digest'] = sha('c'); }) }, hopeless), /changed while/);
});

test('rights, paths and withdrawals decide on a warm answer as on a cold one', async () => {
  const w = world(), g = graphOf().graph, before = await w.go(g); assert.equal(before.status, 'answered');
  for (const narrow of [{ ...reader, lanes: ['research' as const] }, { ...reader, paths: ['src/db'] }]) {
    const a = await w.go(g, { reader: narrow }), b = await w.go(g, { reader: narrow, useCache: false });
    assert.deepEqual(a, b); assert.ok(!JSON.stringify(a).includes(FILE));
  }
  const key = w.store.recheck(before.claims[0]!.citations[0]!.chunkId, { reader: w.options.reader, now: w.options.now(), ledger: w.options.ledger(), commit: corpus.commit })!.rightsKey;
  w.state.ledger = appendRevocation(w.state.ledger, { sourceKey: key, uses: 'all', reason: 'withdrawn', actor: 'owner', at: corpus.now });
  const after = await w.go(g); assert.ok(!JSON.stringify(after).includes(FILE)); assert.deepEqual(after, await w.go(g, { useCache: false }));
});

test('after a restart an answer is used again only with the same graph', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-cache-')), path = join(dir, 'e.db');
  try {
    const first = world(path), a = await first.go(graphOf().graph); first.store.close();
    const store = new EvidenceStore(path), o = { ...first.options, store };
    const same = graphOf(), rebuilt = graphOf({ digest: sha('c') });
    assert.deepEqual(await ask(Q, { ...o, graph: same.graph }), a); assert.equal(same.state.reads, 0);
    await ask(Q, { ...o, graph: rebuilt.graph }); assert.ok(rebuilt.state.reads > 0); store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('questions that never had a graph stay warm, whatever graphs come and go', async () => {
  const w = world(); await w.go(undefined, {}, PLAIN); await w.go(graphOf().graph); await w.go(graphOf({ digest: sha('c') }).graph);
  const n = w.kept; await w.go(undefined, {}, PLAIN); assert.equal(w.kept, n); assert.notEqual(POLICY, 'ask/5', 'answers kept under the older rule are not read');
});

test('a graph replaced while a cached answer is being released cannot give that answer', async () => {
  const w = world(), g = graphOf();
  try {
    assert.equal((await w.go(g.graph)).status, 'answered');
    const before = g.state.reads;
    let reads = 0;
    await assert.rejects(w.go(g.graph, { ledger: () => {
      if (++reads === 2) g.state.info['digest'] = sha('c');
      return w.state.ledger;
    } }), /changed while/);
    assert.equal(g.state.reads, before, 'a hit checks identity without searching the graph');
  } finally { w.store.close(); }
});

test('the cache epoch changes as a live observation becomes eligible and ages out', () => {
  const b = build();
  try {
    const live = corpus.documents.find((d) => d.lane === 'live')!;
    const seen = Date.parse(live.observedAt ?? '2026-01-15T11:58:00Z');
    const base = { reader, commit: corpus.commit, ledger: [], liveMaxAgeMs: 5000 };
    const key = (n: number) => b.store.cacheKey('known test question', { ...base, now: new Date(n).toISOString() }, {});
    assert.notEqual(key(seen - 1), key(seen));
    assert.equal(key(seen), key(seen + 5000));
    assert.notEqual(key(seen + 5000), key(seen + 5001));
  } finally { b.store.close(); }
});

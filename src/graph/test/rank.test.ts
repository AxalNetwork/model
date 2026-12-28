import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { digestOf } from '#shared';
import { changedSymbols } from '../changed.ts';
import type { GraphQueries } from '../contract.ts';
import { rankTests, suiteOrder, type RankedChange, type TestRanking } from '../rank.ts';
import { recommendTests, type Change } from '../recommend.ts';
import { scoreReplay, type ReplayCase } from '../replay.ts';
import { directoryScans, type DirectoryScans } from '../scans.ts';
import { gitBlobId } from '../../mirror/index.ts';
import { manifestOf, Workbench, type Tree } from './helpers.ts';
import { APP, REGRESSIONS, runAll } from './impact-app.ts';

const bench = new Workbench();
after(() => bench.remove());
const readerOf = (tree: Tree) => { const blobs = new Map(Object.values(tree).map((text) => [gitBlobId(Buffer.from(text)), Buffer.from(text)])); return { readBlobs: async (ids: string[], onBlob: (id: string, content: Buffer) => void): Promise<void> => { for (const id of ids) onBlob(id, blobs.get(id)!); } }; };
const scansOf = (tree: Tree): Promise<DirectoryScans> => directoryScans(manifestOf(tree), readerOf(tree));
const withSymbols = (changes: Change[], from: Tree, to: Tree): RankedChange[] => changes.map((change) => { const symbols = changedSymbols(change.path, from[change.previousPath ?? change.path] ?? null, to[change.path] ?? null); return { ...change, ...(symbols ? { symbols: symbols.names, outside: symbols.outside } : {}) }; });
const at = (ranking: TestRanking, path: string) => ranking.first.find((item) => item.path === path);

let base: { graph: GraphQueries; path: string };
const replays: { id: string; ranking: TestRanking; ranked: ReplayCase; current: ReplayCase }[] = [];
before(async () => {
  base = await bench.build(APP, { cache: 'impact' });
  for (const item of REGRESSIONS) {
    const tree = item.edit(APP);
    const { graph } = await bench.build(tree, { cache: 'impact', previous: base.path });
    const ranking = rankTests(graph, withSymbols(item.changes, APP, tree), { before: base.graph, scans: await scansOf(tree) });
    const all = graph.testFiles().results.filter((path) => path.endsWith('.test.ts'));
    const run = recommendTests(graph, item.changes, { before: base.graph }).run.map((one) => one.path).filter((path) => all.includes(path));
    const label = { kind: 'complete-run' as const, failing: item.failing };
    replays.push({ id: item.id, ranking, ranked: { id: item.id, label, order: suiteOrder(ranking), reached: ranking.first.length }, current: { id: item.id, label, order: [...run, ...all.filter((path) => !run.includes(path))], reached: run.length } });
  }
});

test('the labels are what a complete run of every test gives', () => {
  assert.deepEqual(runAll(APP).failing, [], 'the app passes before anything is planted');
  for (const item of REGRESSIONS) assert.deepEqual(runAll(item.edit(APP)).failing, item.failing, item.id);
});

test('no test disappears, nothing may wait, and every place has a reason with a citation', () => {
  for (const { id, ranking } of replays) {
    const order = suiteOrder(ranking);
    assert.deepEqual([...order].sort(), Object.keys(APP).filter((path) => path.endsWith('.test.ts')).sort(), id);
    assert.equal(ranking.scope, 'full-suite', id);
    assert.deepEqual(ranking.mayWait, [], id);
    for (const item of ranking.first) for (const reason of item.reasons) {
      assert.ok(reason.text && reason.path, id);
      if (reason.evidence !== 'changed') { assert.ok(reason.chain.length, `${id}: ${item.path} ${reason.evidence}`); assert.ok(reason.chain.every((step) => step.ref.commit.length === 40), id); }
    }
  }
});

test('the ranking finds planted regressions earlier than the current order, and reports what it misses', () => {
  const [ranked, current] = [scoreReplay(replays.map((item) => item.ranked)), scoreReplay(replays.map((item) => item.current))];
  assert.equal(ranked.cases, REGRESSIONS.length);
  assert.equal(ranked.nothingFailed, 1);
  assert.equal(ranked.failing, REGRESSIONS.reduce((sum, item) => sum + item.failing.length, 0));
  assert.equal(ranked.medianFirst, 1);
  assert.ok(ranked.meanReciprocalFirst! >= current.meanReciprocalFirst!, `${ranked.meanReciprocalFirst} against ${current.meanReciprocalFirst}`);
  assert.ok(ranked.missed <= current.missed);
  // The import that is put together at run time is the one that nothing can see.
  assert.deepEqual(ranked.perCase.filter((item) => item.missed.length).map((item) => [item.id, item.missed]), [['rounding', ['test/computed.test.ts']]]);
  assert.ok(ranked.extra > 0, 'tests that were reached and did not fail are counted');
});

test('a computed import is a gap and forces the whole suite', () => {
  const { ranking } = replays.find((item) => item.id === 'rounding')!;
  assert.ok(ranking.then.includes('test/computed.test.ts'));
  assert.ok(ranking.gaps.some((gap) => /computed/.test(gap.reason)), JSON.stringify(ranking.gaps));
});

test('the changed symbol decides who comes first', () => {
  const sponsor = replays.find((item) => item.id === 'sponsor-predicate')!.ranking;
  assert.deepEqual(sponsor.changes[0]!.symbols, ['isSponsor']);
  assert.equal(at(sponsor, 'test/agents.test.ts')!.evidence, 'call-chain');
  assert.deepEqual(at(sponsor, 'test/agents.test.ts')!.reasons[0]!.chain.map((step) => step.at), ['src/agents.ts#stopAgent', 'test/agents.test.ts']);
  const format = replays.find((item) => item.id === 'format')!.ranking;
  assert.equal(format.first[0]!.path, 'test/money.test.ts');
  assert.equal(format.first[0]!.evidence, 'uses-symbol');
});

test('a test that lists a directory is found for a new file in it', () => {
  const { ranking } = replays.find((item) => item.id === 'page-added')!;
  assert.equal(at(ranking, 'test/pages.test.ts')!.evidence, 'lists-directory');
  assert.match(at(ranking, 'test/pages.test.ts')!.reasons[0]!.text, /src\/pages\//);
});

test('a missing earlier graph is said, and never read as "nothing used it"', async () => {
  const { 'src/cycle_b.ts': _gone, ...tree } = APP;
  const { graph } = await bench.build(tree);
  const ranking = rankTests(graph, [{ path: 'src/cycle_b.ts', change: 'deleted' }], { required: ['test/cycle.test.ts'] });
  assert.equal(ranking.before, null);
  assert.equal(ranking.scope, 'full-suite');
  assert.ok(ranking.because.some((reason) => /before this change is not known/.test(reason)));
  assert.equal(at(ranking, 'test/cycle.test.ts')!.evidence, 'required');
});

test('a search that stops early says so and keeps the whole suite', () => {
  const changes = [{ path: 'src/money.ts', change: 'modified' as const, symbols: ['toCents'] }];
  for (const cut of [{ maxSteps: 1 }, { maxSymbols: 1 }]) {
    const ranking = rankTests(base.graph, changes, cut);
    assert.ok(ranking.gaps.some((gap) => /not followed to the end/.test(gap.reason)), JSON.stringify(cut));
    assert.equal(ranking.scope, 'full-suite');
    assert.deepEqual(ranking.mayWait, []);
  }
});

test('with a complete graph the report never lets a test wait that new evidence reaches', async () => {
  const { 'test/computed.test.ts': _computed, ...tree } = APP;
  const { graph } = await bench.build(tree);
  const change = [{ path: 'src/pages/deal.ts', change: 'modified' as const }];
  const plain = recommendTests(graph, change);
  const ranking = rankTests(graph, change, { scans: await scansOf(tree) });
  if (plain.scope === 'selection') assert.ok(plain.mayWait.includes('test/pages.test.ts'), 'the graph alone does not see the directory');
  assert.ok(!ranking.mayWait.includes('test/pages.test.ts'));
  assert.ok(at(ranking, 'test/pages.test.ts'));
});

test('an earlier failure lifts a test inside its tier and brings in one that nothing else reaches', () => {
  const observed = [{ path: 'src/money.ts', test: 'test/unrelated.test.ts', commit: 'a'.repeat(40), source: 'synthetic' }];
  const ranking = rankTests(base.graph, [{ path: 'src/money.ts', change: 'modified' }], { observed });
  assert.equal(at(ranking, 'test/unrelated.test.ts')!.evidence, 'observed');
  assert.match(at(ranking, 'test/unrelated.test.ts')!.reasons[0]!.text, /aaaaaaaaaaaa \(synthetic\)/);
});

test('an incremental graph and a clean one give the same report', async () => {
  const item = REGRESSIONS.find((one) => one.id === 'rounding')!;
  const tree = item.edit(APP);
  const clean = await bench.build(tree);
  const old = await bench.build(APP);
  const again = rankTests(clean.graph, withSymbols(item.changes, APP, tree), { before: old.graph, scans: await scansOf(tree) });
  const { ranking } = replays.find((one) => one.id === 'rounding')!;
  assert.equal(again.digest, ranking.digest);
  const { digest, ...body } = ranking;
  assert.equal(digestOf(body), digest);
});

test('changed symbols are the innermost ones', () => {
  const was = 'import { x } from "./x";\nexport class A {\n  one() { return 1; }\n  two() { return 2; }\n}\nexport const free = () => x;\n';
  assert.deepEqual(changedSymbols('a.ts', was, was.replace('return 2', 'return 3')), { names: ['A.two'], outside: false });
  assert.deepEqual(changedSymbols('a.ts', was, was.replace('./x', './y')), { names: [], outside: true });
  assert.deepEqual(changedSymbols('a.ts', was, was), { names: [], outside: false });
  assert.deepEqual(changedSymbols('a.ts', null, 'export const n = 1;\n'), { names: ['n'], outside: true });
  assert.equal(changedSymbols('a.py', 'x', 'y'), null);
});

test('a score never counts an absent label as a pass, and refuses an order that lost a test', () => {
  const order = ['a', 'b', 'c'];
  const score = scoreReplay([
    { id: '1', label: null, order, reached: 1 },
    { id: '2', label: { kind: 'complete-run', failing: [] }, order, reached: 1 },
    { id: '3', label: { kind: 'complete-run', failing: ['b', 'c'] }, order, reached: 2, durations: { a: 5, b: 5, c: 10 } },
  ]);
  assert.deepEqual([score.cases, score.unlabelled, score.nothingFailed, score.failing, score.missed, score.extra], [3, 1, 1, 2, 1, 1]);
  assert.deepEqual([score.msToFirst, score.msAll, score.precision], [10, 20, 0.5]);
  assert.throws(() => scoreReplay([{ id: 'x', label: { kind: 'complete-run', failing: ['z'] }, order, reached: 0 }]), { code: 'REPLAY_TEST_LOST' });
  assert.throws(() => scoreReplay([{ id: 'x', label: { kind: 'complete-run', failing: [] }, order, reached: 0 }, { id: 'y', label: { kind: 'co-change', failing: [] }, order, reached: 0 }]), { code: 'REPLAY_LABELS_MIXED' });
});

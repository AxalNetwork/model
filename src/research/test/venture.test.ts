import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, merge, planResearch, quotingReader, type BenchTask, type ReaderFn } from '../index.ts';
import { GATE } from './simulate.ts';
import { input } from './support.ts';
import { measure, ventureTasks } from './venture.ts';

const disputed = (n: number): BenchTask[] => [...ventureTasks('a')].sort((x, y) => Number(y.questions.some((q) => q.disputed)) - Number(x.questions.some((q) => q.disputed))).slice(0, n);

test('two sources that disagree leave a trace, although the search refused to answer', () => {
  const plan = planResearch(input()), report = (reason: string, question = 'q1') => ({ reader: plan.assignments.find((a) => a.questions.some((q) => q.id === 'q1'))!.reader, report: { snapshot: 's', findings: [], unanswered: [{ question, reason }] } });
  const m = merge(plan, [report('conflicting_evidence')], () => null);
  assert.deepEqual([m.disputed, m.needsHuman, m.unanswered], [['q1'], ['q1'], ['q1', 'q2']]);
  assert.deepEqual(merge(plan, [report('not_covered_by_sources')], () => null).disputed, []);
  // A reader cannot raise an alarm about a question that is not its own.
  assert.deepEqual(merge(plan, [report('conflicting_evidence', 'q2')], () => null).disputed, []);
});

test('splitting venture questions changes no answer, contradiction or evidence', async () => {
  const n = (s: string) => Number(s.split('/')[0]);
  // What the search gets right may grow, so only the least is fixed. Between the two sides nothing may differ.
  for (const [set, right, shown] of [['a', 49, 3], ['b', 54, 1]] as const) {
    const r = await measure(set), same = (s: typeof r.one) => [s.supported, s.complete, s.disputes, s.disputesWrong, s.distinctEvidence, s.repeatedEvidence, n(s.lostReaders)];
    assert.deepEqual(same(r.one), same(r.several), set); assert.ok(n(r.one.supported) >= right && n(r.one.disputes) >= shown, set);
    assert.deepEqual([r.questions.onlyOne, r.questions.onlySeveral, r.decision], [0, 0, 'keep_one'], set);
    assert.ok(r.pairs.every((p) => p.one.unauthorizedReads + p.several.unauthorizedReads === 0));
  }
});

test('two right answers from two reports of one kind are not called a contradiction', async () => {
  // Side by side, "What did the first company raise?" and "What did the second one raise?" have different amounts and both are right.
  for (const mix of ['near', 'spread'] as const) { const r = await measure('b', ventureTasks('b', mix)); assert.deepEqual([r.one.disputesWrong, r.several.disputesWrong], [0, 0], mix); }
});

test('silence about a contradiction is no right answer, and one side of it is none either', async () => {
  const quiet: ReaderFn = async (x) => { const r = await quotingReader(x); return { ...r, unanswered: r.unanswered.map((u) => ({ ...u, reason: 'nothing found' })) }; };
  const list = disputed(3), a = await measure('a', list, quotingReader), b = await measure('a', list, quiet), n = (s: string) => Number(s.split('/')[0]);
  assert.ok(n(a.one.disputes) > 0); assert.equal(n(b.one.disputes), 0); assert.equal(n(a.one.supported) - n(b.one.supported), n(a.one.disputes));
});

test('the reader is not told where the sources disagree', async () => {
  const seen: string[] = [], spy: ReaderFn = async (x) => { seen.push(JSON.stringify(x.assignment)); return quotingReader(x); };
  await measure('a', disputed(2), spy); assert.ok(seen.length > 3 && seen.every((s) => !s.includes('disputed') && !s.includes('needs')));
});

test('several readers that miss a contradiction which one reader shows are not enabled, however fast they are', async () => {
  const { pairs } = await measure('a'), of = (found: number) => pairs.map((p) => ({ ...p, several: { ...p.several, disputesFound: Math.min(found, p.several.disputesFound) } })), gate = GATE;
  assert.ok(compare(of(0), gate, 'measured').blockers.includes('disputes_missed')); assert.ok(!compare(of(9), gate, 'measured').blockers.includes('disputes_missed'));
  const p = pairs[0]!;
  assert.throws(() => compare([{ ...p, one: { ...p.one, disputesFound: p.one.disputes + 1 } }], gate, 'measured'));
  assert.throws(() => compare([{ ...p, one: { ...p.one, disputes: p.one.disputes + 1 } }], gate, 'measured'));
});

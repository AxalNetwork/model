import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId } from '#shared';
import { POLICY } from '#test-support/records';
import { build, cases, corpus, PURPOSE } from '../../retrieval/test/corpus.ts';
import { needsOf, type CaseSet } from '../../retrieval/index.ts';
import { benchmark, quotingReader, type BenchOptions, type BenchTask, type ReaderFn } from '../index.ts';
import { GATE } from './simulate.ts';
import { allowRead, researchTask, START } from './support.ts';
import { VirtualTimer } from './virtual.ts';

const set = (cases as CaseSet).cases.filter((c) => !c.expect.some((e) => e.startsWith('live-')) && c.reason !== 'needs_live_observation' && c.reason !== 'question_too_vague');
const tasks = (n: number): BenchTask[] => Array.from({ length: n }, (_, i) => {
  const id = deriveId('task', 'bench', i), task = researchTask({ taskId: id }), pick = [set[i % set.length]!, set[(i + 11) % set.length]!];
  return { id, task, decision: allowRead(task), questions: pick.map((c, k) => ({ id: c.id, facet: k ? 'architecture' : 'evidence', text: c.question, highRisk: false, needs: needsOf(c) })) };
});
function setup(over: Partial<BenchOptions> = {}) {
  const b = build(), timer = new VirtualTimer(START);
  const o: BenchOptions = { store: b.store, timer, reader: quotingReader, readerKind: 'quoting', grant: { principal: 'reader-1', purpose: PURPOSE, scopes: ['engineering'] }, ledger: () => b.state.ledger, currentCommit: () => corpus.commit, policyVersion: POLICY, isAuthentic: () => true, gate: GATE, reviewMs: { finding: 1000, conflict: 2000 }, ...over };
  return { b, go: (t = tasks(4)) => timer.run(benchmark(t, o)) };
}

test('both sides get the same questions and budget, and quoting without a model never enables two readers', async () => {
  const r = await setup().go(tasks(32));
  assert.equal(r.tasks, 32); assert.equal(r.decision, 'keep_one'); assert.ok(r.blockers.includes('simulated_not_measured'));
  assert.equal(r.one.supported.split('/')[1], r.two.supported.split('/')[1]);
  assert.ok(r.pairs.every((p) => p.one.unauthorizedReads === 0 && p.two.unauthorizedReads === 0 && !p.two.overrun));
  assert.ok(r.pairs.some((p) => p.one.supported === 2));
});

test('a reader never sees what the right answer is', async () => {
  const seen: string[] = [], spy: ReaderFn = async (x) => { seen.push(JSON.stringify(x.assignment)); return quotingReader(x); };
  await setup({ reader: spy }).go();
  assert.ok(seen.length > 8); assert.ok(seen.every((s) => !s.includes('needs') && !s.includes('passages')));
});

test('the order of the two sides alternates after one uncounted run', async () => {
  const order: number[] = [], spy: ReaderFn = async (x) => { order.push(x.assignment.questions.length); return quotingReader(x); };
  await setup({ reader: spy }).go();
  assert.deepEqual(order, [2, 2, 1, 1, 1, 1, 2, 2, 1, 1, 1, 1, 2]);
});

test('a reader that stays silent earns nothing on a question that has an answer', async () => {
  const mute: ReaderFn = async (x) => ({ snapshot: x.snapshot, findings: [], unanswered: x.assignment.questions.map((q) => ({ question: q.id, reason: 'nothing found' })) });
  const list = tasks(32), r = await setup({ reader: mute }).go(list), none = list.flatMap((t) => t.questions).filter((q) => !q.needs.length).length;
  assert.equal(r.one.supported, `${none}/64`);
  assert.ok(none > 0 && r.blockers.includes('nothing_supported'), 'being right by saying nothing is not support');
});

test('a loose gate and repeated tasks are refused', async () => {
  await assert.rejects(setup({ gate: { ...GATE, qualityMargin: 0.5 } }).go(), /gate is too loose/);
  await assert.rejects(setup().go([...tasks(1), ...tasks(1)]), /different tasks/);
});

test('an answer to a question without one is wrong', async () => {
  const list = tasks(4).map((t) => ({ ...t, questions: t.questions.map((q) => ({ ...q, needs: [] })) })), r = await setup().go(list);
  assert.ok(r.one.distinctEvidence > 0); assert.ok(Number(r.one.supported.split('/')[0]) < 8);
});

test('questions that change during the run void it', async () => {
  const list = tasks(3), sly: ReaderFn = async (x) => { list[2]!.questions[0]!.needs = []; return quotingReader(x); };
  await assert.rejects(setup({ reader: sly }).go(list), /changed during the run/);
});

test('nothing without a second reader or without a model counts as a measurement', async () => {
  const digest = `sha256:${'a'.repeat(64)}`, counted: ReaderFn = async (x) => quotingReader(x);
  for (const over of [{ readerKind: 'model' as const, modelDigest: digest }, { readerKind: 'model' as const, reader: counted }, { readerKind: 'model' as const, reader: counted, modelDigest: digest }]) assert.ok((await setup(over).go(tasks(32))).blockers.includes('simulated_not_measured'));
  const single = tasks(3).map((t) => ({ ...t, questions: t.questions.slice(0, 1) }));
  await assert.rejects(setup().go(single), /no task could be split/);
});

test('a real reader is measured even if the warm-up fails or one task had nothing to say', async () => {
  let calls = 0;
  const model: ReaderFn = async (x) => { const r = await quotingReader(x), use = { inputTokens: 0, outputTokens: 20, costMicros: 0 }; if (calls++ > 0 && r.findings.length) x.meter.hold(use)(use); return r; };
  const r = await setup({ readerKind: 'model', reader: model, modelDigest: `sha256:${'a'.repeat(64)}` }).go(tasks(32));
  assert.ok(!r.blockers.includes('simulated_not_measured'), r.blockers.join());
});

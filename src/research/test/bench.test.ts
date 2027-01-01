import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, digestOf } from '#shared';
import { POLICY } from '#test-support/records';
import { appendRevocation } from '../../intake/index.ts';
import { build, cases, corpus, decide, PURPOSE } from '../../retrieval/test/corpus.ts';
import { needsOf, type CaseSet } from '../../retrieval/index.ts';
import { benchmark, quotingReader, type BenchOptions, type BenchTask, type MeasurementRequest, type ReaderFn } from '../index.ts';
import { GATE } from './simulate.ts';
import { allowRead, researchTask, START } from './support.ts';
import { VirtualTimer } from './virtual.ts';

const verified = (request: MeasurementRequest) => ({ ...request, receipt: digestOf(request), reviewMs: 1200 });
const set = (cases as CaseSet).cases.filter((c) => !c.expect.some((e) => e.startsWith('live-')) && c.reason !== 'needs_live_observation' && c.reason !== 'question_too_vague');
const tasks = (n: number): BenchTask[] => Array.from({ length: n }, (_, i) => {
  const id = deriveId('task', 'bench', i), task = researchTask({ taskId: id }), pick = [set[i % set.length]!, set[(i + 11) % set.length]!];
  return { id, task, decision: allowRead(task), questions: pick.map((c, k) => ({ id: c.id, facet: k ? 'architecture' : 'evidence', text: c.question, highRisk: false, needs: needsOf(c), ...(c.reason === 'conflicting_evidence' ? { disputed: true as const } : {}) })) };
});
function setup(over: Partial<BenchOptions> = {}) {
  const b = build(), timer = new VirtualTimer(START);
  const o: BenchOptions = { store: b.store, timer, reader: quotingReader, readerKind: 'quoting', grant: { principal: 'reader-1', purpose: PURPOSE, scopes: ['engineering'] }, ledger: () => b.state.ledger, currentCommit: () => corpus.commit, policyVersion: POLICY, isAuthentic: () => true, gate: GATE, reviewMs: { finding: 1000, conflict: 2000 }, ...over };
  return { b, go: (t = tasks(4)) => timer.run(benchmark(t, o)) };
}

test('both sides get the same questions and budget, and quoting without a model never enables two readers', async () => {
  const r = await setup().go(tasks(32));
  assert.equal(r.tasks, 32); assert.equal(r.decision, 'keep_one'); assert.ok(r.blockers.includes('simulated_not_measured'));
  assert.equal(r.one.supported.split('/')[1], r.several.supported.split('/')[1]);
  assert.ok(r.pairs.every((p) => p.one.unauthorizedReads === 0 && p.several.unauthorizedReads === 0 && !p.several.overrun));
  assert.ok(r.pairs.some((p) => p.one.supported === 2));
  assert.equal(r.noveltyByTask.length, 32);
  assert.ok(r.novelty.shared > 0);
  assert.equal(r.novelty.onlySeveral, 0);
  console.log(JSON.stringify({ exercise: 'paired-research', tasks: r.tasks, pins: r.pinsDigest, basis: r.basis, decision: r.decision,
    novelty: r.novelty, single: r.one, multiple: r.several }));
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
  const list = tasks(32), r = await setup({ reader: mute }).go(list), none = list.flatMap((t) => t.questions).filter((q) => !q.needs.length && !q.disputed).length;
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
  const digest = () => `sha256:${'a'.repeat(64)}`, reset = () => {}, counted: ReaderFn = async (x) => quotingReader(x);
  for (const over of [{ readerKind: 'model' as const, modelDigest: digest, reset }, { readerKind: 'model' as const, reader: counted, reset }, { readerKind: 'model' as const, reader: counted, modelDigest: digest, reset }]) assert.ok((await setup(over).go(tasks(32))).blockers.includes('simulated_not_measured'));
  const single = tasks(3).map((t) => ({ ...t, questions: t.questions.slice(0, 1) }));
  await assert.rejects(setup().go(single), /no task could be split/);
});

test('a complete bound receipt port is required even if every arm reports tokens', async () => {
  let calls = 0;
  const model: ReaderFn = async (x) => { const r = await quotingReader(x), use = { inputTokens: 0, outputTokens: 20, costMicros: 0 }; if (calls++ > 0 && r.findings.length) x.meter.hold(use)(use); return r; };
  const o = { readerKind: 'model' as const, reader: model, modelDigest: () => `sha256:${'a'.repeat(64)}`, reset: () => {} }, r = await setup({ ...o, verifiedMeasurement: verified }).go(tasks(32));
  assert.ok(!r.blockers.includes('simulated_not_measured'), r.blockers.join());
  assert.equal(r.measurementReceipts.length, 64);
  assert.equal(r.one.reviewMsPerTask, 1200);
  assert.ok((await setup(o).go(tasks(32))).blockers.includes('simulated_not_measured'), 'self-reported tokens are insufficient');
  assert.ok((await setup({ ...o, verifiedMeasurement: (request) => ({ ...verified(request), receipt: digestOf('replay') }) }).go(tasks(32))).blockers.includes('simulated_not_measured'));
  assert.ok((await setup({ ...o, verifiedMeasurement: (request) => ({ ...verified(request), model: digestOf('another model') }) }).go(tasks(32))).blockers.includes('simulated_not_measured'));
});

/** One question on each facet, all with an answer. */
const wide = (n: number): BenchTask[] => {
  const facets = ['evidence', 'architecture', 'tests'] as const, own = set.filter((c) => c.expect.length);
  return tasks(n).map((t, i) => ({ ...t, questions: facets.map((facet, k) => { const c = own[(i + k * 9) % own.length]!; return { id: c.id, facet, text: c.question, highRisk: false, needs: needsOf(c) }; }) }));
};
const HELD = { inputTokens: 10, outputTokens: 1, costMicros: 100 };

test('three specialists share the budget of one reader, and a task with two facets is left out', async () => {
  const slices: number[] = [], spy: ReaderFn = async (x) => { slices.push(x.assignment.slice.maxInputTokens); return quotingReader(x); };
  const r = await setup({ specialists: 3, reader: spy }).go([...wide(2), ...tasks(4).slice(2)]);
  assert.deepEqual([r.tasks, r.downgraded, r.pins.specialists], [2, 2, 3]); assert.ok(r.pairs.every((p) => p.one.readers === 1 && p.several.readers === 3));
  assert.deepEqual([slices.length, slices[1], slices[2]! * 3], [9, 36_000, 36_000]);
  await assert.rejects(setup({ specialists: 4 as never }).go(), /two or three/);
});

test('what goes wrong in a branch is counted against its side, and its charge stays', async () => {
  const run = async (fault: (x: Parameters<ReaderFn>[0]) => Promise<Awaited<ReturnType<ReaderFn>> | null>) => {
    const reader: ReaderFn = async (x) => { if (x.assignment.reader === 'reader-3') { const r = await fault(x); if (r) return r; } return quotingReader(x); };
    return (await setup({ specialists: 3, reader }).go(wide(4)));
  };
  const good = await run(async () => null), lost = (r: typeof good) => r.pairs.reduce((n, p) => n + p.several.supported, 0);
  assert.equal(good.questions.onlyOne, 0);
  for (const [name, field, fault] of [
    ['denied', 'failed', async () => { throw new Error('the reader may not read this'); }],
    ['out of budget', 'exhausted', async (x: Parameters<ReaderFn>[0]) => { x.meter.hold(HELD)(HELD); x.meter.hold({ ...HELD, inputTokens: 1e6 }); return null; }],
  ] as const) {
    const r = await run(fault);
    assert.ok(r.pairs.every((p) => p.several[field] === 1 && p.one[field] === 0), name); assert.equal(r.several.lostReaders, '4/12', name);
    assert.ok(r.questions.onlyOne > 0 && lost(r) < lost(good), `${name}: the claim that was lost shows`);
    if (field === 'exhausted') assert.equal(r.several.cancelledCostMicros, 400);
  }
  const twice = await run(async (x) => { const r = await quotingReader(x); return { ...r, findings: r.findings.flatMap((f) => [f, structuredClone(f)]) }; });
  assert.ok(twice.several.duplicateShare > good.several.duplicateShare); assert.equal(twice.several.distinctEvidence, good.several.distinctEvidence, 'saying it twice is no further evidence');
});

test('a comparison that was stopped, or whose index, rights or model changed on the way, has no result', async () => {
  const stop = new AbortController(); let calls = 0;
  await assert.rejects(setup({ signal: stop.signal, reader: async (x) => { if (++calls === 3) stop.abort(); return quotingReader(x); } }).go(), /was stopped/);
  let model = 'a', n = 0; const o = { modelDigest: () => `sha256:${model.repeat(64)}`, reader: (async (x) => { if (++n === 4) model = 'b'; return quotingReader(x); }) as ReaderFn };
  await assert.rejects(setup(o).go(), /changed during the run/);
  let k = 0; const s: ReturnType<typeof setup> = setup({ reader: async (x) => { if (++k === 4) s.b.state.ledger = appendRevocation(s.b.state.ledger, { sourceKey: 'src_other', uses: 'all', reason: 'withdrawn', actor: 'owner', at: START }); return quotingReader(x); } });
  await assert.rejects(s.go(), /changed during the run/);
  let g = 0; const v: ReturnType<typeof setup> = setup({ reader: async (x) => { if (++g === 4) v.b.store.purge(v.b.state.ledger, '2099-01-01T00:00:00Z'); return quotingReader(x); } });
  const was = v.b.store.generation; await assert.rejects(v.go(), /changed during the run/); assert.notEqual(v.b.store.generation, was);
  const a = await setup().go(), b = await setup().go(); assert.equal(a.pinsDigest, b.pinsDigest); assert.deepEqual(a.pairs, b.pairs);
  assert.notEqual((await setup().go(tasks(3))).pinsDigest, a.pinsDigest);
});

test('a commit, a right or a reader that changes during the comparison ends it', async () => {
  let head = corpus.commit, n = 0;
  await assert.rejects(setup({ currentCommit: () => head, reader: async (x) => { if (++n === 4) head = 'b'.repeat(40); return quotingReader(x); } }).go(), /changed/);
  let blink = false; n = 0;
  await assert.rejects(setup({ currentCommit: () => { const was = blink; blink = false; return was ? 'b'.repeat(40) : corpus.commit; }, reader: async (x) => { blink = ++n === 4; return quotingReader(x); } }).go(), /older commit/, 'also if it is back at once');
  head = corpus.commit; n = 0;
  await assert.rejects(setup({ currentCommit: () => head, reset: () => { if (++n === 4) head = 'b'.repeat(40); } }).go(), /changed/);
  const scopes = ['engineering']; n = 0;
  await assert.rejects(setup({ grant: { principal: 'reader-1', purpose: PURPOSE, scopes }, reader: async (x) => { if (++n === 4) scopes.push('founders'); return quotingReader(x); } }).go(), /changed/);
});

test('one reader that reports tokens does not hide another that only quotes', async () => {
  const use = { inputTokens: 0, outputTokens: 20, costMicros: 0 }, speaks = (all: boolean): ReaderFn => async (x) => { const r = await quotingReader(x); if (all || x.assignment.questions.length > 1 || x.assignment.questions[0]!.facet === 'evidence') x.meter.hold(use)(use); return r; };
  const measured = async (all: boolean) => !(await setup({ reader: speaks(all), readerKind: 'model', modelDigest: () => `sha256:${'a'.repeat(64)}`, reset: () => {}, verifiedMeasurement: verified }).go(tasks(32))).blockers.includes('simulated_not_measured');
  assert.deepEqual([await measured(true), await measured(false)], [true, false]);
});

test('timed rights expiry voids a paired replay without ledger or index changes', async () => {
  const timer = new VirtualTimer(START);
  const expiry = new Date(Date.parse(START) + 10).toISOString();
  const d = corpus.documents.find((entry) => entry.id === 'r-queue')!;
  const isolated = build(':memory:', [d]);
  const decision = allowRead(researchTask());
  isolated.store.setDecisions(decide('src_r-queue', d.revision ?? 'r1', expiry).map((right) => ({ ...right, id: right.id + '-expiry' })), ['src_r-queue'], { asOf: START, digest: decision.digest, seq: 0 });
  const generation = isolated.store.generation;
  const reader: ReaderFn = async (x) => { await timer.sleep(20, x.signal); return quotingReader(x); };
  try {
    await assert.rejects(timer.run(benchmark(tasks(3), {
      store: isolated.store, timer, reader, readerKind: 'quoting', grant: { principal: 'reader-1', purpose: PURPOSE, scopes: ['engineering'] },
      ledger: () => [], currentCommit: () => corpus.commit, policyVersion: POLICY, isAuthentic: () => true,
      gate: GATE, reviewMs: { finding: 1000, conflict: 2000 },
    })), /changed during the run/);
    assert.equal(isolated.store.generation, generation);
  } finally { isolated.store.close(); }
});

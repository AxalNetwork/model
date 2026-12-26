import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { SyntheticModel } from '../../../src/inference/index.ts';
import { assess, casesOf, planCells, runBenchmark, type BenchOptions, type HostSample } from '../harness.ts';
import { ANSWERS, syntheticBench, syntheticEntry } from '../synthetic.ts';
import { buildMessages, CASES, expectedOf, suiteDigest } from '../workload.ts';

const SMALL = { rounds: 1, contexts: [8192], parallel: [1], builds: [false] };
const answer = (requestId: string): string => JSON.stringify(ANSWERS[requestId.split('/').at(-1)!]);
const one = (over: Partial<BenchOptions> = {}, entry = syntheticEntry('m')) => syntheticBench({ plan: SMALL, subjects: [{ entry, adapter: new SyntheticModel(entry, (r) => answer(r.requestId)) }], ...over });

test('the full dry run repeats bit for bit and covers every planned cell', async () => {
  const [a, b] = [await runBenchmark(syntheticBench()), await runBenchmark(syntheticBench())];
  assert.equal(a.digest, b.digest);
  assert.equal(a.cells.length, 3 * 3 * 8);
  assert.equal(new Set(a.cells.map((c) => c.id)).size, a.cells.length);
  const get = (id: string) => a.summary.filter((s) => s.modelId === id);
  assert.ok(get('synthetic-good').every((s) => s.calls === 24 && s.correct === 24));
  assert.ok(get('synthetic-broken').every((s) => s.calls === 24 && s.valid === 0));
  assert.ok(get('synthetic-too-large').every((s) => s.calls === 0 && s.refusals.join() === 'INSUFFICIENT_MEMORY'));
  // Every model answered the same prompts in the same round.
  const prompts = (id: string) => a.observations.filter((o) => o.cellId.startsWith(id)).map((o) => `${o.cellId.slice(id.length)} ${o.caseId} ${o.promptDigest}`).sort();
  assert.deepEqual(prompts('synthetic-good'), prompts('synthetic-broken'));
  assert.ok(a.summary.every((s) => assess(a, s).includes('NOT_MEASURED')), 'a synthetic run can never recommend a model');
});

test('the seed fixes the order, and another seed changes order and prompts', () => {
  const plan = syntheticBench().plan;
  const order = (seed: string) => planCells({ ...plan, seed }, ['a', 'b', 'c']).map((c) => c.id);
  assert.deepEqual(order('s1'), order('s1'));
  assert.notDeepEqual(order('s1'), order('s2'));
  assert.deepEqual([...order('s1')].sort(), [...order('s2')].sort());
  // A model runs its loads together, so it is loaded once in each round.
  const first = planCells({ ...plan, seed: 's1' }, ['a', 'b']).slice(0, 16).map((c) => `${c.round}${c.modelId}`);
  assert.equal(first.filter((x, i) => x !== first[i - 1]).length, 2);
  assert.notDeepEqual(casesOf(plan, 1, 8192).map((c) => c.id), casesOf({ ...plan, seed: 'other' }, 1, 8192).map((c) => c.id));
});

test('the graders accept the right answer and reject plausible wrong ones', () => {
  const parsed = (id: string, value: unknown) => { const c = CASES.find((x) => x.id === id)!; return c.grade(expectedOf(c).parse({ text: JSON.stringify(value), finishReason: 'stop', usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }, timeToFirstTokenMs: 1, peakMemoryBytes: null })); };
  for (const c of CASES) assert.equal(parsed(c.id, ANSWERS[c.id]), true, c.id);
  assert.equal(parsed('triage-type-error', { kind: 'type_error', file: 'src/leases.ts', line: 9 }), false);
  assert.equal(parsed('extract-hono-routes', { routes: ['POST /webhooks/ci', 'GET /health'] }), false);
  assert.equal(parsed('review-correct-code', { line: 4, class: 'off_by_one' }), false);
  assert.equal(parsed('write-typescript', { code: 'export function chunk(items { throw new RangeError() }' }), false);
  assert.equal(parsed('write-typescript', { code: 'function chunk() { throw new RangeError() }' }), false);
  assert.equal(parsed('plan-order', { order: ['diagnose', 'patch', 'fixture', 'test', 'review', 'deploy'] }), false);
  assert.equal(parsed('tool-choice', { calls: [{ name: 'read_file', arguments: { path: 'src/leases.ts' } }] }), false);
  assert.equal(parsed('tool-choice', { calls: [] }), false);
  assert.equal(parsed('needle-long-context', { value: 24 }), false);
  assert.match(suiteDigest(), /^sha256:/);
});

test('the hidden fact sits inside the filler, and a nonce changes the start of every prompt', () => {
  const c = CASES.find((x) => x.needle)!;
  const text = (nonce: string) => buildMessages(c, 20_000, nonce).at(-1)!.content;
  const at = text('n1').indexOf('REVIEW_WINDOW_HOURS = 37') / text('n1').length;
  assert.ok(at > 0.25 && at < 0.45, String(at));
  assert.ok(text('n1').length <= 20_400);
  assert.notEqual(text('n1').slice(0, 60), text('n2').slice(0, 60));
});

for (const [reason, over] of [
  ['RIGHTS_MISSING', { mayRun: () => false }],
  ['RIGHTS_MISSING', { mayRun: () => { throw new Error('policy is down'); } }],
  ['INSUFFICIENT_MEMORY', { modelBytesAllowed: () => null }],
  ['INSUFFICIENT_MEMORY', { modelBytesAllowed: () => 19e9 }],
] as [string, Partial<BenchOptions>][]) test(`refused before the runtime is touched: ${reason} (${Object.keys(over).join()})`, async () => {
  const o = one(over);
  const report = await runBenchmark(o);
  assert.deepEqual(report.cells.map((c) => [c.status, c.reason]), [['refused', reason]]);
  const model = o.subjects[0]!.adapter as SyntheticModel;
  assert.equal(model.calls + model.closed, 0);
});

test('a load that the model or the setup does not support is refused, not skipped', async () => {
  const entry = syntheticEntry('m', { contextTokens: 8192, parallel: 1 });
  const { startBuild: _, ...o } = syntheticBench({ plan: { ...SMALL, contexts: [8192, 32_768], parallel: [1, 2], builds: [false, true] }, subjects: [{ entry, adapter: new SyntheticModel(entry, (r) => answer(r.requestId)) }] });
  const report = await runBenchmark(o);
  assert.equal(report.cells.length, 8);
  assert.equal(report.cells.filter((c) => c.status === 'run').length, 1);
  assert.deepEqual([...new Set(report.cells.flatMap((c) => c.reason ?? []))].sort(), ['CONTEXT_EXCEEDED', 'NO_BUILD_CONFIGURED', 'PARALLEL_UNSUPPORTED']);
});

test('weights that differ from the pinned entry are not measured', async () => {
  const entry = syntheticEntry('m');
  const adapter = new SyntheticModel(entry, () => '{}', { identity: { weightsDigest: 'sha256:other' as never } });
  const report = await runBenchmark(one({ subjects: [{ entry, adapter }] }));
  assert.equal(report.cells[0]!.reason, 'MODEL_MISMATCH');
  assert.equal(adapter.calls, 0);
  assert.ok(assess(report, report.summary[0]!).includes('INCOMPLETE'));
});

test('a cell without budget is refused, and a failed run keeps its cost', async () => {
  const o = one();
  await runBenchmark(o);
  const again = await runBenchmark(o);
  assert.equal(again.cells[0]!.reason, 'RESERVATION_STATE', 'the same seed cannot run twice on one budget');
  const entry = syntheticEntry('m');
  const failing = one({ subjects: [{ entry, adapter: new SyntheticModel(entry, () => ({ fail: 'ADAPTER_UNAVAILABLE' })) }] });
  const report = await runBenchmark(failing);
  assert.ok(report.observations.every((x) => x.status === 'failed' && x.code === 'ADAPTER_UNAVAILABLE' && x.inputTokens === null));
  assert.equal(report.cells[0]!.costMicros, null, 'unknown usage is an unknown cost');
  assert.equal(failing.ledger.account(failing.taskId).unresolvedCount, 1);
});

test('a hanging model times out and its process is ended', async () => {
  const entry = syntheticEntry('m');
  const adapter = new SyntheticModel(entry, () => ({ hang: true, ignoreAbort: true }));
  const report = await runBenchmark(syntheticBench({ plan: { ...SMALL, caseIds: ['tool-choice'], callTimeoutMs: 20 }, subjects: [{ entry, adapter }] }));
  assert.equal(report.observations[0]!.status, 'timeout');
  assert.equal(adapter.closed, 2, 'once for the cold start and once after the timeout');
});

test('a machine reading that is missing stays unknown, and swap or low memory blocks a recommendation', async () => {
  const run = async (samples: HostSample[]) => {
    let i = 0;
    const r = await runBenchmark(one({ sample: () => samples[Math.min(i++, samples.length - 1)]! }));
    return { s: r.summary[0]!, reasons: assess(r, r.summary[0]!) };
  };
  const good: HostSample = { totalBytes: 100, availableBytes: 40, swapUsedBytes: 5, milliwatts: 1000 };
  const fine = await run([good]);
  assert.deepEqual([fine.s.minHeadroomPpm, fine.s.swapGrowthBytes], [400_000, 0]);
  const partial = await run([good, { ...good, availableBytes: null, swapUsedBytes: null, milliwatts: null }]);
  assert.deepEqual([partial.s.minHeadroomPpm, partial.s.swapGrowthBytes, partial.s.energyMwh], [null, null, null]);
  assert.ok(partial.reasons.includes('HEADROOM_UNKNOWN') && partial.reasons.includes('SWAP_UNKNOWN'));
  const tight = await run([good, { ...good, availableBytes: 19, swapUsedBytes: 6 }]);
  assert.ok(tight.reasons.includes('HEADROOM_TOO_SMALL') && tight.reasons.includes('SWAP_GREW'));
});

test('an edited report is noticed', async () => {
  const r = await runBenchmark(one());
  const edited = structuredClone(r);
  edited.summary[0]!.correct = 1;
  assert.ok(!assess(r, r.summary[0]!).includes('REPORT_CHANGED'));
  assert.ok(assess(edited, edited.summary[0]!).includes('REPORT_CHANGED'));
});

test('real and synthetic models cannot share a report, and hosted models never run', async () => {
  await assert.rejects(runBenchmark(one({ machine: { profile: 'x', origin: 'measured' } })), { code: 'PLAN_INVALID' });
  const hosted = syntheticEntry('h', { locality: 'hosted', runtime: { name: 'hosted', version: '1' } });
  await assert.rejects(runBenchmark(one({ machine: { profile: 'x', origin: 'measured' }, clock: new ManualClock('2026-12-24T13:00:00.000Z') }, hosted)), { code: 'HOSTED_DISABLED' });
  await assert.rejects(runBenchmark({ ...one(), plan: { ...one().plan, caseIds: ['unknown'] } }), { code: 'PLAN_INVALID' });
});

test('a call that reused a cached prompt, or did not say, is counted', async () => {
  for (const [cachedInputTokens, uncertain] of [[0, 0], [5, CASES.length], [null, CASES.length]] as const) {
    const entry = syntheticEntry('m');
    const r = await runBenchmark(one({ subjects: [{ entry, adapter: new SyntheticModel(entry, (x) => ({ text: answer(x.requestId), usage: { cachedInputTokens } })) }] }));
    assert.equal(r.summary[0]!.cacheUncertain, uncertain);
  }
});

/** Loads at its first request and frees its memory on close, like MLX-LM. */
class LazyModel extends SyntheticModel {
  resident = false;
  readonly onLoad: () => void;
  constructor(entry: ReturnType<typeof syntheticEntry>, onLoad: () => void, managed = true) { super(entry, (r) => answer(r.requestId), { managed }); this.onLoad = onLoad; }
  override countTokens(m: Parameters<SyntheticModel['countTokens']>[0]): Promise<number> { if (!this.resident) { this.resident = true; this.onLoad(); } return super.countTokens(m); }
  override close(): Promise<void> { this.resident = false; return super.close(); }
}
const large = (id: string) => syntheticEntry(id, { memory: { peakBytes: 40e9, basis: 'projected' } });

test('only the measured model is in memory, and a runtime that cannot be stopped counts against the others', async () => {
  const run = async (managed: boolean) => {
    let most = 0;
    const models = [large('m1'), large('m2')].map((entry, i) => ({ entry, adapter: new LazyModel(entry, () => { most = Math.max(most, models.filter((m) => m.adapter.resident).length); }, managed || i === 0) }));
    return { r: await runBenchmark(one({ subjects: models, modelBytesAllowed: () => 50e9 })), most };
  };
  const swapped = await run(true);
  assert.deepEqual([swapped.most, swapped.r.cells.map((c) => c.status)], [1, ['run', 'run']]);
  const shared = await run(false);
  assert.deepEqual(shared.r.cells.map((c) => [c.modelId, c.reason]).sort(), [['m1', 'INSUFFICIENT_MEMORY'], ['m2', null]]);
});

test('loading the weights is measured, and not as part of an answer', async () => {
  let now = 0;
  const entry = syntheticEntry('m');
  const r = await runBenchmark(one({ monotonicMs: () => (now += 1), subjects: [{ entry, adapter: new LazyModel(entry, () => { now += 60_000; }) }] }));
  assert.ok(r.cells[0]!.loadMs! >= 60_000);
  assert.ok(r.observations.every((o) => o.totalMs < 1_000));
});

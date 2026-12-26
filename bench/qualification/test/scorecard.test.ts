import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { CALIBRATION, readTree } from '../../../eval/spec/calibration/cases.ts';
import { loadGates, scoreTrials, type Submission, type TrialRecord } from '../../../eval/spec/index.ts';
import { SyntheticModel } from '../../../src/inference/index.ts';
import type { UnitEconomics } from '../../../src/ledger/index.ts';
import { runBenchmark, type BenchReport } from '../../models/harness.ts';
import { ANSWERS, syntheticBench, syntheticEntry } from '../../models/synthetic.ts';
import { scorecard, type Scorecard, type ScorecardInput } from '../index.ts';

const D = digestOf('evidence');
const load = { contextTokens: 8192, parallel: 1, build: false };
const EMPTY: Submission = { abstained: false, abstentionReason: null, facts: [], retrieved: null, findings: [], causes: [], changeDigest: null };
/** One of the coding cases is accepted in the first round and refused in the second. */
const evaluation = (reviewMs: number | null = 500) => {
  const trials: TrialRecord[] = [1, 2].flatMap((repeat) => CALIBRATION.map(({ prompt: { caseId } }) => {
    const good = caseId === 'cal-invoice-scope' && repeat === 1;
    return { schemaVersion: 'axal.eval/1', trialId: `trial-${caseId}-${repeat}`, caseId, repeat, systemId: 'system-m', status: 'completed', submission: { ...EMPTY, changeDigest: good ? D : null }, execution: good ? { reproduced: true, repaired: true, testsPassed: 2, testsFailed: 0, regressions: null, mutants: null, independentVerdict: 'accept', trialDigest: D, reviewDigest: D } : null, observedEffects: [], elapsedMs: 1000, timeToAcceptedMs: good ? 60_000 : null, reviewMs, costMicros: 10, currency: 'USD', tokens: { local: 10, hosted: 0 }, receipts: [] };
  }));
  return scoreTrials({ systemId: 'system-m', cases: CALIBRATION, trials, plannedRepeats: 2, read: readTree, gates: loadGates() });
};
const bench = (flaky = false, rounds = 2): Promise<BenchReport> => {
  const entry = syntheticEntry('m'); let n = 0;
  const reply = (id: string): string => { const c = id.split('/').at(-1)!; return flaky && c === 'tool-choice' && (n += 1) === 1 ? '{"calls":[]}' : JSON.stringify(ANSWERS[c]); };
  return runBenchmark(syntheticBench({ plan: { rounds, contexts: [8192], parallel: [1], builds: [false] }, subjects: [{ entry, adapter: new SyntheticModel(entry, (r) => reply(r.requestId)) }] }));
};
const get = (c: Scorecard, id: string) => c.measures.find((m) => m.id === id)!;
const card = (b: BenchReport, over: Partial<ScorecardInput> = {}) => scorecard({ modelId: 'm', load, bench: b, evaluation: null, economics: null, ...over });

test('a card carries every measure, and what was not measured is null with a reason', async () => {
  const c = card(await bench());
  assert.deepEqual(c.measures.map((m) => m.id), ['loading_time', 'time_to_first_token', 'tokens_per_second', 'peak_memory', 'context_utilization', 'tool_call_correctness', 'smoke_correctness', 'smoke_consistency', 'task_correctness', 'first_pass_repair_rate', 'repeat_consistency', 'review_time', 'cost_per_accepted_task']);
  assert.ok(c.measures.every((m) => (m.value === null) === (typeof m.reason === 'string' && m.reason.length > 0)));
  assert.deepEqual([c.origin, get(c, 'task_correctness').value, get(c, 'cost_per_accepted_task').value, c.missing.includes('review_time')], ['synthetic', null, null, true]);
  assert.equal(get(c, 'smoke_correctness').value, 1_000_000);
});

test('one wrong tool call shows in correctness and in consistency', async () => {
  const c = card(await bench(true));
  assert.deepEqual([get(c, 'tool_call_correctness'), get(c, 'smoke_consistency')].map((m) => [m.value, m.n]), [[500_000, 2], [875_000, 8]]);
  assert.equal(get(card(await bench(false, 1)), 'smoke_consistency').reason, 'the plan has one round');
});

test('the evaluation counts first attempts only, and an untimed review makes the time unknown', async () => {
  const b = await bench();
  const report = evaluation();
  const c = card(b, { evaluation: { report, origin: 'synthetic' }, economics: { costPerAcceptedMicros: 77, accepted: 1, withheld: [] } as unknown as UnitEconomics });
  const m = report.metrics['independentlyAccepted']!;
  assert.deepEqual([m.numerator, get(c, 'first_pass_repair_rate').value, get(c, 'first_pass_repair_rate').n], [1, Math.round(1e6 / m.denominator), m.denominator]);
  assert.equal(get(c, 'repeat_consistency').value, Math.round((report.consistency!.sameVerdictEveryTime.numerator * 1e6) / CALIBRATION.length));
  assert.deepEqual([get(c, 'review_time').value, get(c, 'cost_per_accepted_task').value], [report.economics.reviewMsPerAccepted, 77]);
  assert.equal(get(card(b, { evaluation: { report: evaluation(null), origin: 'synthetic' } }), 'review_time').reason, 'a review was not timed');
  assert.equal(get(card(b, { economics: { costPerAcceptedMicros: null, accepted: 1, withheld: ['UNRESOLVED_COST'] } as unknown as UnitEconomics }), 'cost_per_accepted_task').reason, 'UNRESOLVED_COST');
});

test('one synthetic part makes the whole card synthetic', async () => {
  const { digest: _, ...body } = await bench();
  const measured = { ...body, origin: 'measured' as const };
  const real = { ...measured, digest: digestOf(measured) } as BenchReport;
  assert.equal(card(real).origin, 'measured');
  assert.equal(card(real, { evaluation: { report: evaluation(), origin: 'synthetic' } }).origin, 'synthetic');
});

test('a changed report and an unknown load are refused', async () => {
  const b = await bench();
  assert.throws(() => card({ ...b, origin: 'measured' }), { code: 'REPORT_CHANGED' });
  assert.throws(() => card(b, { evaluation: { report: { ...evaluation(), cases: 1 }, origin: 'measured' } }), { code: 'REPORT_CHANGED' });
  assert.throws(() => card(b, { load: { ...load, contextTokens: 9 } }), { code: 'SCORECARD_INVALID' });
});

test('a model that never ran has no numbers', async () => {
  const c = scorecard({ modelId: 'synthetic-too-large', load, bench: await runBenchmark(syntheticBench({ plan: { rounds: 1, contexts: [8192], parallel: [1], builds: [false] } })), evaluation: null, economics: null });
  assert.ok(c.measures.every((m) => m.value === null));
  assert.equal(get(c, 'loading_time').reason, 'no call ran: INSUFFICIENT_MEMORY');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareArms, REPLAY_LIMITS, scoreReplay, type ReplayCase } from '../replay.ts';

const failed = (...failing: string[]) => ({ kind: 'complete-run' as const, failing });
const row = (extra: Record<string, unknown> = {}): ReplayCase => ({ id: 'one', label: failed('a'), order: ['a', 'b'], reached: 1, ...extra }) as ReplayCase;
const code = (...rows: unknown[]): string => { try { scoreReplay(rows as ReplayCase[]); return 'scored'; } catch (error) { return (error as { code: string }).code; } };

test('the two cases of #222: a failure of 10 ms and a clean run of 90 ms are 100 ms of work', () => {
  const score = scoreReplay([{ id: 'red', label: failed('t'), order: ['t'], reached: 1, durations: { t: 10 } }, { id: 'green', label: failed(), order: ['t'], reached: 1, durations: { t: 90 } }]);
  assert.equal(score.schemaVersion, 'axal.test-replay/2');
  assert.equal(score.workload.labelled.msSerial, 100);
  assert.deepEqual([score.workload.failing.msSerial, score.msAll, score.msToFirst], [10, 10, 10]);
  assert.deepEqual([score.cases, score.nothingFailed, score.unranked], [2, 1, 1]);
  // The row that /1 scored with -2 ms.
  assert.equal(code({ id: 'x', label: failed('t'), order: ['t'], reached: 5, durations: { t: -2 } }), 'REPLAY_REACHED_INVALID');
});

test('a malformed row refuses the score with its own code', () => {
  const cases: [string, unknown[]][] = [
    ['REPLAY_CASE_DUPLICATE', [row(), row()]],
    ['REPLAY_CASE_ID_INVALID', [row({ id: '' })]], ['REPLAY_CASE_ID_INVALID', [row({ id: '  ' })]], ['REPLAY_CASE_ID_INVALID', [row({ id: 'one ' })]], ['REPLAY_CASE_ID_INVALID', [row({ id: 7 })]], ['REPLAY_CASE_ID_INVALID', [row({ id: 'x'.repeat(REPLAY_LIMITS.text + 1) })]],
    ['REPLAY_ORDER_INVALID', [row({ order: ['a', 'a'] })]], ['REPLAY_ORDER_INVALID', [row({ order: [], reached: 0 })]], ['REPLAY_ORDER_INVALID', [row({ order: ['a', ' '] })]], ['REPLAY_ORDER_INVALID', [row({ order: 'ab' })]], ['REPLAY_ORDER_INVALID', [row({ order: Object.assign(['a'], { length: 2 }) })]],
    ['REPLAY_REACHED_INVALID', [row({ reached: 3 })]], ['REPLAY_REACHED_INVALID', [row({ reached: -1 })]], ['REPLAY_REACHED_INVALID', [row({ reached: 0.5 })]], ['REPLAY_REACHED_INVALID', [row({ reached: NaN })]], ['REPLAY_REACHED_INVALID', [row({ reached: '1' })]],
    ['REPLAY_FAILING_DUPLICATE', [row({ label: failed('a', 'a') })]], ['REPLAY_FAILING_DUPLICATE', [row({ label: { ...failed('a'), flaky: ['a'] } })]],
    ['REPLAY_TEST_LOST', [row({ label: failed('c') })]], ['REPLAY_TEST_LOST', [row({ label: { ...failed(), flaky: ['c'] } })]],
    ['REPLAY_LABEL_INVALID', [row({ label: { kind: 'guess', failing: [] } })]], ['REPLAY_LABEL_INVALID', [row({ label: { kind: 'complete-run' } })]], ['REPLAY_LABEL_INVALID', [row({ label: undefined })]], ['REPLAY_LABEL_INVALID', [row({ label: { ...failed(), clean: true } })]],
    ['REPLAY_DURATION_INVALID', [row({ durations: { a: -2 } })]], ['REPLAY_DURATION_INVALID', [row({ durations: { a: NaN } })]], ['REPLAY_DURATION_INVALID', [row({ durations: { a: Infinity } })]], ['REPLAY_DURATION_INVALID', [row({ durations: { a: null } })]], ['REPLAY_DURATION_INVALID', [row({ durations: [1, 2] })]], ['REPLAY_DURATION_INVALID', [row({ elapsedMs: -1 })]],
    ['REPLAY_DURATION_UNKNOWN_TEST', [row({ durations: { c: 1 } })]],
    ['REPLAY_TOTAL_UNSAFE', [row({ durations: { a: Number.MAX_SAFE_INTEGER, b: 1 } })]], ['REPLAY_TOTAL_UNSAFE', [row({ durations: { a: Number.MAX_SAFE_INTEGER, b: 0 } }), row({ id: 'two', durations: { a: 1, b: 0 } })]], ['REPLAY_TOTAL_UNSAFE', [row({ durations: { a: Number.MAX_VALUE } })]],
    ['REPLAY_ROW_INVALID', [null]], ['REPLAY_ROW_INVALID', [row({ outcome: 'passed' })]], ['REPLAY_ROW_INVALID', [[]]],
    ['REPLAY_LABELS_MIXED', [row(), row({ id: 'two', label: { kind: 'co-change', failing: ['a'] } })]],
    ['REPLAY_ROWS_INVALID', Array.from({ length: REPLAY_LIMITS.cases + 1 }, () => null)],
  ];
  for (const [want, rows] of cases) assert.equal(code(...rows), want, JSON.stringify(rows).slice(0, 120));
  // One list for every row, so that the test needs no memory for it.
  const long = Array.from({ length: REPLAY_LIMITS.tests }, (_, i) => `t${i}`);
  assert.equal(code(...Array.from({ length: REPLAY_LIMITS.rows / REPLAY_LIMITS.tests + 1 }, (_, i) => row({ id: `c${i}`, order: long, label: null }))), 'REPLAY_ROWS_INVALID');
  assert.throws(() => scoreReplay('rows' as unknown as ReplayCase[]), { code: 'REPLAY_ROWS_INVALID' });
  assert.equal(code(row({ reached: 0 }), row({ id: 'two', reached: 2, durations: { a: 0 } })), 'scored', 'the ends of each range are allowed');
});

test('a missing time stays unknown, and the part that is known is stated apart', () => {
  // `constructor` is a name that every object answers to.
  const score = scoreReplay([row({ order: ['a', 'constructor'], durations: { a: 5 } }), row({ id: 'two', durations: { a: 1, b: 2 } }), row({ id: 'three', label: null, durations: { a: 1_000 } })]);
  assert.deepEqual(score.workload.labelled, { cases: 2, tests: 4, timedTests: 3, coverage: 0.75, timedCases: 1, msKnown: 8, msSerial: null });
  assert.equal(score.msAll, null);
  assert.equal(score.msToFirst, 6, 'the time until the first failure needs only the tests before it');
  assert.equal(scoreReplay([row({ order: ['b', 'a'], durations: { a: 1 } })]).msToFirst, null);
  assert.equal(scoreReplay([row({ order: ['constructor', 'a'], durations: { a: 1 } })]).msToFirst, null);
  assert.equal(score.unlabelled, 1);
  assert.deepEqual(scoreReplay([]).workload.labelled, { cases: 0, tests: 0, timedTests: 0, coverage: null, timedCases: 0, msKnown: 0, msSerial: null });
});

test('a share that is not whole is never printed as 1, and one that is not nothing never as 0', () => {
  const order = Array.from({ length: 5_691 }, (_, i) => `t${i}`);
  const timed = (from: number, to: number) => scoreReplay([row({ label: failed('t0'), order, durations: Object.fromEntries(order.slice(from, to).map((path) => [path, 1])) })]).workload.labelled;
  assert.deepEqual([timed(1, 5_691).coverage, timed(1, 5_691).msSerial, timed(0, 5_691).coverage, timed(0, 1).coverage, timed(0, 0).coverage], [0.999, null, 1, 0.001, 0]);
  const ten = order.slice(0, 11);
  const many = scoreReplay(Array.from({ length: 3_000 }, (_, i) => row({ id: `c${i}`, label: failed(i ? 't0' : 't10'), order: ten })));
  assert.deepEqual([many.recallAt5, many.recallAt10, many.precision, many.meanReciprocalFirst], [0.999, 0.999, 0.999, 0.999]);
});

test('a test that failed and passed is neither a failure nor a pass', () => {
  const score = scoreReplay([row({ label: { ...failed(), flaky: ['a'] }, reached: 2 }), row({ id: 'two', label: { ...failed('b'), flaky: ['a'] }, reached: 2 })]);
  assert.deepEqual([score.nothingFailed, score.flakyOnly, score.unranked, score.flaky, score.failing], [0, 1, 1, 2, 1]);
  assert.equal(score.extra, 0, 'the flaky test is not one that passed');
  assert.equal(score.medianFirst, 2, 'and it is not the first failure');
});

test('nothing failed: there is a cost and no rank', () => {
  const score = scoreReplay([row({ label: failed(), durations: { a: 1, b: 2 } })]);
  assert.deepEqual([score.recallAt5, score.recallAt10, score.medianFirst, score.msAll, score.msToFirst, score.workload.labelled.msSerial], [null, null, null, null, null, 3]);
});

test('what was observed on parallel machines is not put into the serial time', () => {
  const score = scoreReplay([row({ durations: { a: 60, b: 50 }, elapsedMs: 70 })]);
  assert.deepEqual([score.observedElapsed, score.workload.labelled.msSerial], [{ cases: 1, ms: 70 }, 110]);
  assert.deepEqual(scoreReplay([row({ elapsedMs: 70 }), row({ id: 'two' })]).observedElapsed, { cases: 1, ms: null });
});

test('arms are compared only over the same tests, labels, times and required tests', () => {
  const [first, second] = [row({ durations: { a: 0.1, b: 0.2 } }), row({ order: ['b', 'a'], durations: { b: 0.2, a: 0.1 } })];
  const pair = compareArms({ first: [first], second: [second] }, { one: ['b'] });
  assert.deepEqual([pair.arms['first']!.medianFirst, pair.arms['second']!.medianFirst], [1, 2]);
  assert.deepEqual(pair.arms['first']!.workload, pair.arms['second']!.workload);
  assert.deepEqual([pair.mandatory.tests, pair.mandatory.stated, pair.workSaved, pair.failuresObserved], [1, 1, 0, true]);
  assert.equal(compareArms({ first: [first], second: [second] }).mandatory.tests, 2, 'without a list, every test is required');
  assert.equal(compareArms({ first: [second], second: [first] }).inventoryDigest, pair.inventoryDigest);
  const edited = { kind: 'co-change' as const, failing: ['a'] };
  assert.equal(compareArms({ first: [row({ label: edited })], second: [row({ label: edited })] }).failuresObserved, false);

  const refused = (want: string, other: ReplayCase[], required = {}): void => assert.throws(() => compareArms({ first: [first], second: other }, required), { code: want });
  refused('REPLAY_PAIR_CASES', [row({ id: 'two' })]);
  refused('REPLAY_PAIR_CASES', []);
  refused('REPLAY_PAIR_INVENTORY', [row({ order: ['a', 'b', 'c'], durations: { a: 0.1, b: 0.2 } })]);
  refused('REPLAY_PAIR_LABELS', [row({ label: failed('b'), durations: { a: 0.1, b: 0.2 } })]);
  refused('REPLAY_PAIR_TIMES', [row({ durations: { a: 0.1 } })]);
  refused('REPLAY_PAIR_TIMES', [row({ durations: { a: 0.1, b: 0.2 }, elapsedMs: 1 })]);
  refused('REPLAY_PAIR_MANDATORY', [second], { one: ['c'] });
  refused('REPLAY_PAIR_MANDATORY', [second], { two: ['a'] });
  for (const list of [[], 'a', ['a', 'a'], ['a', ''], [1], null, { 0: 'a' }]) refused('REPLAY_PAIR_MANDATORY', [second], { one: list });
  for (const all of [null, [], 'one']) assert.throws(() => compareArms({ first: [first], second: [second] }, all as unknown as Record<string, string[]>), { code: 'REPLAY_PAIR_MANDATORY' });
  assert.throws(() => compareArms({ first: [first] }), { code: 'REPLAY_PAIR_INVALID' });
});

test('two orders of the same tests have the same total to the last bit', () => {
  const durations: Record<string, number> = { t0: 0.1, t1: 0.2, t2: 0.3 };
  assert.notEqual(0.1 + 0.2 + 0.3, 0.3 + 0.2 + 0.1);
  const names = Object.keys(durations);
  const cost = (order: string[]): number | null => scoreReplay([{ id: 'x', label: failed('t0'), order, reached: 0, durations: Object.fromEntries(order.map((name) => [name, durations[name]!])) }]).msAll;
  assert.equal(cost(names), cost([...names].reverse()));
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AxalError } from '#shared';
import { explainFailure, type CausalAnswer, type Observation } from '../index.ts';
import { AS_OF, BASE, COMMIT, FAILED, OTHER, PAIRS, seen } from './pairs.ts';
import { causal, score, type HeldPair } from './score-pairs.ts';

const ask = (observations: Observation[]): CausalAnswer => explainFailure({ failed: FAILED, asOf: AS_OF, observations });
const sides = PAIRS.flatMap((pair) => (['left', 'right'] as const).map((side) => ({ name: `${pair.id}/${side}`, pair, want: pair[side].cause, records: [...pair.both, ...(pair[side].record ? [pair[side].record] : [])] })));

test('each pair: one record changes the answer, and without it there is none', () => {
  for (const { name, want, records } of sides) assert.deepEqual([name, ask(records).cause], [name, want]);
  for (const pair of PAIRS) {
    const answer = ask(pair.both);
    assert.deepEqual([pair.id, answer.verdict, answer.cause], [pair.id, 'open', null]);
    assert.ok(answer.alternatives.length && answer.next, `${pair.id} says what to read`);
  }
});

test('order, repeats, unrelated history and an unfinished run change nothing', () => {
  const noise = [
    seen('old-commit', { kind: 'symptom', code: 'runner-lost', subject: 'runner' }, { commit: OTHER }), seen('old-attempt', { kind: 'job', state: 'runner-lost' }, { run: { id: 99, attempt: 1 } }),
    seen('unfinished', { kind: 'same-check', on: 'base', result: 'unfinished' }, { run: { id: 80, attempt: 1 } }), seen('far', { kind: 'event', what: 'deployment', name: 'elsewhere', reaches: 'no' }),
    seen('tomorrow', { kind: 'same-check', on: 'this-commit', result: 'passed' }, { at: '2026-12-02T00:00:00.000Z' }), seen('stranger', { kind: 'same-check', on: 'base', result: 'failed-same' }, { commit: OTHER }),
  ];
  for (const { name, want, records } of sides) {
    const first = ask(records);
    assert.equal(ask([...records].reverse()).digest, first.digest, name);
    const again = ask([...records, ...records.map((record) => ({ ...record, id: `${record.id}-copy` }))]);
    assert.deepEqual([again.cause, again.alternatives], [first.cause, first.alternatives], name);
    const more = ask([...noise, ...records]);
    assert.equal(more.cause, want, name);
    assert.deepEqual(more.notUsed.map((one) => one.id), ['old-attempt', 'old-commit', 'stranger', 'tomorrow', 'unfinished'], name);
  }
});

test('no single record can be missing from a supported answer without the answer turning open or naming the same cause', () => {
  for (const { name, want, records } of sides) for (const gone of records) {
    const cause = ask(records.filter((record) => record !== gone)).cause;
    assert.ok(cause === null || cause === want, `${name} without ${gone.id} says ${cause}`);
  }
});

test('what came just before is a coincidence, and what came after cannot be a cause', () => {
  const symptom = seen('symptom', { kind: 'symptom', code: 'http-mismatch', subject: 'GET /health' });
  const answer = ask([symptom, seen('before', { kind: 'event', what: 'deployment', name: 'a', reaches: 'unknown' }), seen('after', { kind: 'event', what: 'deployment', name: 'b', reaches: 'yes' }, { at: '2026-12-01T10:30:00.000Z' })]);
  assert.deepEqual(answer.coincidences.map((one) => [one.name, one.why]), [['b', 'it came after the failure'], ['a', 'only its time is near']]);
  assert.equal(answer.verdict, 'open');
  assert.ok(answer.alternatives.find((one) => one.cause === 'other-deployment')?.missing.includes('without-deployment'));
});

test('a deployment that the service may depend on keeps the question open until it is ruled out', () => {
  const { records } = sides.find((one) => one.name === 'config-same/left')!;
  const maybe = seen('maybe', { kind: 'event', what: 'deployment', name: 'gateway', reaches: 'unknown' });
  assert.equal(ask([...records, maybe]).cause, null);
  assert.equal(ask([...records, maybe, seen('back', { kind: 'without', part: 'deployment', result: 'failed-same' })]).cause, 'configuration-regression');
});

test('a configuration rollback must be a distinct run observed after the failure', () => {
  const { pair } = sides.find((one) => one.name === 'config-or-deployment/left')!;
  const control = seen('rollback', { kind: 'without', part: 'configuration', result: 'passed' });
  assert.equal(ask([...pair.both, control]).cause, 'configuration-regression');
  for (const invalid of [
    { ...control, run: { id: FAILED.runId, attempt: FAILED.attempt } },
    { ...control, at: FAILED.failedAt },
  ]) {
    const answer = ask([...pair.both, invalid]);
    assert.equal(answer.cause, null);
    assert.deepEqual(answer.notUsed.map((item) => item.id), ['rollback']);
  }
});

test('a pass before the failure does not make a check unstable, and one after it does', () => {
  const records = [seen('symptom', { kind: 'symptom', code: 'assertion', subject: 'test/a.test.ts' }), seen('job', { kind: 'job', state: 'ran' }), seen('checkout', { kind: 'checkout', sha: COMMIT })];
  const pass = (at: string) => seen('pass', { kind: 'same-check', on: 'this-commit', result: 'passed' }, { at });
  assert.equal(ask([...records, pass('2026-12-01T07:00:00.000Z')]).cause, null);
  assert.equal(ask([...records, pass('2026-12-01T11:00:00.000Z')]).cause, 'unstable-check');
});

test('records that contradict each other are named, and neither is used', () => {
  const records = sides.find((one) => one.name === 'type-error-or-inherited/left')!.records;
  const answer = ask([...records, seen('base-2', { kind: 'same-check', on: 'base', result: 'failed-same' }, { run: { id: 91, attempt: 1 } })]);
  assert.deepEqual([answer.cause, answer.conflicts], [null, [{ about: 'base-run', ids: ['base', 'base-2'] }]]);
});

test('no evidence gives no cause, and a time that cannot be is an error', () => {
  const answer = ask([]);
  assert.deepEqual([answer.cause, answer.alternatives.every((one) => one.status === 'possible')], [null, true]);
  assert.throws(() => explainFailure({ failed: { ...FAILED, failedAt: '2027-01-01T00:00:00.000Z' }, asOf: AS_OF, observations: [] }), (error: unknown) => error instanceof AxalError && error.code === 'CAUSAL_TIME');
  assert.ok(COMMIT !== BASE);
});

test('the pairs of two other authors: no cause that the label does not have', () => {
  for (const [file, right] of [['pairs-1', 59], ['pairs-2', 58]] as const) {
    const got = score(JSON.parse(readFileSync(new URL(`./plants/${file}.json`, import.meta.url), 'utf8')) as HeldPair[], causal);
    assert.deepEqual([file, got.falseSure], [file, []]);
    assert.ok(got.right >= right, `${file}: ${got.right} of ${got.sides}`);
  }
});

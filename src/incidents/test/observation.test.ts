import assert from 'node:assert/strict';
import { test as it } from 'node:test';
import { compileSchema } from '#shared';
import { admitObservation, OBSERVATION_JSON_SCHEMA, observationId } from '../index.ts';
import { engine, OLD, R, smoke, test, version, WWW } from './support.ts';

const codeOf = (value: unknown): string => { const result = admitObservation(value); return result.ok ? 'ok' : result.issues[0]!.code; };
const base = test('failed', { runId: 1, attempt: 1, start: 0, at: 1 });
const live = smoke('passed', { start: 1, at: 2 });

it('accepts a valid observation, and the published schema agrees', () => {
  assert.equal(codeOf(base), 'ok');
  assert.deepEqual(compileSchema(OBSERVATION_JSON_SCHEMA)(base), []);
});
it('refuses every unapproved field, and its report holds neither the name nor the value', () => {
  for (const field of ['body', 'logLine', 'url', 'customerId', 'email', 'stack', 'jane']) {
    const result = admitObservation({ ...base, [field]: 'jane at a customer said hello' });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(`jane|hello|"${field}|/${field}`));
  }
  assert.equal(codeOf({ ...smoke('failed', { start: 0, at: 1 }), stage: 'health', measure: { metric: 'error-rate', value: 1, threshold: 0.1, samples: 3, windowSeconds: 60, note: 'x' } }), 'OBSERVATION_FIELD_REFUSED');
});
it('refuses free text in every string field', () => {
  for (const field of Object.keys(base)) assert.notEqual(codeOf({ ...base, [field]: 'user 42 could not pay' }), 'ok', field);
});
it('refuses a missing field, another version and values that are not JSON', () => {
  const { gap: _gap, ...short } = base;
  for (const value of [short, { ...base, schemaVersion: 'axal.operational-observation/2' }, null, [], 'x', new Map(), { ...base, runId: Number.NaN }, { ...base, runId: 1.5 }]) assert.notEqual(codeOf(value), 'ok');
});
it('refuses values that look like a secret', () => assert.equal(codeOf({ ...base, repository: `example/${['gh', 'p_'].join('')}${'a1B2'.repeat(10)}` }), 'OBSERVATION_SENSITIVE'));
it('refuses contradictory records', () => {
  const bad: [string, object][] = [
    ['a pass over its threshold', { ...live, stage: 'health', measure: { metric: 'error-rate', value: 1, threshold: 0.1, samples: 3, windowSeconds: 60 } }],
    ['a pass from no samples', { ...live, stage: 'health', measure: { metric: 'error-rate', value: 0, threshold: 0.1, samples: 0, windowSeconds: 60 } }],
    ['a missing value that passes', { ...live, stage: 'health', measure: { metric: 'error-rate', value: null, threshold: 0.1, samples: 0, windowSeconds: 60 } }],
    ['a version pass for another commit', { ...version(WWW, R, 1), servedSha: OLD }],
    ['a version failure for this commit', { ...version(WWW, OLD, 1), servedSha: R }],
    ['an unknown without a gap', { ...base, status: 'unknown' }],
    ['a partial read without a gap', { ...base, completeness: 'partial' }],
    ['a run without an attempt', { ...base, attempt: null }],
    ['a job without a run', { ...base, runId: null, attempt: null, jobId: 4 }],
    ['a job that names no work', { ...base, work: null }],
    ['a smoke check that names no work', { ...live, work: null }],
    ['a build that verifies', { ...base, stage: 'build', kind: 'verification' }],
    ['a live check without a host', { ...live, host: null }],
    ['a reason on a pass', { ...live, reason: 'smoke-failure' }],
    ['a rollback that restored the same release', { ...base, stage: 'rollback', kind: 'rollback', status: 'passed', servedSha: R }],
  ];
  for (const [name, value] of bad) assert.equal(codeOf(value), 'OBSERVATION_INCONSISTENT', name);
  assert.equal(codeOf({ ...base, startedAt: '2026-01-06T09:00:00.000Z' }), 'OBSERVATION_TIME_INVALID');
  assert.equal(codeOf({ ...base, observedAt: '2026-02-31T09:00:00.000Z' }), 'OBSERVATION_TIME_INVALID');
});
it('gives one identity to a webhook and a later read of the same finished attempt', () => {
  assert.equal(observationId(base), observationId({ ...base, observedAt: '2026-01-05T09:01:01.000Z', source: 'github-run', reason: 'code-error' }));
  assert.notEqual(observationId(base), observationId({ ...base, attempt: 2 }));
  assert.notEqual(observationId(live), observationId({ ...live, observedAt: '2026-01-05T10:00:00.000Z' }), 'probes outside a run are told apart by time');
});
it('the engine refuses another repository, an unlisted service, an unlisted host and dates in the future', () => {
  const e = engine();
  const report = e.ingest([{ ...base, repository: 'example/other' }, { ...base, service: 'constructor' }, { ...live, host: 'shop.customer.test' }, test('passed', { runId: 1, attempt: 1, start: 0, at: 200_000 })]);
  assert.deepEqual(report.refused.map((entry) => entry.code), ['OBSERVATION_OUT_OF_SCOPE', 'OBSERVATION_OUT_OF_SCOPE', 'OBSERVATION_OUT_OF_SCOPE', 'OBSERVATION_FROM_THE_FUTURE']);
  assert.equal(e.stats().observations, 0);
});

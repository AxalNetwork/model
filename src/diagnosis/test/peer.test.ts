import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { expand } from '../cases.ts';
import { diagnose } from '../index.ts';
type Case = Parameters<typeof expand>[0];
const T = 'worker-1-of-6';
const run = (id: number, conclusion: string, commit = 'head') => ({ id, attempt: 1, workflow: 'CI', event: 'pull_request', commit, branch: 'topic', status: 'completed', conclusion, created: 0, started: 0, updated: 12 });
const job = (id: number, name: string, conclusion: string, extra = {}) => ({ id, run: 1, attempt: 1, commit: 'head', name, status: 'completed', conclusion, created: 0, started: 1, completed: 10, runner: true, labels: ['ubuntu-latest'], steps: [], ...extra });
const ask = (part: object) => diagnose(expand({ id: 'x', title: 'x', subject: 'pull-request', asOf: 15, hasBase: true, runs: [run(1, 'success')], required: [], ...part } as unknown as Case));
const check = (id: number, name: string, status: string, conclusion: string | null) => ({ id, name, app: 1, commit: 'head', status, conclusion, started: 1, completed: conclusion ? 2 : null });
const brief = (d: ReturnType<typeof ask>) => JSON.stringify([d.verdict, d.hypotheses.map((h) => [h.cause, h.confidence]), d.nextStep, d.missingReceipts]);

test('D1a a failed required check is not "nothing-failed"', () => {
  const d = ask({ jobs: [job(1, 'unit', 'success')], checks: [check(1, 'scan', 'completed', 'failure')], required: ['scan'] });
  assert.notEqual(d.verdict, 'nothing-failed', brief(d));
});
test('D1b a check that is still running is not "nothing-failed"', () => {
  const d = ask({ jobs: [job(1, 'unit', 'success')], checks: [check(1, 'scan', 'in_progress', null)], required: ['scan'] });
  assert.notEqual(d.verdict, 'nothing-failed', brief(d));
});
test('D1c a cancelled job in a cancelled run is not "nothing-failed"', () => {
  const d = ask({ runs: [run(1, 'cancelled')], jobs: [job(1, 'unit', 'success'), job(2, 'e2e', 'cancelled')] });
  assert.notEqual(d.verdict, 'nothing-failed', brief(d));
});
test('D1d a failed run whose failed job is absent is not "nothing-failed"', () => {
  const d = ask({ runs: [run(1, 'failure')], jobs: [job(1, 'unit', 'success')] });
  assert.notEqual(d.verdict, 'nothing-failed', brief(d));
});
test('D2 a base that failed once and then passed is not red main', () => {
  const d = ask({ runs: [run(1, 'failure')], jobs: [job(1, T, 'failure')], signatures: [{ job: 1, step: null, code: 'assertion', subject: 'a.test' }],
    baseline: { runs: [run(9, 'success', 'base')], jobs: [job(90, T, 'failure', { run: 9, commit: 'base' }), job(91, T, 'success', { run: 9, commit: 'base', attempt: 2 })], signatures: [{ job: 90, step: null, code: 'assertion', subject: 'a.test' }], gaps: [] } });
  assert.notEqual(d.hypotheses[0]!.cause, 'red-main', brief(d) + JSON.stringify(d.hypotheses[0]));
});
test('D3 a partial read of the base is named and leaves the owner open', () => {
  const d = ask({ runs: [run(1, 'failure')], jobs: [job(1, T, 'failure')], signatures: [{ job: 1, step: null, code: 'assertion', subject: 'a.test' }],
    baseline: { runs: [run(9, 'failure', 'base')], jobs: [job(90, T, 'failure', { run: 9, commit: 'base' })], signatures: [{ job: 90, step: null, code: 'assertion', subject: 'b.test' }], gaps: [{ resource: 'signatures:job:90', code: 'partial-page', detail: 'read 1 of 2' }] } });
  assert.equal(d.verdict, 'inconclusive', brief(d) + d.owner);
});

// --- Less evidence never makes another answer firm ---------------------------

const CASES = ['blind', 'blind-2', 'blind-3'].flatMap((set) => JSON.parse(readFileSync(new URL(`../../../fixtures/diagnosis/${set}/cases.json`, import.meta.url), 'utf8')) as Case[]);
const without: [string, (input: ReturnType<typeof expand>) => Partial<ReturnType<typeof expand>>][] = [
  ['error lines', () => ({ signatures: [] })],
  ['steps', (input) => ({ jobs: input.jobs.map((entry) => ({ ...entry, steps: [] })) })],
  ['error lines and the base commit', () => ({ signatures: [], baseline: null })],
  ['error lines, with a partial log read', (input) => ({ signatures: [], coverage: { complete: false, gaps: [...input.coverage.gaps, { resource: 'logs', code: 'partial-page', detail: 'the log was cut' }] } })],
];
for (const [name, cut] of without) test(`D5 without ${name}, each case keeps its cause or becomes inconclusive`, () => {
  assert.equal(CASES.length, 120);
  for (const entry of CASES) {
    const input = expand(entry);
    const [full, less] = [diagnose(input), diagnose({ ...input, ...cut(input) })];
    if (less.verdict === 'inconclusive') { assert.ok(less.missingReceipts.length, `${entry.id} names what to read`); continue; }
    assert.equal(less.hypotheses[0]?.cause, full.hypotheses[0]?.cause, `${entry.id}: ${brief(less)}`);
  }
});
test('D6 a waiting job does not explain a failed one', () => {
  const d = ask({ runs: [run(1, 'failure')], jobs: [job(1, 'unit', 'failure'), { ...job(2, 'e2e', 'success'), created: 14, status: 'queued', conclusion: null, started: null, completed: null, runner: false }] });
  assert.equal(d.verdict, 'inconclusive', brief(d));
});
test('D7 a failed job whose run was not read gives no firm cause', () => {
  const d = ask({ runs: [], jobs: [job(1, T, 'failure')], signatures: [{ job: 1, step: null, code: 'assertion', subject: 'a.test' }] });
  assert.equal(d.verdict, 'inconclusive', brief(d));
  assert.ok(d.missingReceipts.some((entry) => entry.startsWith('run:1')), brief(d));
});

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

const CASES = ['blind', 'blind-2', 'blind-3', 'blind-4', 'blind-5', 'blind-6'].flatMap((set) => JSON.parse(readFileSync(new URL(`../../../fixtures/diagnosis/${set}/cases.json`, import.meta.url), 'utf8')) as Case[]);
const without: [string, (input: ReturnType<typeof expand>) => Partial<ReturnType<typeof expand>>][] = [
  ['error lines', () => ({ signatures: [] })],
  ['steps', (input) => ({ jobs: input.jobs.map((entry) => ({ ...entry, steps: [] })) })],
  ['error lines and the base commit', () => ({ signatures: [], baseline: null })],
  ['error lines, with a partial log read', (input) => ({ signatures: [], coverage: { complete: false, gaps: [...input.coverage.gaps, { resource: 'logs', code: 'partial-page', detail: 'the log was cut' }] } })],
];
for (const [name, cut] of without) test(`D5 without ${name}, each case keeps its cause or becomes inconclusive`, () => {
  assert.equal(CASES.length, 240);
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

// --- A second reader's findings against rules/6, and the misses of the fourth blind set ---------------

const code = (jobId: number, name: string, subject: string) => ({ job: jobId, step: null, code: name, subject });
const base = (jobs: object[], workflow = 'CI') => ({ hasBase: true, baseline: { runs: [{ ...run(9, 'success', 'base'), workflow }], jobs, signatures: [], gaps: [] } });
const open = (d: ReturnType<typeof diagnose>, need: RegExp): void => { assert.equal(d.verdict, 'inconclusive', brief(d)); assert.ok(d.missingReceipts.some((entry) => need.test(entry)), brief(d)); };
const install = { steps: [{ name: 'npm ci', conclusion: 'failure' }] };

test('D8 an exit code with a step name is still only a name', () => {
  open(ask({ runs: [run(1, 'failure')], jobs: [{ ...job(1, T, 'failure'), ...install }], signatures: [code(1, 'exit-nonzero', 'exit 1')], ...base([job(9, T, 'success', { run: 9, commit: 'base' })]) }), /failure signature/);
  open(ask({ subject: 'release', runs: [run(1, 'failure')], jobs: [{ ...job(1, 'deploy', 'failure'), steps: [{ name: 'Deploy to production', conclusion: 'failure' }] }], signatures: [code(1, 'exit-nonzero', 'exit 1')] }), /failure signature/);
});
test('D9 a compiler error that a second attempt does not show is not a firm cause', () => {
  open(ask({ runs: [run(1, 'failure')], jobs: [job(1, 'typecheck', 'failure'), { ...job(2, 'typecheck', 'success'), attempt: 2 }], signatures: [code(1, 'ts-error', 'TS2345 a.ts')], ...base([job(9, 'typecheck', 'success', { run: 9, commit: 'base' })]) }), /both failed and passed/);
});
test('D10 a failed probe says nothing until the publish step was read', () => {
  open(ask({ subject: 'release', runs: [run(1, 'failure')], jobs: [job(1, 'admission', 'success')], assertions: [{ id: 'p', run: 1, attempt: 1, job: 1, commit: 'head', oracle: 'http-status', outcome: 'fail', subject: 'GET /', expected: '200', actual: '500' }] }), /publish step/);
});
test('D11 a job of the same name in another workflow is not the same job', () => {
  open(ask({ runs: [run(1, 'failure')], jobs: [job(1, T, 'failure')], signatures: [code(1, 'assertion', 'a.test')], ...base([job(9, T, 'success', { run: 9, commit: 'base' })], 'Docs') }), /on the base commit/);
});

// --- The misses of the fifth blind set, as rules on differently shaped cases ---------------

const green = (name: string) => base([job(9, name, 'success', { run: 9, commit: 'base' })]);
const first = (d: ReturnType<typeof diagnose>) => d.hypotheses[0]?.cause;
test('D12 a job and its run or check that disagree prove nothing', () => {
  const broken = { jobs: [job(1, 'frontend (build)', 'failure')], signatures: [code(1, 'bundle-error', 'src/a.tsx')], ...green('frontend (build)') };
  open(ask({ ...broken, runs: [run(1, 'success')] }), /disagree/);
  open(ask({ ...broken, runs: [run(1, 'failure')], checks: [check(1, 'frontend (build)', 'completed', 'success')] }), /disagree/);
  assert.equal(first(ask({ ...broken, runs: [run(1, 'failure')], checks: [check(1, 'frontend (build)', 'completed', 'failure')] })), 'build-failure');
});
test('D13 a job that still waits in a finished run is an old reading', () => {
  const wait = { status: 'queued', started: null, completed: null, runner: false };
  open(ask({ asOf: 300, runs: [run(1, 'success')], jobs: [job(1, 'e2e', null as never, wait)] }), /disagree/);
  assert.equal(first(ask({ asOf: 300, runs: [{ ...run(1, null as never), status: 'in_progress' }], jobs: [job(1, 'e2e', null as never, wait)] })), 'runner-capacity');
});
test('D14 a cancelled or unstarted run does not make a security check missing', () => {
  const required = ['gitleaks'];
  open(ask({ runs: [run(1, 'cancelled')], jobs: [job(1, 'gitleaks', 'cancelled')], required }), /./);
  open(ask({ runs: [run(1, 'startup_failure')], jobs: [], required }), /./);
  assert.equal(first(ask({ runs: [run(1, 'success')], jobs: [job(1, 'gitleaks', 'skipped')], required })), 'security-check-missing');
  assert.equal(first(ask({ runs: [run(1, 'cancelled')], jobs: [job(1, 'gitleaks', 'skipped'), job(2, 'unit', 'cancelled')], required })), 'security-check-missing');
});
test('D15 only a test that runs out of time is a failed test', () => {
  const slow = (name: string) => ask({ runs: [run(1, 'failure')], jobs: [{ ...job(1, 'checks', 'failure'), steps: [{ name, conclusion: 'failure' }] }], signatures: [code(1, 'timeout', 'no answer')], ...green('checks') });
  open(slow('npm ci'), /ran out of time/);
  open(slow('Restore cache'), /ran out of time/);
  assert.equal(first(slow('Run unit tests')), 'code-error');
});
test('D16 an unread failure on the base leaves a new failure open', () => {
  const failure = { runs: [run(1, 'failure')], jobs: [job(1, T, 'failure')], signatures: [code(1, 'timeout', 'a.test')] };
  const twice = [job(8, T, 'failure', { run: 9, commit: 'base' }), job(9, T, 'success', { run: 9, commit: 'base', attempt: 2 })];
  open(ask({ ...failure, ...base(twice) }), /on the base commit/);
  const other = base(twice);
  assert.equal(first(ask({ ...failure, ...other, baseline: { ...other.baseline, signatures: [code(8, 'assertion', 'b.test')] } })), 'code-error');
});

// --- The misses of the sixth blind set, as rules on differently shaped cases ---------------

const step = (name: string, conclusion: string) => ({ name, conclusion });
test('D17 an error of a step that succeeded explains nothing', () => {
  const part = (install: string) => ({ runs: [run(1, 'failure')], jobs: [job(1, 'frontend (build)', 'failure', { steps: [step('npm ci', install), step('vite build', install === 'success' ? 'failure' : 'skipped')] })], signatures: [{ ...code(1, 'install-error', 'left-pad'), step: 'npm ci' }], ...green('frontend (build)') });
  const d = ask(part('success'));
  open(d, /failure signature/);
  assert.ok(d.rejectedEvidence.some((entry) => /its step succeeded/.test(entry.reason)));
  assert.equal(first(ask(part('failure'))), 'dependency-failure');
});
test('D18 an earlier attempt does not explain why the newest one failed', () => {
  const again = (signatures: object[]) => ask({ runs: [run(1, 'failure'), { ...run(1, 'failure'), attempt: 2 }], jobs: [job(1, 'frontend (build)', 'failure'), job(2, 'frontend (build)', 'failure', { attempt: 2 })], signatures: [code(1, 'bundle-error', 'src/a.tsx'), ...signatures], ...green('frontend (build)') });
  open(again([]), /failure signature|newest attempt/);
  assert.equal(first(again([code(2, 'bundle-error', 'src/a.tsx')])), 'build-failure');
});
test('D19 a record dated after the read is not evidence', () => {
  const broken = { runs: [run(1, 'failure')], jobs: [job(1, T, 'failure')], signatures: [code(1, 'assertion', 'a.test')] };
  const d = ask({ ...broken, ...base([job(9, T, 'success', { run: 9, commit: 'base', started: 90, completed: 95 })]) });
  open(d, /on the base commit/);
  assert.ok(d.rejectedEvidence.some((entry) => /after the time of the read/.test(entry.reason)));
});
test('D20 a retry that skipped the failed test is no second result', () => {
  const retry = (outcome: string) => ask({ runs: [run(1, 'failure'), { ...run(1, 'success'), attempt: 2 }], jobs: [job(1, T, 'failure'), job(2, T, 'success', { attempt: 2 })], signatures: [code(1, 'assertion', 'a.test')], assertions: [{ id: 'a', run: 1, attempt: 2, job: 2, commit: 'head', oracle: 'exit-code', outcome, subject: 'a.test', expected: '0', actual: null }] });
  open(retry('skipped'), /second result/);
  assert.equal(first(retry('pass')), 'flaky-test');
});
test('D21 a job that used all its time names no cause', () => {
  const slow = { runs: [run(1, 'failure')], jobs: [job(1, T, 'timed_out')], signatures: [code(1, 'timeout', 'job limit')], ...green(T) };
  open(ask(slow), /reached its limit/);
});
test('D22 an error on the base from a job that succeeded is a contradiction', () => {
  const known = green(T);
  open(ask({ runs: [run(1, 'failure')], jobs: [job(1, T, 'failure')], signatures: [code(1, 'assertion', 'a.test')], ...known, baseline: { ...known.baseline, signatures: [code(9, 'assertion', 'a.test')] } }), /disagree/);
});
test('D23 an open issue with the same error leaves the owner open when the base was not read', () => {
  const issue = (signature: string, state: string) => ask({ runs: [run(1, 'failure')], jobs: [job(1, 'worker (typecheck)', 'failure')], signatures: [code(1, 'ts-error', 'TS2345 a.ts')], issues: [{ number: 5, title: 'x', state, signature }] });
  open(issue('ts-error:TS2345 a.ts', 'open'), /on the base commit/);
  assert.equal(first(issue('ts-error:TS2345 a.ts', 'closed')), 'typecheck-failure');
  assert.equal(first(issue('ts-error:TS2345 b.ts', 'open')), 'typecheck-failure');
});
test('D24 a smoke check counts only when a host served this version', () => {
  const live = (hosts: object[]) => ask({ subject: 'release', hasBase: true, asOf: 40, runs: [run(1, 'failure')], jobs: [job(1, 'release / publish', 'success'), job(2, 'release / smoke', 'failure', { started: 12, completed: 14 })], signatures: [code(2, 'http-mismatch', 'GET /')], hosts });
  open(live([{ host: 'a', commit: 'other', at: 11 }, { host: 'a', commit: 'other', at: 15 }]), /every host reports another one/);
  assert.equal(first(live([{ host: 'a', commit: 'head', at: 11 }])), 'smoke-failure');
});

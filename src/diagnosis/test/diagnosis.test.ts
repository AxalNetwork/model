import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize } from '#shared';
import { COMMITS, expand, type CompactCase } from '../cases.ts';
import { diagnose } from '../index.ts';
import type { Cause, Diagnosis, DiagnosisInput } from '../contract.ts';

type Job = CompactCase['jobs'][number];
const job = (id: number, name: string, conclusion: string | null, extra: Partial<Job> & { step?: string } = {}): Job => {
  const { step, ...rest } = extra;
  return { id, run: 1, attempt: 1, commit: 'head', name, status: conclusion === null ? 'in_progress' : 'completed', conclusion, created: 0, started: 1, completed: conclusion === null ? null : 10, runner: true, labels: ['ubuntu-latest'], steps: step ? [{ name: 'Checkout', conclusion: 'success' }, { name: step, conclusion: 'failure' }] : [], ...rest };
};
const queued = (id: number, name: string, extra: Partial<Job> = {}): Job => job(id, name, null, { status: 'queued', started: null, runner: false, ...extra });
const run = (id: number, conclusion: string | null, extra: Partial<CompactCase['runs'][number]> = {}): CompactCase['runs'][number] => ({ id, attempt: 1, workflow: 'CI', event: 'pull_request', commit: 'head', branch: 'topic', status: conclusion === null ? 'in_progress' : 'completed', conclusion, created: 0, started: 0, updated: 12, ...extra });
const sig = (id: number, code: string, subject: string): CompactCase['signatures'][number] => ({ job: id, step: null, code, subject });
const check = (id: number, name: string, conclusion: string | null, commit: 'head' | 'other' = 'head'): CompactCase['checks'][number] => ({ id, name, app: 1, commit, status: conclusion === null ? 'queued' : 'completed', conclusion, started: 1, completed: 2 });
const base = (jobs: Job[], signatures: CompactCase['signatures'] = []): CompactCase['baseline'] => ({ runs: [run(9, 'success', { commit: 'base' })], jobs: jobs.map((item) => ({ ...item, run: 9, commit: 'base' })), signatures, gaps: [] });
const make = (part: Partial<CompactCase>): CompactCase => ({ id: 'x', title: 'x', subject: 'pull-request', asOf: 15, hasBase: true, runs: [run(1, 'failure')], jobs: [], checks: [], signatures: [], assertions: [], required: [], baseline: null, migration: null, hosts: [], issues: [], gaps: [], ...part });
const ask = (part: Partial<CompactCase>): Diagnosis => diagnose(expand(make(part)));
const TESTS = 'worker-1-of-6';
const greenBase = base([job(90, TESTS, 'success'), job(91, 'worker (typecheck)', 'success'), job(92, 'frontend (build)', 'success')]);
const migration = (candidate: string | null, ledger: string | null, outcome: NonNullable<CompactCase['migration']>['outcome']): CompactCase['migration'] => ({ plan: ['1_a.sql'], candidate, ledger, oldReader: 'yes', outcome });
const release = (part: Partial<CompactCase>): Partial<CompactCase> => ({ subject: 'release', hasBase: false, ...part });
const DEPLOYED = [job(1, 'admission', 'success'), job(2, 'deploy', 'success', { steps: [{ name: 'Apply pending D1 migrations', conclusion: 'success' }, { name: 'Deploy to Cloudflare Worker', conclusion: 'success' }] })];
const WAIT = [run(1, null, { status: 'queued' })];

/** Synthetic development cases. The rules were debugged on these, so they are regression tests, not a measurement. */
const CASES: [string, Cause | 'nothing-failed', Partial<CompactCase>][] = [
  ['the base fails the same way', 'red-main', { jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')], baseline: base([job(90, TESTS, 'failure')], [sig(90, 'assertion', 'a.test')]) }],
  ['a compiler error that the base has too', 'red-main', { subject: 'merge-queue', jobs: [job(1, 'worker (typecheck)', 'failure')], signatures: [sig(1, 'ts-error', 'TS2345 a.ts')], baseline: base([job(90, 'worker (typecheck)', 'failure')], [sig(90, 'ts-error', 'TS2345 a.ts')]) }],
  ['the base fails, but differently', 'code-error', { jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')], baseline: base([job(90, TESTS, 'failure')], [sig(90, 'assertion', 'b.test')]) }],
  ['a test fails that passes on the base', 'code-error', { jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')], baseline: greenBase }],
  ['a test fails twice; base unread', 'code-error', { jobs: [job(1, TESTS, 'failure'), job(2, TESTS, 'failure', { attempt: 2 })], signatures: [sig(1, 'assertion', 'a.test'), sig(2, 'assertion', 'a.test')] }],
  ['the summary job repeats the shard', 'code-error', { jobs: [job(1, TESTS, 'failure'), job(2, 'test:drift (full suite)', 'failure', { created: 10, started: 11, completed: 12, step: 'Require every shard' })], signatures: [sig(1, 'assertion', 'a.test'), sig(2, 'exit-nonzero', 'summary')], baseline: greenBase }],
  ['main itself fails', 'code-error', { subject: 'main', hasBase: false, jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')] }],
  ['a compiler error', 'typecheck-failure', { jobs: [job(1, 'worker (typecheck)', 'failure')], signatures: [sig(1, 'ts-error', 'TS1 a.ts')], baseline: greenBase }],
  ['a typecheck step without a signature', 'typecheck-failure', { jobs: [job(1, 'worker (typecheck)', 'failure', { step: 'Typecheck' })], baseline: greenBase }],
  ['a bundler error', 'build-failure', { jobs: [job(1, 'frontend (build)', 'failure')], signatures: [sig(1, 'bundle-error', 'src/a.jsx')], baseline: greenBase }],
  ['a missing module in the build', 'build-failure', { jobs: [job(1, 'frontend (build)', 'failure', { step: 'Build' })], signatures: [sig(1, 'module-not-found', './b.js')], baseline: greenBase }],
  ['npm cannot install', 'dependency-failure', { jobs: [job(1, TESTS, 'failure', { step: 'npm ci' })], signatures: [sig(1, 'install-error', 'ERESOLVE')], baseline: greenBase }],
  ['the registry is down, then a retry passes', 'dependency-failure', { jobs: [job(1, TESTS, 'failure', { step: 'npm ci' }), job(2, TESTS, 'success', { attempt: 2 })], signatures: [sig(1, 'registry-unreachable', 'registry.npmjs.org')] }],
  ['two migrations share a number', 'migration-conflict', { jobs: [job(1, 'applied migrations unchanged', 'failure')], signatures: [sig(1, 'migration-identity', '20_a.sql')] }],
  ['an applied migration was edited', 'migration-conflict', { jobs: [job(1, 'applied migrations unchanged', 'failure')], signatures: [sig(1, 'migration-edited', '10_a.sql')], baseline: greenBase }],
  ['the ledger does not match', 'migration-conflict', release({ jobs: [job(1, 'deploy', 'failure', { step: 'Apply pending D1 migrations' })], signatures: [sig(1, 'migration-apply', '1_a.sql')], migration: migration('A', 'B', 'failed') })],
  ['skipped scan', 'security-check-missing', { runs: [run(1, 'success')], jobs: [job(1, TESTS, 'success')], checks: [check(1, 'scan', 'skipped')], required: ['scan'] }],
  ['the scan passed on another commit only', 'security-check-missing', { runs: [run(1, 'success')], jobs: [job(1, TESTS, 'success')], checks: [check(1, 'scan', 'success', 'other')], required: ['scan'] }],
  ['queue backlog past the hosted limit', 'runner-capacity', { runs: WAIT, jobs: [queued(1, TESTS)] }],
  ['the runner was lost, then a retry passes', 'runner-capacity', { jobs: [job(1, TESTS, 'failure'), job(2, TESTS, 'success', { attempt: 2 })], signatures: [sig(1, 'runner-lost', 'runner')] }],
  ['waiting eight minutes', 'queue-delay', { asOf: 8, runs: WAIT, jobs: [queued(1, TESTS)] }],
  ['a self-hosted job waiting an hour', 'queue-delay', { asOf: 60, runs: WAIT, jobs: [queued(1, TESTS, { labels: ['self-hosted', 'linux'] })] }],
  ['fails and passes on one commit', 'flaky-test', { jobs: [job(1, TESTS, 'failure'), job(2, TESTS, 'success', { attempt: 2 })], signatures: [sig(1, 'assertion', 'a.test')], baseline: greenBase }],
  ['admission refuses the release', 'admission-failure', release({ jobs: [job(1, 'admission', 'failure', { step: 'Admit release' }), job(2, 'deploy', 'skipped')], signatures: [sig(1, 'admission-refused', 'stale base')] })],
  ['the publish step fails', 'deployment-failure', release({ jobs: [DEPLOYED[0]!, job(2, 'deploy', 'failure', { step: 'Deploy to Cloudflare Worker' })], signatures: [sig(2, 'publish-refused', '10021')] })],
  ['a migration statement fails on a matching ledger', 'deployment-failure', release({ jobs: [job(1, 'deploy', 'failure', { step: 'Apply pending D1 migrations' })], signatures: [sig(1, 'migration-apply', '1_a.sql')], migration: migration('A', 'A', 'failed') })],
  ['publish fails and smoke fails after it', 'deployment-failure', release({ jobs: [DEPLOYED[0]!, job(2, 'deploy', 'failure', { step: 'Deploy to Cloudflare Worker' }), job(3, 'spa-smoke', 'failure', { completed: 20 })], signatures: [sig(2, 'publish-refused', '10021'), sig(3, 'http-mismatch', 'GET /')] })],
  ['published, but the service answers 500', 'smoke-failure', release({ jobs: [...DEPLOYED, job(3, 'spa-smoke', 'failure', { created: 11, started: 11, completed: 12 })], signatures: [sig(3, 'http-mismatch', 'GET /')], hosts: [{ host: 'a', commit: 'head', at: 12 }] })],
  ['everything passed', 'nothing-failed', { runs: [run(1, 'success')], jobs: [job(1, TESTS, 'success')], checks: [check(1, 'scan', 'success')], required: ['scan', TESTS] }],
  ['stale success: only another commit passed', 'insufficient-evidence', { runs: [run(1, 'success', { commit: 'other' })], jobs: [job(1, TESTS, 'success', { commit: 'other' })], required: [TESTS] }],
  ['wrong head: the failure is on another commit', 'insufficient-evidence', { runs: [run(1, 'failure', { commit: 'other' })], jobs: [job(1, TESTS, 'failure', { commit: 'other' })], signatures: [sig(1, 'assertion', 'a.test')], baseline: greenBase }],
  ['one failed test and no reading of the base', 'insufficient-evidence', { jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')] }],
  ['a failed job without steps or signature', 'insufficient-evidence', { jobs: [job(1, TESTS, 'failure')], baseline: greenBase }],
  ['the job list was refused', 'insufficient-evidence', { gaps: [{ resource: 'jobs', code: 'access-lost', detail: '403' }] }],
  ['incomplete smoke', 'insufficient-evidence', release({ runs: [run(1, 'cancelled')], jobs: [...DEPLOYED, job(3, 'spa-smoke', 'cancelled')], hosts: [{ host: 'a', commit: 'head', at: 12 }] })],
  ['contradictory host versions', 'insufficient-evidence', release({ runs: [run(1, 'success')], jobs: DEPLOYED, hosts: [{ host: 'a', commit: 'head', at: 12 }, { host: 'b', commit: 'other', at: 12 }] })],
  ['delayed migration with digests not captured', 'insufficient-evidence', release({ jobs: [job(1, 'deploy', 'failure', { step: 'Apply pending D1 migrations' })], signatures: [sig(1, 'migration-apply', '1_a.sql')], migration: migration('A', null, 'unknown') })],
  ['one shard has no record and only the summary is red', 'insufficient-evidence', { jobs: [job(1, 'worker-1-of-3', 'success'), job(2, 'worker-2-of-3', 'success'), job(3, 'test:drift (full suite)', 'failure', { step: 'Require every shard' })], signatures: [sig(3, 'exit-nonzero', 'summary')], baseline: base([job(90, 'test:drift (full suite)', 'success')]) }],
  ['the base is red in the same job for an unread reason', 'insufficient-evidence', { jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')], baseline: base([job(90, TESTS, 'failure'), job(91, 'frontend (build)', 'failure')], [sig(91, 'bundle-error', 'x')]) }],
  ['smoke fails and nothing shows a publish', 'insufficient-evidence', release({ jobs: [job(3, 'spa-smoke', 'failure')], signatures: [sig(3, 'version-mismatch', '/version')] })],
  ['publish fails, succeeds on retry, then smoke fails', 'smoke-failure', release({ asOf: 45, jobs: [job(1, 'deploy', 'failure', { step: 'Deploy to Cloudflare Worker' }), { ...DEPLOYED[1]!, id: 4, attempt: 2 }, job(3, 'spa-smoke', 'failure', { attempt: 2, started: 11, completed: 40 })], signatures: [sig(1, 'publish-refused', '10021'), sig(3, 'http-mismatch', 'GET /')] })],
  ['out of memory once', 'insufficient-evidence', { jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'out-of-memory', 'heap')], baseline: greenBase }],
  ['out of memory, then a retry passes', 'runner-capacity', { jobs: [job(1, TESTS, 'failure'), job(2, TESTS, 'success', { attempt: 2 })], signatures: [sig(1, 'out-of-memory', 'heap')], baseline: greenBase }],
  ['one step that builds and tests', 'insufficient-evidence', { jobs: [job(1, 'verify', 'failure', { step: 'Typecheck, build and test' })], signatures: [sig(1, 'exit-nonzero', 'verify')], baseline: base([job(90, 'verify', 'success')]) }],
  ['only a summary job was read', 'insufficient-evidence', { jobs: [job(1, 'test:drift (full suite)', 'failure', { step: 'Require every shard' })], signatures: [sig(1, 'exit-nonzero', 'summary')], baseline: base([job(90, 'test:drift (full suite)', 'success')]), gaps: [{ resource: 'jobs', code: 'partial-page', detail: '' }] }],
  ['the migration plan step exits without digests', 'insufficient-evidence', release({ jobs: [job(1, 'deploy', 'failure', { step: 'Plan D1 migrations' })], signatures: [sig(1, 'exit-nonzero', 'plan')], migration: migration(null, null, 'unknown') })],
  ['a skipped scan while the rules were not read', 'insufficient-evidence', { runs: [run(1, 'success')], jobs: [job(1, TESTS, 'success')], checks: [check(1, 'scan', 'skipped')], required: null }],
  ['a missing scan while the check list is partial', 'insufficient-evidence', { runs: [run(1, 'success')], jobs: [job(1, TESTS, 'success')], required: ['scan'], gaps: [{ resource: 'checks', code: 'partial-page', detail: '' }] }],
];

for (const [title, expected, part] of CASES) test(`case: ${title}`, () => {
  const result = ask(part);
  assert.equal(result.verdict === 'nothing-failed' ? result.verdict : result.hypotheses[0]!.cause, expected, JSON.stringify(result.hypotheses.map((item) => [item.cause, item.confidence])));
  if (expected === 'insufficient-evidence') { assert.equal(result.verdict, 'inconclusive'); assert.ok(result.missingReceipts.length > 0); }
});

test('every next step is a read', () => {
  for (const [title, , part] of CASES) assert.doesNotMatch(ask(part).nextStep, /^(?!No further|Read|Compare)/, title);
});

test('a stale success is listed as rejected and never raises confidence', () => {
  const result = ask({ runs: [run(1, 'success', { commit: 'other' })], jobs: [job(1, TESTS, 'success', { commit: 'other' })], checks: [check(1, 'scan', 'success', 'other')], required: ['scan'] });
  assert.deepEqual(result.rejectedEvidence.map((item) => item.ref), ['run:1/1', 'job:1', 'check:1']);
  assert.notEqual(result.verdict, 'nothing-failed');
});

test('evidence of another repository is rejected', () => {
  const input = expand(make({ jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'runner-lost', 'x')] }));
  const foreign: DiagnosisInput = { ...input, jobs: input.jobs.map((item) => ({ ...item, repository: 'other/repo' })) };
  assert.equal(diagnose(foreign).verdict, 'inconclusive');
});

test('a baseline of another commit does not count', () => {
  const input = expand(make({ jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a')], baseline: greenBase }));
  assert.equal(diagnose({ ...input, baseSha: COMMITS.other }).verdict, 'inconclusive');
});

test('a new failure beside a red base is reported, not hidden', () => {
  const result = ask({ jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a'), sig(1, 'assertion', 'mine')], baseline: base([job(90, TESTS, 'failure')], [sig(90, 'assertion', 'a')]) });
  assert.deepEqual(result.hypotheses.slice(0, 2).map((item) => item.cause), ['code-error', 'red-main']);
});

test('only an equal signature links an issue', () => {
  const result = ask({ jobs: [job(1, TESTS, 'failure')], signatures: [sig(1, 'assertion', 'a.test')], baseline: greenBase, issues: [{ number: 1, title: 'a.test fails', state: 'open', signature: null }, { number: 2, title: 'Other words', state: 'closed', signature: 'assertion:a.test' }] });
  assert.deepEqual(result.relatedIssues.map((item) => item.number), [2]);
});

test('original failure, later attempts and timing stay apart', () => {
  const result = ask({ asOf: 35, jobs: [job(1, TESTS, 'failure', { created: 0, started: 4, completed: 9 }), job(2, TESTS, 'success', { attempt: 2, created: 20, started: 21, completed: 30 })], signatures: [sig(1, 'assertion', 'a')] });
  assert.match(result.attempts.original!, /run:1\/1 .*failure/);
  assert.deepEqual(result.attempts.later.length, 1);
  assert.deepEqual(result.timing.map((item) => [item.queueMs, item.runMs]), [[240_000, 300_000], [60_000, 540_000]]);
});

test('release stages separate a matching version from health', () => {
  const ok = ask(release({ runs: [run(1, 'success')], jobs: DEPLOYED, hosts: [{ host: 'a', commit: 'head', at: 12 }], migration: migration('A', 'A', 'applied') }));
  assert.deepEqual(ok.release, { admitted: 'yes', migrated: 'yes', published: 'yes', versionMatches: 'yes', healthy: 'unknown' });
  assert.ok(ok.missingReceipts.some((item) => item.includes('smoke')));
  const mixed = ask(release({ runs: [run(1, 'success')], jobs: DEPLOYED, hosts: [{ host: 'a', commit: 'head', at: 12 }, { host: 'b', commit: 'other', at: 12 }] }));
  assert.equal(mixed.release!.versionMatches, 'unknown');
});

test('the same failure on two commits has one key, and the answer does not depend on input order', () => {
  const part: Partial<CompactCase> = { jobs: [job(1, TESTS, 'failure'), job(2, 'worker (typecheck)', 'failure')], signatures: [sig(1, 'assertion', 'a'), sig(2, 'ts-error', 'TS1 a.ts')], baseline: greenBase };
  const input = expand(make(part));
  const move = <T extends { headSha: string }>(items: T[]): T[] => items.map((item) => ({ ...item, headSha: COMMITS.other }));
  assert.equal(diagnose(input).dedupeKey, diagnose({ ...input, headSha: COMMITS.other, runs: move(input.runs), jobs: move(input.jobs) }).dedupeKey);
  const reversed = diagnose({ ...input, jobs: [...input.jobs].reverse(), signatures: [...input.signatures].reverse() });
  assert.deepEqual(reversed.hypotheses, diagnose(input).hypotheses);
  assert.equal(canonicalize(diagnose(input)), canonicalize(diagnose(input)));
});

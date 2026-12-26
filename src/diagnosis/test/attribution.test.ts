import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COMMITS, expand, type CompactCase } from '../cases.ts';
import { diagnose, type Diagnosis, type DiagnosisInput } from '../index.ts';

type Stored = Parameters<typeof expand>[0];
const run = (id: number, conclusion: string | null, extra = {}) => ({ id, attempt: 1, workflow: 'CI', event: 'pull_request', commit: 'head', branch: 'topic', status: conclusion ? 'completed' : 'in_progress', conclusion, created: 0, started: 0, updated: 12, ...extra });
const job = (id: number, name: string, conclusion: string | null, extra = {}) => ({ id, run: 1, attempt: 1, commit: 'head', name, status: conclusion ? 'completed' : 'in_progress', conclusion, created: 0, started: 1, completed: conclusion ? 10 : null, runner: true, labels: ['ubuntu-latest'], steps: [], ...extra });
const check = (id: number, name: string, conclusion: string | null, extra = {}) => ({ id, name, app: 1, commit: 'head', status: conclusion ? 'completed' : 'queued', conclusion, started: 1, completed: conclusion ? 2 : null, ...extra });
const input = (part: object): DiagnosisInput => expand({ id: 'x', title: 'x', subject: 'pull-request', asOf: 15, hasBase: true, runs: [run(1, 'success')], jobs: [job(1, 'test', 'success')], checks: [check(1, 'test', 'success')], required: ['test'], ...part } as unknown as Stored);
const fromApp = (value: DiagnosisInput, appId: number): DiagnosisInput => ({ ...value, rules: { ...value.rules!, requiredChecks: value.rules!.requiredChecks.map((rule) => ({ ...rule, appId })) } });
const states = (result: Diagnosis): string[] => result.required.map((item) => item.state);

test('a commit is clean only when each required check succeeded on it', () => {
  const clean = diagnose(input({}));
  assert.deepEqual([clean.verdict, clean.required], ['nothing-failed', [{ context: 'test', appId: null, state: 'satisfied', ref: 'check:1' }]]);
  for (const [found, want] of [[[check(1, 'test', 'cancelled')], 'cancelled'], [[check(1, 'test', null)], 'queued'], [[check(1, 'test', null, { status: 'in_progress' })], 'running'], [[check(1, 'test', 'failure')], 'failed'], [[check(1, 'test', 'skipped')], 'skipped'], [[check(1, 'test', 'action_required')], 'failed'], [[check(1, 'test', 'success', { commit: 'other' })], 'missing'], [[], 'missing']] as const) {
    const result = diagnose(input({ checks: found, jobs: [job(1, 'other', 'success')] }));
    assert.deepEqual(states(result), [want]);
    assert.notEqual(result.verdict, 'nothing-failed', want);
    assert.ok(result.missingReceipts.length > 0, want);
  }
  const later = diagnose(input({ checks: [check(1, 'test', 'success'), check(2, 'test', null, { started: 9 })], jobs: [job(1, 'other', 'success')] }));
  assert.deepEqual([states(later), later.verdict], [['queued'], 'inconclusive']);
});
test('a check of the right name from another app is not the required one', () => {
  const other = diagnose(fromApp(input({}), 7));
  assert.deepEqual([states(other), other.verdict], [['wrong-app'], 'inconclusive']);
  assert.equal(diagnose(fromApp(input({}), 1)).verdict, 'nothing-failed');
  const scan = diagnose(fromApp(input({ required: ['gitleaks scan'], checks: [check(1, 'gitleaks scan', 'success')], jobs: [job(1, 'test', 'success')] }), 7));
  assert.equal(scan.hypotheses[0]?.cause, 'security-check-missing');
});
test('a rule nobody evaluated and a list that was cut leave the answer open', () => {
  const value = input({});
  const rule = diagnose({ ...value, rules: { ...value.rules!, unevaluated: ['required_deployments'] } });
  assert.deepEqual([rule.verdict, rule.missingReceipts], ['inconclusive', ['whether the rules required_deployments are met; they were not evaluated']]);
  const cut = diagnose(input({ gaps: [{ resource: 'checks', code: 'page-limit', detail: '' }] }));
  assert.deepEqual([states(cut), cut.verdict], [['unavailable'], 'inconclusive']);
});
test('of two readings the newer one counts, and two that disagree at one time prove nothing', () => {
  const value = input({});
  const early = '2026-01-05T09:00:00.000Z';
  const failed = { ...value.jobs[0]!, conclusion: 'failure' as const };
  assert.equal(diagnose({ ...value, jobs: [{ ...failed, status: 'in_progress', conclusion: null, observedAt: early }, ...value.jobs] }).verdict, 'nothing-failed');
  const conflict = diagnose({ ...value, jobs: [failed, ...value.jobs] });
  assert.equal(conflict.verdict, 'inconclusive');
  assert.deepEqual(conflict.rejectedEvidence.map((item) => item.reason), ['two readings of one time disagree', 'two readings of one time disagree']);
  assert.equal(diagnose({ ...value, jobs: [...value.jobs, ...value.jobs] }).timing.length, 1);
});
test('a job counts for the commit of its run, not only for its own label', () => {
  const result = diagnose(input({ runs: [run(1, 'success', { commit: 'other' })] }));
  assert.equal(result.verdict, 'inconclusive');
  assert.ok(result.rejectedEvidence.some((item) => item.ref === 'job:1' && /its run/.test(item.reason)));
});
test('a commit on which everything was skipped was not tested', () => {
  assert.equal(diagnose(input({ jobs: [job(1, 'test', 'skipped')], checks: [check(1, 'test', 'skipped')], required: [], runs: [run(1, 'skipped')] })).verdict, 'inconclusive');
});

/** Every stored case, whatever its label: these properties need no label, so tuning cannot flatter them. */
const ROOT = new URL('../../../fixtures/diagnosis/', import.meta.url);
const ALL = readdirSync(ROOT).flatMap((set) => (JSON.parse(readFileSync(new URL(`${set}/cases.json`, ROOT), 'utf8')) as CompactCase[]).map((item) => ({ name: `${set}/${item.id}`, value: expand(item) })));
test('all stored cases: evidence of another commit never gives a cause or a clean commit', () => {
  assert.ok(ALL.length >= 240);
  const other = COMMITS.other;
  for (const { name, value } of ALL) {
    const moved = diagnose({ ...value, headSha: 'd'.repeat(40), rules: null, migration: null, hosts: [] });
    assert.equal(moved.verdict, 'inconclusive', name);
    const extra = { ...value, runs: [...value.runs, ...value.runs.map((item) => ({ ...item, runId: item.runId + 900_000, headSha: other, conclusion: 'success' as const }))], checks: [...value.checks, ...value.checks.map((item) => ({ ...item, checkId: item.checkId + 900_000, headSha: other, conclusion: 'success' as const }))] };
    const [before, after] = [diagnose(value), diagnose(extra)];
    assert.deepEqual([after.verdict, after.hypotheses.map((item) => [item.cause, item.confidence]), after.required], [before.verdict, before.hypotheses.map((item) => [item.cause, item.confidence]), before.required], name);
  }
});
test('all stored cases: one required check that is not there, cancelled or unfinished rules out a clean commit', () => {
  for (const { name, value } of ALL) {
    const rules = value.rules ?? input({}).rules!;
    const withRule = { ...value, rules: { ...rules, requiredChecks: [...rules.requiredChecks, { context: 'one more', appId: null }] } };
    const as = (conclusion: 'cancelled' | null): DiagnosisInput => ({ ...withRule, checks: [...value.checks, { ...input({}).checks[0]!, checkId: 77_777, name: 'one more', headSha: value.headSha, repository: value.repository, status: conclusion ? 'completed' as const : 'queued' as const, conclusion }] });
    for (const [state, changed] of [['cancelled', as('cancelled')], ['queued', as(null)], [null, withRule]] as const) {
      const result = diagnose(changed);
      assert.notEqual(result.verdict, 'nothing-failed', `${name} ${state}`);
      const got = result.required.find((item) => item.context === 'one more')!.state;
      if (state) assert.equal(got, state, name); else assert.ok(got === 'missing' || got === 'unavailable', name);
    }
  }
});

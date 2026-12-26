import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStatus } from '../query.ts';
import { syncChecks, syncRules } from '../sync.ts';
import type { CheckStatusReport } from '../contract.ts';
import { at, FakeGitHub, rawCheck, reply, rule, sha } from './fake.ts';

const HEAD = sha(5);
type Json = Record<string, unknown>;
const status = (id: number, context: string, state: string, minute: number): Json => ({ id, context, state, created_at: at(minute) });
async function verdict(rules: Json[], checks: Json[], statuses: Json[] = [], change: (fake: FakeGitHub) => void = () => undefined): Promise<CheckStatusReport> {
  const fake = new FakeGitHub();
  fake.rules.set('main', rules); fake.checks.set(HEAD, checks); fake.statuses.set(HEAD, statuses);
  change(fake);
  const ctx = fake.setup();
  await syncRules(ctx, 'main');
  await syncChecks(ctx, HEAD);
  return checkStatus(ctx.store, { headSha: HEAD, branch: 'main', clock: fake.clock });
}
const good = rawCheck(1, 'ci', HEAD, 'success');

test('a rule this reader cannot evaluate keeps the verdict open and is named', async () => {
  for (const type of ['workflows', 'code_scanning', 'required_deployments', 'code_quality', 'a_rule_from_the_future']) {
    const report = await verdict([rule('ci'), { type, parameters: {} }], [good]);
    assert.equal(report.verdict, 'inconclusive', type);
    assert.ok(report.coverage.gaps.some((gap) => gap.code === 'unsupported-rule' && gap.detail.includes(type)), `${type}: ${JSON.stringify(report.coverage.gaps)}`);
  }
});

test('rules that ask for no result do not hold the verdict back', async () => {
  for (const type of ['deletion', 'non_fast_forward', 'required_linear_history', 'required_signatures', 'creation', 'update']) assert.equal((await verdict([rule('ci'), { type }], [good])).verdict, 'all-satisfied', type);
});

test('two apps that disagree under one name do not make a success', async () => {
  const two = [rawCheck(1, 'ci', HEAD, 'success', { app: { id: 10 } }), rawCheck(2, 'ci', HEAD, 'failure', { app: { id: 20 } })];
  assert.notEqual((await verdict([rule('ci')], two)).verdict, 'all-satisfied');
  assert.notEqual((await verdict([rule('ci')], [...two].reverse())).verdict, 'all-satisfied');
  assert.equal((await verdict([rule(['ci', 10])], two)).verdict, 'all-satisfied');
  assert.equal((await verdict([rule(['ci', 20])], two)).verdict, 'not-satisfied');
});

test('of two commit statuses the later one counts, and a check run that disagrees is not hidden', async () => {
  assert.equal((await verdict([rule('ci')], [], [status(1, 'ci', 'success', 1), status(2, 'ci', 'failure', 9)])).verdict, 'not-satisfied');
  assert.equal((await verdict([rule('ci')], [], [status(1, 'ci', 'failure', 1), status(2, 'ci', 'success', 9)])).verdict, 'all-satisfied');
  assert.equal((await verdict([rule('ci')], [good], [status(2, 'ci', 'failure', 9)])).verdict, 'not-satisfied');
});

test('a failure beyond the first page counts, and an unread page leaves the verdict open', async () => {
  const many = [...Array.from({ length: 140 }, (_, i) => rawCheck(i + 1, `job ${i}`, HEAD, 'success')), rawCheck(500, 'ci', HEAD, 'failure')];
  assert.equal((await verdict([rule('ci')], many)).verdict, 'not-satisfied');
  const cut = await verdict([rule('ci')], many, [], (fake) => { fake.before = (url) => (url.pathname.endsWith('/check-runs') && Number(url.searchParams.get('page') ?? 1) > 1 ? reply({}, 502) : null); });
  assert.equal(cut.verdict, 'inconclusive');
  assert.equal(cut.required[0]!.state, 'unavailable');
});

test('a required check that never reported is missing after a full read, and unknown after a partial one', async () => {
  const full = await verdict([rule('ci', 'security')], [good]);
  assert.deepEqual([full.verdict, full.required.map((item) => item.state)], ['not-satisfied', ['satisfied', 'missing']]);
  const partial = await verdict([rule('ci', 'security')], [good], [], (fake) => { fake.before = (url) => (url.pathname.endsWith('/status') ? reply({}, 500) : null); });
  assert.deepEqual([partial.verdict, partial.required.map((item) => item.state)], ['inconclusive', ['unavailable', 'unavailable']], 'an unread status could contradict the green check, so neither counts');
});

test('without readable rules there is no verdict, even when every check passed', async () => {
  assert.equal((await verdict([], [good], [], (fake) => { fake.rules.clear(); })).verdict, 'inconclusive');
});

test('a success of the parent commit is listed and does not count', async () => {
  const report = await verdict([rule('ci')], [rawCheck(1, 'ci', sha(4), 'success')]);
  assert.notEqual(report.verdict, 'all-satisfied');
});

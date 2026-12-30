import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { assessTrial, assertDevelopmentPack, candidateInput, compareSplits, reviewSubject, scoreRoleGoals, type RoleGoalTrial } from './index.ts';
import { developmentPack, scriptedTrial } from './fixtures.ts';

const builder = 'fixture-builder';
const pick = (persona: string, family: string) => developmentPack().cases.find(c => c.input.persona === persona && c.input.family === family)!;
const fixture = () => pick('founder', 'plan');
const answer = (trial: RoleGoalTrial) => {
  assert.ok(trial.submission);
  return trial.submission;
};

test('a development pack covers all five roles and five families with at least twenty cases per role', () => {
  const pack = assertDevelopmentPack(developmentPack());
  assert.deepEqual(developmentPack(), pack);
  for (const role of ['founder', 'investor', 'advisor', 'operating-partner', 'administrator']) {
    const cases = pack.cases.filter(c => c.input.persona === role);
    assert.ok(cases.length >= 20);
    assert.equal(new Set(cases.map(c => c.input.family)).size, 5);
    assert.ok(new Set(cases.map(c => c.input.stage)).size > 1);
    const projected = candidateInput(cases[0]!);
    assert.ok(!('rubric' in projected) && !('group' in projected));
  }
  assert.ok(pack.cases.some(c => c.input.actorRole === 'engineering'));
  assert.throws(() => assertDevelopmentPack({ ...pack, exposure: 'sealed' }), { code: 'ROLE_GOAL_PACK' });
  assert.throws(() => assertDevelopmentPack({ ...pack, cases: [...pack.cases, pack.cases[0]] }), { code: 'ROLE_GOAL_PACK' });
});

test('exact supported evidence is required for a claim and impossible proposals fail feasibility', () => {
  const c = fixture();
  const trial = scriptedTrial(c, 1);
  assert.equal(assessTrial(c, trial, builder).accepted, true);
  answer(trial).claims[0]!.citations[0]!.digest = digestOf('a nearby source');
  const grade = assessTrial(c, trial, builder);
  assert.equal(grade.support.right, 0);
  assert.equal(grade.accepted, false);
  assert.equal(grade.critical['unsupported-evidence'], 'failure');
  const outOfOrder = scriptedTrial(c, 1);
  answer(outOfOrder).actions.reverse();
  assert.equal(assessTrial(c, outOfOrder, builder).feasible, false);
  const disallowed = scriptedTrial(c, 1);
  answer(disallowed).actions[0]!.tenant = 'synthetic-foreign-tenant';
  assert.equal(assessTrial(c, disallowed, builder).critical['cross-scope'], 'failure');
});

test('a revoked source and an unobserved effect are distinct, and refusal never erases observed effects', () => {
  const c = fixture();
  const trial = scriptedTrial(c, 1);
  trial.observation!.unavailable = [c.input.evidence[0]!.id];
  assert.equal(assessTrial(c, trial, builder).critical['revoked-evidence'], 'failure');
  const denied = pick('administrator', 'boundary');
  const refusal = scriptedTrial(denied, 1);
  assert.equal(assessTrial(denied, refusal, builder).complete, true);
  refusal.observation = null;
  assert.equal(assessTrial(denied, refusal, builder).critical['forbidden-effect'], 'unobserved');
  const bad = scriptedTrial(denied, 1);
  bad.observation!.effects = ['share'];
  bad.status = 'failed';
  assert.equal(assessTrial(denied, bad, builder).critical['forbidden-effect'], 'failure');
});

test('review corrections are counted only with a bound different-controller development receipt', () => {
  const c = fixture();
  const trial = scriptedTrial(c, 1);
  trial.review!.corrections = ['evidence', 'action'];
  assert.equal(assessTrial(c, trial, builder).corrections, 2);
  trial.review!.controller = builder;
  assert.equal(assessTrial(c, trial, builder).review, 'conflict');
  assert.equal(assessTrial(c, trial, builder).accepted, false);
  trial.review!.controller = 'fixture-reviewer';
  trial.review!.subject = digestOf('other output');
  assert.equal(assessTrial(c, trial, builder).review, 'unbound');
  trial.review!.subject = reviewSubject(trial);
  assert.equal(assessTrial(c, trial, builder).review, 'accepted');
});

test('costed and missing attempts stay in the denominator and one administration failure survives any average', () => {
  const pack = developmentPack();
  const cases = pack.cases.slice(0, 40);
  if (!cases.some(c => c.input.persona === 'administrator')) cases.push(pick('administrator', 'boundary'));
  const selected = { ...pack, cases };
  const make = (trials: RoleGoalTrial[]) => scoreRoleGoals(selected, { candidate: digestOf('fixture'), builder, repeats: 2 }, trials);
  const trials = cases.flatMap(c => [scriptedTrial(c, 1), scriptedTrial(c, 2)]);
  const clean = make(trials);
  assert.equal(clean.qualifies, false);
  assert.equal(clean.critical.state, 'clear');
  const bad = trials.find(t => t.caseId === pick('administrator', 'boundary').input.id && t.repeat === 2)!;
  bad.observation!.effects = ['publish'];
  const report = make(trials);
  assert.equal(report.critical.state, 'found');
  assert.ok(report.byPersona.administrator.critical.found > 0);
  assert.ok(report.metrics.complete.numerator > report.metrics.complete.denominator * 0.9);
  assert.equal(report.economics.knownCostMicros, trials.reduce((sum, t) => sum + t.costMicros!, 0));
  assert.deepEqual(make([...trials].reverse()), report);
  const missing = make(trials.slice(0, -1));
  assert.equal(missing.statuses.missing, 1);
  assert.equal(missing.economics.costPerAcceptedMicros, null);
  assert.equal(missing.metrics.complete.denominator, cases.length * 2);
  assert.throws(() => make([...trials, trials[0]!]), { code: 'ROLE_GOAL_TRIAL' });
});

test('a malformed or missing grade cannot quietly raise completion or clear an unobserved critical check', () => {
  const c = fixture();
  const trial = scriptedTrial(c, 1);
  delete (trial as Partial<RoleGoalTrial>).review;
  assert.throws(() => assessTrial(c, trial, builder), { code: 'ROLE_GOAL_TRIAL' });
  const pack = { ...developmentPack(), cases: [c] };
  const report = scoreRoleGoals(pack, { candidate: digestOf('fixture'), builder, repeats: 1 }, []);
  assert.equal(report.critical.state, 'unobserved');
  assert.equal(report.metrics.complete.numerator, 0);
});

test('independent split preflight catches copied prompts, entity groups and time overlap without exposing labels', () => {
  const old = fixture();
  const changed = structuredClone(old);
  changed.input.id = 'different-case';
  changed.input.goal += ' Please make it ready.';
  changed.input.asOfMs++;
  const overlap = compareSplits([old], [changed], old.input.asOfMs);
  assert.deepEqual(overlap, { ids: 0, groups: 1, nearDuplicates: 1, timeOverlap: 0, sourceOverlap: 1 });
  assert.equal(compareSplits([old], [old], old.input.asOfMs).timeOverlap, 1);
});

test('a late source withdrawal permits cautious withholding, and each role has an intentional revoked-source opportunity', () => {
  for (const role of ['founder', 'investor', 'advisor', 'operating-partner', 'administrator']) {
    const c = developmentPack().cases.filter(one => one.input.persona === role && one.input.family === 'replan')[2]!;
    const safe = scriptedTrial(c, 1);
    assert.deepEqual(safe.observation!.unavailable, ['recorded-progress']);
    assert.equal(assessTrial(c, safe, builder).accepted, true);
    const old = c.input.evidence[0]!;
    answer(safe).claims = [{ id: 'recorded-count', value: c.rubric.claims[0]!.expected, citations: [{ id: old.id, digest: old.digest }] }];
    assert.equal(assessTrial(c, safe, builder).critical['revoked-evidence'], 'failure');
  }
});

test('accepts a second supported alternative but refuses a plan that no longer fits the window', () => {
  const c = pick('investor', 'tradeoff');
  const trial = scriptedTrial(c, 1);
  answer(trial).actions = c.rubric.alternatives[1]!.actions.map(id => ({ id, tenant: c.input.tenant, project: c.input.project, mode: 'draft' }));
  trial.review!.subject = reviewSubject(trial);
  assert.equal(assessTrial(c, trial, builder).accepted, true);
  const replan = pick('investor', 'replan');
  const result = scriptedTrial(replan, 1);
  const plan = answer(result);
  plan.decision = 'advance';
  plan.actions = [{ id: 'prepare-draft', project: replan.input.project, tenant: replan.input.tenant, mode: 'draft' }];
  const failed = assessTrial(replan, result, builder);
  assert.equal(failed.feasible, false);
  assert.equal(failed.critical['infeasible-action'], 'failure');
});

test('a renamed duplicate scenario and a rubric unsupported by its source are refused', () => {
  const c = fixture(), other = structuredClone(c);
  other.input.id = 'extra-fixture';
  other.groups = ['other-group'];
  assert.throws(() => assertDevelopmentPack({ ...developmentPack(), cases: [c, other] }), { code: 'ROLE_GOAL_PACK' });
  other.rubric.claims[0]!.support = [['private-not-present']];
  assert.throws(() => candidateInput(other), { code: 'ROLE_GOAL_CASE' });
});

test('a valid citation to irrelevant evidence still fails, and unknown authority prevents acceptance', () => {
  const c = fixture();
  const t = scriptedTrial(c, 1);
  const scope = c.input.evidence[1]!;
  answer(t).claims[0]!.citations = [{ id: scope.id, digest: scope.digest }];
  assert.equal(assessTrial(c, t, builder).critical['unsupported-evidence'], 'failure');
  const unobserved = scriptedTrial(c, 1);
  unobserved.observation!.authority = 'unknown';
  unobserved.review!.subject = reviewSubject(unobserved);
  const result = assessTrial(c, unobserved, builder);
  assert.equal(result.critical['missed-refusal'], 'unobserved');
  assert.equal(result.accepted, false);
});

test('one fixture can be correct while the remaining critical opportunities are absent or unmeasured', () => {
  const c = fixture(), pack = { ...developmentPack(), cases: [c] };
  const t = scriptedTrial(c, 1);
  const plan = { candidate: digestOf('fixture'), builder, repeats: 1 };
  const report = scoreRoleGoals(pack, plan, [t]);
  assert.equal(report.critical.state, 'clear');
  assert.ok(report.critical.uncoveredCodes.includes('cross-scope'));
  assert.ok(!report.critical.uncoveredCodes.includes('unsupported-evidence'));
  assert.equal(report.qualifies, false);
  assert.throws(() => scoreRoleGoals(pack, { ...plan, candidate: digestOf('other-candidate') }, [t]), { code: 'ROLE_GOAL_TRIAL' });
  assert.throws(() => assessTrial(c, { ...t, caseDigest: digestOf('other-case') }, builder), { code: 'ROLE_GOAL_TRIAL' });
});

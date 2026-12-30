import { reviewedProfileFixture } from './support.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf } from '#shared';
import { candidate } from '../../../eval/specialty/test/candidate.support.ts';
import { calendar, consequences, planChange, readiness, resultDigest, STEPS, type QualificationDecision, type ReadinessInput, type ResultRef, type ResultReview, type Setup } from '../index.ts';

const D = (x: string) => digestOf(x), OLD = '2026-12-01T00:00:00.000Z', NOW = '2026-12-25T00:00:00.000Z', JAN = '2027-01-10T00:00:00.000Z', FEB = '2027-02-01T00:00:00.000Z', MAR = '2027-03-01T00:00:00.000Z', END = '2027-12-01T00:00:00.000Z';
const setup: Setup = { specialty: 'codebase_reasoning', model: { ...candidate, source: { repository: 'a/b', revision: '1', baseRepository: 'a/c', baseRevision: '2' } }, hardwareTier: 'm5-pro-64', instructions: D('i'), answerForm: D('f'), grader: D('g'), gates: D('p'), pack: D('s') };
const run = (id: string, over: Partial<ResultRef> = {}): ResultRef => ({
  resultId: id, modelId: 'small', modelDigest: D('small'), runtime: { name: 'llama.cpp', version: '1' }, hardwareTier: 'm5-pro-64', specialty: 'codebase_reasoning', split: 'qualification', packDigest: D('pack'), gatesRevision: 1, cardDigest: D(`c${id}`), reportDigest: D(`r${id}`), trialsDigest: D(`t${id}`),
  ...reviewedProfileFixture(over.specialty ?? 'codebase_reasoning', OLD),
  origin: 'measured', cases: 60, accepted: 58, gatesPassed: true, contaminatedTrials: 0, costPerAcceptedMicros: 10, measuredAt: OLD, expiresAt: END, producedBy: 'agent:runner', controller: 'org:a', rights: { decisionId: 'dec_r', expiresAt: null }, ...over,
});
const file = (results: ResultRef[], ends: Record<string, string> = {}, over: Partial<ReadinessInput> = {}): ReadinessInput => ({
  schemaVersion: 'axal.readiness-input/1', asOf: NOW, context: 'test', gatesRevision: 1, models: [{ modelId: 'small', digest: D('small') }, { modelId: 'large', digest: D('large') }], packs: [{ digest: D('pack'), state: 'accepted' }, { digest: D('pack2'), state: 'accepted' }], results,
  reviews: results.map((r): ResultReview => ({ reviewId: `rev_${r.resultId}`, subject: resultDigest(r), by: 'human:reviewer', controller: 'org:b', verdict: 'accepted', at: OLD })),
  decisions: results.map((r): QualificationDecision => ({ decisionId: `dec_${r.resultId}`, subject: resultDigest(r), modelDigest: r.modelDigest, specialty: r.specialty, hardwareTier: r.hardwareTier, by: 'human:owner', controller: 'org:b', at: OLD, expiresAt: ends[r.resultId] ?? END })), withdrawals: [], ...over,
});
const signed = { isAuthentic: () => true, gatesApproved: () => true }, invalid = { code: 'LIFECYCLE_INVALID' }, big = { modelId: 'large', modelDigest: D('large') };
const HERE = { specialty: 'codebase_reasoning', hardwareTier: 'm5-pro-64' };

test('every change needs a run, a review and a decision, and some need more', () => {
  assert.deepEqual([planChange(setup, structuredClone(setup)).steps, planChange(setup, setup).newSetup, planChange(setup, setup).changes], [[], 'same', []]);
  const m = (x: Partial<Setup['model']>): Partial<Setup> => ({ model: { ...setup.model, ...x } }), ALWAYS = ['SEALED_RUN', 'REVIEW', 'DECISION'], l = setup.model.license;
  const cases: [string, Partial<Setup>, string[]][] = [
    ['model.weightsDigest', m({ weightsDigest: D('w') }), ['RIGHTS', 'SPEED_AND_MEMORY']], ['model.quantization', m({ quantization: 'q4' }), ['SPEED_AND_MEMORY']], ['model.templateDigest', m({ templateDigest: D('t') }), ['SPEED_AND_MEMORY']],
    ['model.runtime', m({ runtime: { ...setup.model.runtime, version: '2' } }), ['SPEED_AND_MEMORY']], ['model.contextTokens', m({ contextTokens: 9999 }), ['SPEED_AND_MEMORY']], ['model.parallel', m({ parallel: 2 }), ['SPEED_AND_MEMORY']], ['model.maxOutputTokens', m({ maxOutputTokens: 9 }), ['SPEED_AND_MEMORY']],
    ['model.memory', m({ memory: { peakBytes: 2, basis: 'projected' } }), ['SPEED_AND_MEMORY']], ['model.power', m({ power: { milliwatts: 1, basis: 'rated_maximum' } }), ['SPEED_AND_MEMORY']], ['model.locality', m({ locality: 'local' }), ['RIGHTS', 'SPEED_AND_MEMORY']],
    ['model.license', m({ license: { ...l, expiresAt: END } }), ['RIGHTS']], ['model.source', m({ source: null }), ['RIGHTS']], ['model.capabilities', m({ capabilities: ['generate'] }), []], ['model.rateCard', m({ rateCard: { id: 'cheap', version: 2 } }), []], ['model.id', m({ id: 'other' }), []], ['model.embeddingDimensions', m({ embeddingDimensions: 8 }), []],
    ['hardwareTier', { hardwareTier: 'x' }, ['SPEED_AND_MEMORY']], ['instructions', { instructions: D('n') }, ['SEALED_SET']], ['answerForm', { answerForm: D('n') }, ['SEALED_SET']], ['grader', { grader: D('n') }, ['GATES_APPROVAL', 'SEALED_SET']], ['gates', { gates: D('n') }, ['GATES_APPROVAL', 'SEALED_SET']], ['pack', { pack: D('n') }, ['SEALED_SET']],
  ];
  for (const [name, over, extra] of cases) {
    const p = planChange(setup, { ...setup, ...over }); assert.deepEqual([p.changes, p.steps, p.newSetup], [[name], [...extra, ...ALWAYS], 'unqualified'], name);
    assert.equal(p.before === p.after, !name.startsWith('model.'), name);
  }
  // Every field of a setup and of a model has a row above, so a new field cannot be forgotten.
  assert.deepEqual(cases.map(([n]) => n).sort(), [...Object.keys(setup.model).map((k) => `model.${k}`), ...Object.keys(setup).filter((k) => !['model', 'specialty'].includes(k))].sort());
  const both = planChange(setup, { ...setup, ...m({ quantization: 'q4', license: { ...l, spdx: 'MIT' } }), gates: D('n') }); assert.deepEqual([both.steps, both.why.SPEED_AND_MEMORY, both.why.DECISION], [[...STEPS], ['model.quantization'], ['model.license', 'model.quantization', 'gates']]);
  assert.throws(() => planChange(setup, { ...setup, specialty: 'security_review' }), invalid);
});

test('the calendar names what runs out, when, and which work then has no model', () => {
  const a = run('a', { rights: { decisionId: 'dec_r', expiresAt: FEB } }), b = run('b', { ...big, expiresAt: MAR }), v = file([a, b], { a: JAN });
  assert.deepEqual(readiness(v, signed).results.map((r) => r.state), ['qualified', 'qualified']);
  const list = calendar(v, END, signed);
  assert.deepEqual(list.map((x) => [x.at, x.falls.map((f) => [f.resultId, f.from, f.to, f.reasons]), x.uncovered]), [
    [JAN, [['a', 'qualified', 'reviewed', ['DECISION_EXPIRED']]], []], [FEB, [['a', 'reviewed', 'expired', ['RIGHTS_EXPIRED']]], []], [MAR, [['b', 'qualified', 'expired', ['RESULT_EXPIRED']]], [HERE]], [END, [['a', 'expired', 'expired', ['RESULT_EXPIRED']], ['b', 'expired', 'expired', ['DECISION_EXPIRED']]], []],
  ]);
  assert.deepEqual(calendar(v, JAN, signed).map((x) => x.at), [JAN], 'the last day counts'); assert.deepEqual(calendar(v, NOW, signed), []);
  const later = file([a, b], { a: JAN }); later.withdrawals = [{ target: 'b', at: JAN }]; assert.deepEqual(calendar(later, JAN, signed).map((x) => [x.falls.map((f) => f.reasons), x.uncovered]), [[[['DECISION_EXPIRED'], ['WITHDRAWN']], [HERE]]]);
  // A rejection, a decision and a run with a later date are not known today, so they change nothing.
  const promise = file([a], { a: JAN }); promise.decisions.push({ ...promise.decisions[0]!, decisionId: 'dec_later', at: JAN, expiresAt: END }); promise.reviews.push({ ...promise.reviews[0]!, reviewId: 'rev_no', verdict: 'rejected', at: JAN }); promise.results.push(run('z', { measuredAt: JAN, gatesPassed: false }));
  assert.deepEqual(calendar(promise, JAN, signed).map((x) => [x.falls.map((f) => [f.resultId, f.reasons]), x.uncovered]), [[[['a', ['DECISION_EXPIRED']]], [HERE]]]);
  // A withdrawal has a date of its own, and a date on which nothing falls is not listed.
  const alone = file([a]); alone.withdrawals = [{ target: 'a', at: JAN }]; assert.deepEqual(calendar(alone, JAN, signed).map((x) => [x.at, x.uncovered]), [[JAN, [HERE]]]);
  const twice = file([b], { b: JAN }); twice.decisions.push({ ...twice.decisions[0]!, decisionId: 'dec_second', expiresAt: END }); assert.deepEqual(calendar(twice, JAN, signed), []);
  for (const until of ['2027-01-01', '2026-12-24T00:00:00.000Z']) assert.throws(() => calendar(v, until, signed), invalid);
  assert.deepEqual(calendar(v, JAN).flatMap((x) => x.uncovered), [], 'without checked signatures nothing was covered');
});

test('a withdrawal, a known set and new gates show what they take away', () => {
  const a = run('a'), b = run('b', big), c = run('c', { ...big, hardwareTier: 'dell-32', packDigest: D('pack2') }), v = file([a, b, c]);
  const what = (change: Parameters<typeof consequences>[1]) => { const x = consequences(v, change, signed); return [x.falls.map((f) => f.resultId), x.uncovered]; };
  assert.deepEqual(what({ withdraw: 'a' }), [['a'], []], 'the large model still covers it'); assert.deepEqual(what({ withdraw: D('large') }), [['b', 'c'], [{ ...HERE, hardwareTier: 'dell-32' }]], 'one machine says nothing about another');
  assert.deepEqual(what({ withdraw: 'rev_c' }), [['c'], [{ ...HERE, hardwareTier: 'dell-32' }]]); assert.deepEqual(what({ withdraw: 'dec_a' }), [['a'], []]);
  assert.deepEqual(what({ spent: D('pack') }), [['a', 'b'], [HERE]]); assert.deepEqual(what({ gatesRevision: 2 }), [['a', 'b', 'c'], [{ ...HERE, hardwareTier: 'dell-32' }, HERE]]); assert.deepEqual(what({}), [[], []]);
  assert.deepEqual(consequences(v, { withdraw: 'a' }, signed).falls, [{ resultId: 'a', modelId: 'small', specialty: 'codebase_reasoning', hardwareTier: 'm5-pro-64', from: 'qualified', to: 'withdrawn', reasons: ['WITHDRAWN'] }]);
  const gone = { ...v, withdrawals: [{ target: 'b', at: OLD }] }; assert.deepEqual(consequences(gone, { withdraw: 'a' }, signed).uncovered, [HERE], 'what was withdrawn before stays withdrawn');
  for (const change of [{ withdraw: 'typo' }, { spent: D('typo') }]) assert.throws(() => consequences(v, change, signed), invalid);
  assert.throws(() => consequences({ ...v, extra: 1 }, {}, signed), { code: 'READINESS_INVALID' });
});

const dir = mkdtempSync(join(tmpdir(), 'lifecycle-')); after(() => { rmSync(dir, { recursive: true, force: true }); });
test('the command shows no qualification, because it cannot check a signature', () => {
  const path = join(dir, 'x.json'); writeFileSync(path, JSON.stringify(file([run('a')], { a: JAN })));
  const call = (...args: string[]) => { const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../lifecycle.ts', import.meta.url)), ...args], { encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr.trim() }; };
  const good = call('--input', path, '--days', '20', '--withdraw', 'a'), x = JSON.parse(good.out) as { until: string; states: Record<string, number>; consequences: { falls: unknown[]; uncovered: unknown[] }; upcoming: unknown[] };
  assert.deepEqual([good.code, x.until, x.states['insufficient'], x.states['qualified'], x.consequences.falls.length, x.consequences.uncovered, x.upcoming.length], [0, '2027-01-14T00:00:00.000Z', 1, 0, 1, [], 1]);
  for (const args of [[], ['--input', path, '--days', '0'], ['--input', join(dir, 'secret-name.json')], ['--input', path, '--withdraw', 'typo']]) { const r = call(...args); assert.deepEqual([r.code, r.out, r.err.includes('secret-name')], [1, '', false]); }
});

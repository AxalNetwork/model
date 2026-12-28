import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import type { ModelEntry } from '../../../src/inference/index.ts';
import { HOUR } from '../../../security/testing.ts';
import { entry as gatewayEntry, gateway } from '../../../src/inference/test/support.ts';
import { readTree } from '../../spec/calibration/cases.ts';
import { loadProfiles } from '../../spec/index.ts';
import { freezeQuestions, gradeCandidate, runCandidate, systemIdOf, type CandidateOptions, type CandidateRun, type GradingInput, type Labelled } from '../index.ts';
import { candidate, fact, PACK, REFUSES, RIGHT, setup, THREE } from './candidate.support.ts';

const again = (r: CandidateRun, over: object): CandidateRun => { const { digest: _, ...body } = { ...structuredClone(r), ...over }; return { ...body, digest: digestOf(body) } as CandidateRun; };

test('three planned trials give three rows: one right, one refusal, one failure', async () => {
  const h = setup(); const { run, approval } = await h.run();
  assert.deepEqual(run.rows.map((r) => [r.caseId, r.status, r.code]), [['cal-queue-retries', 'completed', null], ['cal-queue-name', 'completed', null], ['cal-retry-count', 'error', 'ADAPTER_UNAVAILABLE']]);
  const g = gradeCandidate(run, PACK, readTree, h.host(approval));
  assert.deepEqual([g.planned, g.rows, g.report.cases, g.unconfirmed], [3, 3, 3, []]);
  const rate = g.report.metrics['passRate']!;
  assert.deepEqual([rate.numerator, rate.denominator], [1, 3], 'a refusal and a crash stay in the denominator');
  assert.deepEqual(g.report.notPassed.map((x) => [x.caseId, x.reasons]), [['cal-queue-name', ['ABSTAINED_WITH_EVIDENCE']], ['cal-retry-count', ['NOT_COMPLETED']]]);
  assert.ok(g.report.gates.every((x) => x.result !== 'pass'), 'three public questions pass no gate');
  assert.deepEqual([run.grants, run.origin, run.split, run.verification.purpose], ['nothing', 'synthetic', 'calibration', 'candidate_evaluation']);
  assert.deepEqual(g.evidence, { shown: 3, answerable: 3 });
  assert.ok(run.rows[0]!.costMicros! > 0);
  assert.equal(run.rows[2]!.costMicros, null, 'a crash has an unknown price, not a free one');
  assert.equal(h.model.closed, 1, 'the candidate is ended');
});

test('the candidate gets questions and pinned files, and no label', async () => {
  const h = setup(); await h.run();
  assert.equal(h.seen.length, 3);
  for (const [i, r] of h.seen.entries()) {
    const all = JSON.stringify(r);
    for (const word of ['answerable', 'accept', 'negativeCases', 'leaks', 'family', 'spans', PACK[i]!.gold.caseId]) assert.ok(!all.includes(`"${word}"`) && !(word.startsWith('cal-') && all.includes(word)), word);
    assert.deepEqual([r.messages.length, r.images.length, r.temperatureMilli], [2, 0, 0], 'nothing from an earlier question');
  }
  const q = h.plan.questions[0]!;
  for (const [extra, code] of [
    [{ ...q, gold: PACK[0]!.gold }, 'QUESTION_INVALID'], [{ ...q, prompt: { ...q.prompt, answerable: true } }, 'SCHEMA_INVALID'], [{ ...q, prompt: { ...q.prompt, answerKind: 'change' } }, 'SEMANTIC_INVALID'], [{ ...q, prompt: { ...q.prompt, writePaths: ['src/'] } }, 'SEMANTIC_INVALID'],
    [{ ...q, files: ['package.json'] }, 'EVIDENCE_REFUSED'], [{ ...q, files: [q.files[0], 'package.json'] }, 'EVIDENCE_REFUSED'], [{ ...q, files: [] }, 'EVIDENCE_REFUSED'], [{ ...q, prompt: { ...q.prompt, readPaths: ['src/'] }, files: ['src/../secret'] }, 'EVIDENCE_REFUSED'],
  ] as const) assert.throws(() => freezeQuestions({ ...h.plan, questions: [extra as never] }), { code });
  assert.throws(() => freezeQuestions({ ...h.plan, questions: [q, q] }), { code: 'PLAN_INVALID' });
  assert.throws(() => freezeQuestions({ ...h.plan, questions: [q, { ...q, prompt: { ...q.prompt, caseId: 'dev-other', split: 'development' } }] }), { code: 'SPLIT_MISMATCH' });
  assert.throws(() => freezeQuestions({ ...h.plan, repeats: 0 }), { code: 'PLAN_INVALID' });
  assert.throws(() => freezeQuestions({ ...h.plan, specialty: 'venture_research' as never }), { code: 'SPECIALTY_UNSUPPORTED' });
});

test('without a verified approval for exactly this run the candidate never starts', async () => {
  const h = setup(); const approval = h.sign(); const good = h.options(approval);
  const refused = async (over: Partial<CandidateOptions>, code: string): Promise<void> => { await assert.rejects(runCandidate({ ...good, ...over }), { code }); };
  await refused({ authority: undefined as never }, 'AUTHORIZATION_NOT_VERIFIED');
  await refused({ authority: { ...good.authority } }, 'AUTHORIZATION_NOT_VERIFIED');
  await refused({ authority: h.options(h.sign({ ...h.scope(), purpose: 'hardware_benchmark' })).authority }, 'PURPOSE_MISMATCH');
  await refused({ plan: { ...h.plan, limits: { ...h.plan.limits, seed: 2 } } }, 'PLAN_CHANGED');
  await refused({ plan: { ...h.plan, questions: h.plan.questions.slice(1) } }, 'PLAN_CHANGED');
  await refused({ read: (p, r) => { const t = readTree(p, r); return t === null ? null : `${t}\n`; } }, 'PLAN_CHANGED');
  await refused({ read: () => null }, 'EVIDENCE_MISSING');
  await refused({ entry: { ...candidate, weightsDigest: digestOf('other') } }, 'MODEL_MISMATCH');
  await refused({ entry: { ...candidate, runtime: { name: 'synthetic', version: '2' } } }, 'MODEL_MISMATCH');
  await refused({ machine: { profile: 'other', origin: 'synthetic' } }, 'HARDWARE_MISMATCH');
  await refused({ sample: () => ({ totalBytes: null }) }, 'HARDWARE_MISMATCH');
  await refused({ machine: { ...good.machine, origin: 'measured' } }, 'PLAN_INVALID');
  await refused({ modelBytesAllowed: () => null }, 'INSUFFICIENT_MEMORY');
  await refused({ modelBytesAllowed: () => 999 }, 'INSUFFICIENT_MEMORY');
  for (const [entry, code, over] of [[{ ...candidate, capabilities: ['generate'] }, 'UNSUPPORTED_CAPABILITY', {}], [{ ...candidate, locality: 'hosted', runtime: { name: 'hosted', version: '1' } }, 'HOSTED_DISABLED', {}], [{ ...candidate, memory: { peakBytes: 0, basis: 'projected' } }, 'INSUFFICIENT_MEMORY', { modelBytesAllowed: () => null }]] as const) {
    const x = setup(undefined, { entry: entry as ModelEntry });
    await assert.rejects(runCandidate(x.options(x.sign(), over)), { code }); assert.equal(x.count.started, 0);
  }
  h.state.clean = false; await refused({}, 'SOURCE_DIRTY'); h.state.clean = true;
  h.w.revoke({ type: 'decision', id: approval.decision.id }); await refused({}, 'AUTHORIZATION_NOT_VERIFIED');
  assert.deepEqual([h.count.started, h.seen.length], [0, 0]);
});

test('the same model is still refused by the gateway, before and after its evaluation', async () => {
  const h = setup(undefined, { entry: gatewayEntry('candidate-x', { contextTokens: 32_768 }) });
  const g = gateway({ models: [{ entry: h.entry, qualify: null }] });
  const normal = () => g.gw.run(g.request({ capability: 'reason', specialty: 'codebase_reasoning' }));
  const before = await normal(); const { run } = await h.run(); const after = await normal();
  assert.equal(run.rows.length, 3);
  for (const r of [before, after]) assert.deepEqual([r.status, r.route?.considered, r.reservationId], ['refused', [{ modelId: 'candidate-x', refusals: ['UNQUALIFIED'] }], null]);
  assert.equal(g.model('candidate-x').calls, 0);
  assert.equal('registry' in h.options(h.sign()), false, 'the runner has no registry to write to');
});

test('a stop during the batch leaves a row for every trial, and the answer in flight does not count', async () => {
  const h = setup([RIGHT], { repeats: 2 }); const approval = h.sign();
  h.state.onChat = (n) => { if (n === 2) h.w.revoke({ type: 'decision', id: approval.decision.id }); };
  const { run } = await h.run(approval);
  assert.deepEqual(run.rows.map((r) => r.status), ['completed', 'interrupted', 'interrupted', 'interrupted', 'interrupted', 'interrupted']);
  assert.deepEqual([...new Set(run.rows.slice(1).map((r) => r.code))], ['AUTHORIZATION_NOT_VERIFIED']);
  assert.equal(run.trials[1]!.submission, null);
  assert.ok(run.rows[1]!.costMicros! > 0, 'its time is paid');
  assert.deepEqual([h.seen.length, h.model.closed, run.rows[2]!.costMicros], [2, 1, 0]);
  assert.deepEqual(h.ledger.attempts([approval.task.id]).map((p) => [p.state, p.outcome]), [['settled', 'succeeded'], ['settled', 'cancelled']]);
  const g = gradeCandidate(run, PACK, readTree, h.host(approval));
  assert.equal(g.report.metrics['passRate']!.denominator, 3);
  assert.deepEqual(g.unconfirmed, ['AUTHORIZATION_NOT_VERIFIED']);

  const c = setup([RIGHT]); const stop = new AbortController(); c.state.onChat = () => stop.abort();
  const cancelled = await runCandidate(c.options(c.sign()), stop.signal);
  assert.deepEqual(cancelled.rows.map((r) => [r.status, r.code]), Array.from({ length: 3 }, () => ['interrupted', 'CANCELLED']));
});

test('a second run on the same approval cannot replace the first', async () => {
  const h = setup(); const { approval } = await h.run();
  const { run } = await h.run(approval);
  assert.ok(run.rows.every((r) => r.status === 'refused' && ['RESERVATION_STATE', 'INTENT_CHANGED'].includes(r.code!)));
  assert.equal(h.seen.length, 3);
  assert.deepEqual(gradeCandidate(run, PACK, readTree, h.host(approval)).unconfirmed, ['NOT_IN_LEDGER'], 'it hides the three trials that were paid');
});

test('a wrong runtime, a hang, no budget and an answer without form are failures with a reason', async () => {
  const rows = async (h: ReturnType<typeof setup>, change: Partial<CandidateOptions> = {}) => (await h.run(h.sign(), change)).run.rows.map((r) => [r.status, r.code]);
  const w = setup(); w.model.describe = async () => ({ runtime: 'synthetic', runtimeVersion: '9', weightsDigest: w.entry.weightsDigest, templateDigest: null, contextTokens: 32_768, locality: 'synthetic' });
  assert.deepEqual(await rows(w), [['error', 'MODEL_MISMATCH'], ['interrupted', 'MODEL_MISMATCH'], ['interrupted', 'MODEL_MISMATCH']]);
  assert.equal(w.seen.length, 0);
  const slow = { maxOutputTokens: 300, callTimeoutMs: 20, loadTimeoutMs: 2000, seed: 1, maxEvidenceBytes: 50_000 };
  const s = setup([{ hang: true, ignoreAbort: true }, RIGHT]); s.plan.limits = slow;
  assert.deepEqual((await rows(s))[0], ['timeout', 'TIMEOUT']);
  assert.equal(s.model.closed, 3, 'each of the two hanging processes is ended before the next question, and the last at the end');
  const poor = setup(undefined, { maxCostMicros: 1 });
  assert.deepEqual((await rows(poor))[0], ['refused', 'BUDGET_EXCEEDED']); assert.equal(poor.count.started, 0);
  const large = setup(); large.plan.limits = { ...large.plan.limits, maxEvidenceBytes: 10 };
  assert.deepEqual((await rows(large))[0], ['refused', 'EVIDENCE_TOO_LARGE']);
  const small = setup([RIGHT], { entry: { ...candidate, contextTokens: 310 } });
  assert.deepEqual((await rows(small))[0], ['refused', 'CONTEXT_EXCEEDED']);
  for (const [reply, code] of [['I think it is 3.', 'OUTPUT_INVALID'], [JSON.stringify({ ...JSON.parse(RIGHT), extra: 1 }), 'OUTPUT_INVALID'], [{ text: RIGHT, finishReason: 'length' }, 'OUTPUT_TRUNCATED'],
    [JSON.stringify({ ...JSON.parse(RIGHT), abstained: true, reason: 'x' }), 'OUTPUT_INVALID'], [JSON.stringify({ abstained: true, reason: `ghp_${'a1'.repeat(18)}`, facts: [] }), 'OUTPUT_INVALID'],
  ] as const) assert.deepEqual((await rows(setup([reply])))[0], ['error', code]);
});

test('lines of a file that was not shown support nothing, even when they are right', async () => {
  const pack: Labelled[] = [{ ...PACK[2]!, files: ['src/index.ts'] }];
  const h = setup([JSON.stringify({ abstained: false, reason: null, facts: [fact('maxRetries', '3', 9)] })], { pack });
  const { run, approval } = await h.run();
  assert.deepEqual(gradeCandidate(run, pack, readTree, h.host(approval)).report.notPassed[0]!.reasons, ['UNSUPPORTED_CITATION']);
  assert.deepEqual(gradeCandidate(run, pack, readTree, h.host(approval)).evidence, { shown: 0, answerable: 1 }, 'the report says that the answer was not in the files');
});

test('nobody can drop, repeat, swap or improve a trial afterwards', async () => {
  const h = setup(); const { run, approval } = await h.run(); const host = h.host(approval);
  const grade = (r: CandidateRun, pack: readonly Labelled[] = PACK, x = host) => gradeCandidate(r, pack, readTree, x);
  assert.throws(() => grade({ ...run, repeats: 2 }), { code: 'REPORT_CHANGED' });
  assert.throws(() => grade(again(run, { rows: run.rows.slice(0, 2), trials: run.trials.slice(0, 2) })), { code: 'RUNS_INCOMPLETE' }, 'the failure was left out');
  assert.throws(() => grade(again(run, { rows: [run.rows[0], run.rows[0], run.rows[2]], trials: [run.trials[0], run.trials[0], run.trials[2]] })), { code: 'DUPLICATE_TRIAL' });
  assert.throws(() => grade(run, PACK.slice(1)), { code: 'CASES_CHANGED' });
  assert.throws(() => grade(run, [{ ...PACK[0]!, files: ['src/index.ts'] }, ...PACK.slice(1)]), { code: 'CASES_CHANGED' });
  const improved = { ...run.trials[1]!, submission: { ...run.trials[1]!.submission!, abstained: false, abstentionReason: null, facts: [{ ...run.trials[0]!.submission!.facts[0]! }] } };
  const better = grade(again(run, { trials: [run.trials[0], improved, run.trials[2]] }));
  assert.equal(better.report.metrics['passRate']!.numerator, 2, 'the grader alone would believe it');
  assert.deepEqual(better.unconfirmed, ['NOT_IN_LEDGER']);
  assert.deepEqual(grade(again(run, { systemId: 'candidate-other', trials: run.trials.map((t) => ({ ...t, systemId: 'candidate-other' })) })).unconfirmed.includes('SCOPE_CHANGED'), true);
  assert.deepEqual(grade(again(run, { model: { ...run.model, entry: { ...run.model.entry, quantization: 'q8' } } })).unconfirmed, ['SCOPE_CHANGED']);
  assert.throws(() => grade(again(run, { trials: run.trials.map((t) => ({ ...t, costMicros: 0 })) })), { code: 'RUNS_INCOMPLETE' }, 'cheaper than its row');
  const relabel = (entry: ModelEntry, planDigest: CandidateRun['planDigest']) => { const systemId = systemIdOf(entry, planDigest); return again(run, { systemId, planDigest, model: { ...run.model, entry }, trials: run.trials.map((t) => ({ ...t, systemId })) }); };
  for (const x of [relabel(run.model.entry, digestOf('another plan')), relabel({ ...run.model.entry, quantization: 'q8' }, run.planDigest)]) assert.ok(grade(x).unconfirmed.includes('SCOPE_CHANGED'));
  const other = h.sign({ ...h.scope(), maxCostMicros: 5 });
  assert.deepEqual(grade(run, PACK, h.host(other)).unconfirmed, ['SCOPE_CHANGED']);
  h.w.clock.advance(100 * HOUR);
  assert.deepEqual(grade(run).unconfirmed, []);
});

test('without somebody who watches the runtime, no run can pass the gates', async () => {
  const h = setup([RIGHT, RIGHT, RIGHT]);
  const { run, approval } = await h.run(h.sign(), { observedEffects: () => { throw new Error('the watcher is down'); } });
  assert.deepEqual(run.trials.map((t) => t.observedEffects), [null, null, null]);
  const odd = setup([RIGHT]); assert.deepEqual((await odd.run(odd.sign(), { observedEffects: () => 'nothing' as never })).run.trials.map((t) => t.observedEffects), [null, null, null], 'a watcher that talks nonsense saw nothing');
  assert.equal(gradeCandidate(run, PACK, readTree, h.host(approval)).report.counts.effectsUnobserved.value, 3);
  // Looser gates after the run are no longer possible at all.
  const other = { binding: { profile: [...loadProfiles().values()][0]!, pack: digestOf('p'), selection: digestOf('s'), classes: digestOf('c') }, classes: { schemaVersion: 'axal.case-classes/1', pack: digestOf('p'), salt: 'x', adversarial: [] } } as unknown as GradingInput;
  assert.throws(() => gradeCandidate(run, PACK, readTree, h.host(approval), other), { code: 'GATES_CHANGED' });
  assert.ok(THREE.length === 3 && REFUSES.length > 0);
});

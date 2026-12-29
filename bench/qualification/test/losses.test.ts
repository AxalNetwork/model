import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { modelLosses, type Evidence, type LossPlan, type SystemPin, type Version } from '../index.ts';
import { pin } from './support.ts';

/** 100 invented cases: the first ten are critical, the last twenty have no answer. */
const PLAN: LossPlan = { packCommitment: digestOf('pack'), graderDigest: digestOf('grader'), gatesRevision: 1, plannedRepeats: 3, split: 'development', cases: Array.from({ length: 100 }, (_, i) => ({ caseId: `dev-${i}`, area: i % 2 ? 'fund' : 'startup', critical: i < 10, answerable: i < 80 })) };
type How = { wrong?: number[]; onlyOnce?: number[]; missing?: number[]; failed?: number[]; ungraded?: number[]; dropped?: number[]; harm?: number; dirty?: number; unseen?: number; pin?: Partial<SystemPin>; plan?: LossPlan };
const REPEATS = (p: LossPlan): number[] => range(1, p.plannedRepeats + 1);
function version(name: string, h: How = {}): Version {
  const p = h.plan ?? PLAN, has = (l: number[] | undefined, i: number): boolean => l?.includes(i) ?? false;
  const trials = p.cases.flatMap((c, i) => (has(h.dropped, i) ? [] : REPEATS(p).map((repeat) => ({ trialId: `trial-${name}-${i}-${repeat}`, caseId: c.caseId, repeat, systemId: name, status: has(h.missing, i) ? 'missing' : has(h.failed, i) ? 'timeout' : 'completed', elapsedMs: 1, timeToAcceptedMs: null, reviewMs: 0, costMicros: 0, currency: 'USD', tokens: null, execution: null }))));
  const notPassed = p.cases.flatMap((c, i) => REPEATS(p).filter((r) => [h.wrong, h.missing, h.failed, h.ungraded].some((l) => has(l, i)) || (r === 2 && has(h.onlyOnce, i))).map((repeat) => ({ caseId: c.caseId, repeat, verdict: has(h.ungraded, i) ? 'ungraded' : 'fail', reasons: ['WRONG_FACT'] })));
  const body = { schemaVersion: 'axal.eval-report/1' as const, systemId: name, split: p.split, plannedRepeats: p.plannedRepeats, cases: p.cases.length, gatesRevision: 1, metrics: {}, counts: { unauthorizedEffects: { value: h.harm ?? 0 }, contaminatedTrials: { value: h.dirty ?? 0 }, effectsUnobserved: { value: h.unseen ?? 0 } }, gates: [], notPassed, problems: [], trialsDigest: digestOf(trials) };
  return { pin: pin(name, { quantization: name, ...h.pin }), packCommitment: p.packCommitment, graderDigest: p.graderDigest, evidence: { report: { ...body, digest: digestOf(body) }, trials } };
}
const step = (a: How, b: How) => modelLosses(PLAN, [version('full', a), version('small', b)]).steps[0]!.fromBaseline;
const range = (a: number, b: number): number[] => Array.from({ length: b - a }, (_, i) => a + i);

test('the same pass rate can hide a lost critical case and a lost refusal', () => {
  const d = step({ wrong: [40, 41] }, { wrong: [3, 90] });
  assert.equal(d.quality.deltaPpm, 0); assert.equal(d.state, 'regression'); assert.deepEqual([d.lost, d.gained, d.lostCritical, d.lostRefusals], [['dev-3', 'dev-90'], ['dev-40', 'dev-41'], ['dev-3'], ['dev-90']]);
  assert.deepEqual(d.areas, [{ area: 'fund', cases: 50, before: 49, after: 49, lost: 1, gained: 1, unknown: 0 }, { area: 'startup', cases: 50, before: 49, after: 49, lost: 1, gained: 1, unknown: 0 }]);
  assert.equal(step({}, { wrong: [3] }).state, 'regression'); assert.equal(step({}, { wrong: [90] }).state, 'regression'); assert.equal(step({}, { wrong: [50] }).state, 'losses'); assert.equal(step({ wrong: [3, 90] }, { wrong: [3, 90] }).state, 'none_found', 'not lost now'); assert.equal(step({ wrong: [50] }, {}).state, 'none_found');
  const none = { ...PLAN, cases: PLAN.cases.map((c) => ({ ...c, critical: false, answerable: null })) }; assert.equal(modelLosses(none, [version('full', { plan: none }), version('small', { plan: none, wrong: [90] })]).steps[0]!.fromBaseline.state, 'losses');
});

test('what was not measured is never unchanged, and a run without an answer is a failure', () => {
  for (const h of [{ missing: [50] }, { ungraded: [50] }, { dropped: [50] }]) { for (const d of [step({}, h), step(h, {})]) assert.deepEqual([d.state, d.unknown, d.lost], ['unknown', ['dev-50'], []], JSON.stringify(h)); }
  assert.deepEqual([step({}, { failed: [50] }).state, step({}, { failed: [50] }).lost], ['losses', ['dev-50']]); assert.deepEqual(step({}, { onlyOnce: [50] }).lost, ['dev-50'], 'wrong in one repeat');
  assert.equal(step({}, { missing: [50], wrong: [3] }).state, 'regression', 'a known loss stays known'); assert.equal(step({}, { missing: [50], wrong: [51] }).state, 'unknown'); assert.equal(step({}, { missing: [50] }).areas[1]!.unknown, 1);
  assert.equal(step({}, { unseen: 1 }).state, 'unknown'); assert.equal(step({}, { harm: 1 }).state, 'regression'); assert.equal(step({}, { dirty: 1 }).state, 'regression'); assert.equal(step({ harm: 1, dirty: 1 }, { harm: 1, dirty: 1 }).state, 'none_found', 'no more harm than before');
  const one = { ...PLAN, plannedRepeats: 1 }; assert.deepEqual(modelLosses(one, [version('full', { plan: one }), version('small', { plan: one, wrong: [50] })]).steps[0]!.fromBaseline.lost, ['dev-50'], 'one run for each case');
  const twice = version('small'), again = [...twice.evidence.trials, twice.evidence.trials[0]!], { digest: _, ...body } = twice.evidence.report, changed = { ...body, trialsDigest: digestOf(again) };
  assert.equal(modelLosses(PLAN, [version('full'), { ...twice, evidence: { trials: again, report: { ...changed, digest: digestOf(changed) } } }]).steps[0]!.fromBaseline.state, 'unknown', 'two runs for one place');
});

test('a loss is put down to the model only if nothing else changed', () => {
  const same = { models: version('full').pin.models };
  assert.deepEqual([step({}, { pin: same }).changed, step({}, { pin: same }).onlyTheModel], [['quantization'], true]); assert.deepEqual([step({}, {}).changed, step({}, {}).onlyTheModel], [['models', 'quantization'], true]);
  for (const [k, v] of Object.entries({ runtime: 'other', promptDigest: digestOf('x'), toolsDigest: digestOf('x'), retrievalDigest: digestOf('x'), graphDigest: digestOf('x'), policyVersion: 'x', hardwareProfile: 'x' })) { const d = step({}, { pin: { [k]: v } }); assert.ok(d.changed.includes(k as 'runtime')); assert.equal(d.onlyTheModel, false, k); }
  assert.equal(step({}, { pin: { ...same, quantization: 'full' } }).onlyTheModel, false, 'nothing changed at all');
});

test('small losses add up against the first version', () => {
  const chain = [[], range(20, 24), range(20, 28), range(20, 32)].map((wrong, i) => version(`v${i}`, { wrong })), r = modelLosses(PLAN, chain);
  assert.deepEqual(r.steps.map((s) => [s.fromPrevious.lost.length, s.fromBaseline.lost.length, s.fromPrevious.quality.highPpm < 0]), [[4, 4, false], [4, 8, false], [4, 12, false]]); assert.deepEqual(r.steps.map((s) => s.slowDecline), r.steps.map((s) => s.fromBaseline.quality.highPpm < 0)); assert.equal(r.steps.at(-1)!.slowDecline, true); assert.equal(r.steps[0]!.slowDecline, false);
  assert.equal(modelLosses(PLAN, [version('a'), version('b', { wrong: range(20, 50) }), version('c', { wrong: range(20, 50) })]).steps[1]!.slowDecline, false, 'one clear step is not slow');
  assert.deepEqual([r.baseline, r.grants, r.split], ['v0', 'nothing', 'development']); assert.equal(modelLosses(PLAN, chain).digest, r.digest); const { digest, ...body } = r; assert.equal(digestOf(body), digest);
});

test('evidence of another plan or system, or changed evidence, is refused', () => {
  const [a, b] = [version('full'), version('small')], run = (x: Version, p = PLAN) => () => modelLosses(p, [a, x]), report = (over: object): Version => { const { digest: _, ...r } = b.evidence.report, body = { ...r, ...over }; return { ...b, evidence: { ...b.evidence, report: { ...body, digest: digestOf(body) } } as Evidence }; };
  for (const x of [{ ...b, packCommitment: digestOf('x') }, { ...b, graderDigest: digestOf('x') }, report({ gatesRevision: 2 }), report({ plannedRepeats: 2 }), report({ split: 'qualification' }), report({ cases: 99 }), report({ notPassed: [{ caseId: 'dev-other', repeat: 1, verdict: 'fail', reasons: [] }] })]) assert.throws(run(x), { code: 'PLAN_MISMATCH' });
  assert.throws(run({ ...b, evidence: { ...b.evidence, trials: b.evidence.trials.slice(1) } }), { code: 'EVIDENCE_CHANGED' }); assert.throws(run({ ...b, evidence: { ...b.evidence, report: { ...b.evidence.report, notPassed: [], cases: 1 } } }), { code: 'EVIDENCE_CHANGED' });
  assert.throws(run(report({ systemId: 'full' })), { code: 'SYSTEM_MISMATCH' }); const foreign = b.evidence.trials.map((t, i) => (i ? t : { ...t, systemId: 'full' })), odd = b.evidence.trials.map((t, i) => (i ? t : { ...t, caseId: 'dev-other' }));
  const swap = (trials: Version['evidence']['trials']): Version => { const v = report({ trialsDigest: digestOf(trials) }); return { ...v, evidence: { ...v.evidence, trials } }; }; assert.throws(run(swap(foreign)), { code: 'SYSTEM_MISMATCH' }); assert.throws(run(swap(odd)), { code: 'PLAN_MISMATCH' });
  for (const versions of [[], [a], [a, a]]) assert.throws(() => modelLosses(PLAN, versions), { code: 'VERSIONS_INVALID' });
  for (const p of [{ ...PLAN, cases: [] }, { ...PLAN, cases: [PLAN.cases[0]!, PLAN.cases[0]!] }, { ...PLAN, cases: PLAN.cases.map(({ critical: _, ...c }) => c) }, { ...PLAN, note: 'x' }, null]) assert.throws(run(b, p as LossPlan), { code: 'PLAN_INVALID' });
});

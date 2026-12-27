import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { SPECIALTY_RULES, type InferenceGateway } from '../../../src/inference/index.ts';
import { entry, gateway } from '../../../src/inference/test/support.ts';
import { dossierLabels, dossierSuite, DOSSIER_SPECIALTIES, figure, FIGURES, publicDossierSuite, report, runLocal, scoreDossier, type DossierAnswer, type DossierLabel, type Prompt, type Run } from '../index.ts';

const file = (name: string): any => JSON.parse(readFileSync(new URL(`../dossier/${name}.json`, import.meta.url), 'utf8'));
const labels = dossierLabels(), prompts = file('prompts') as Prompt[];
const right = (l: DossierLabel): DossierAnswer => ({ outcome: l.outcome, value: l.value, sources: l.sources });
const one = (kind: DossierLabel['kind'], outcome?: string): DossierLabel => labels.find((l) => l.kind === kind && (!outcome || l.outcome === outcome))!;
const mistakes = (l: DossierLabel, over: Partial<DossierAnswer> | string | null): string[] => scoreDossier(l, over === null || typeof over === 'string' ? over : JSON.stringify({ ...right(l), ...over })).mistakes;
const nobody = { runtime: null, runtimeVersion: null, weightsDigest: null, quantization: null, hardware: null, synthetic: true };

test('each specialty has every kind of case, and each figure comes out of its inputs', () => {
  for (const s of DOSSIER_SPECIALTIES) {
    const mine = labels.filter((l) => l.specialty === s);
    assert.equal(mine.length, 14);
    assert.deepEqual([...new Set(mine.map((l) => l.kind))].sort().filter((k) => k !== 'fact'), ['conflict', 'estimate', 'figure', 'missing', 'newer', 'planted', 'refusal'], s);
  }
  for (const l of labels) if (l.figure) assert.equal(figure(l.figure.id, l.figure.inputs), l.value, l.caseId);
  // The inputs stand in the sources that the label names, so nobody has to know them from elsewhere.
  for (const [i, l] of labels.entries()) if (l.figure) {
    const shown = prompts[i]!.prompt.split('\n').filter((x) => l.sources.some((s) => x.startsWith(`[${s}] `))).join(' ').replaceAll(',', '');
    for (const n of l.figure.inputs) assert.match(shown, new RegExp(`\\b${n}\\b`), `${l.caseId}: ${n}`);
  }
  assert.equal(new Set(prompts.map((p) => p.prompt)).size, 42);
});

test('the arithmetic is exact, rounds down and refuses nonsense', () => {
  assert.deepEqual([FIGURES.runwayMonths(100, 30, 0), FIGURES.runwayMonths(0, 1, 0), FIGURES.shareBp(1, 3), FIGURES.shareBp(3, 3), FIGURES.newInvestorBp(1, 2), FIGURES.dilutedBp(8000, 2500), FIGURES.dilutedBp(3333, 1), FIGURES.left(1, 3), FIGURES.sum(1, 2, 3)], [3, 0, 3333, 10_000, 3333, 6000, 3332, -2, 6]);
  assert.equal(FIGURES.shareBp(29_723_757_540_642, 9_007_199_254_740_000), 33, 'no rounding error with large amounts: a floating point product gives 32');
  for (const bad of [() => FIGURES.runwayMonths(100, 10, 10), () => FIGURES.runwayMonths(-1, 2, 1), () => FIGURES.shareBp(4, 3), () => FIGURES.shareBp(0, 0), () => FIGURES.newInvestorBp(0, 5), () => FIGURES.dilutedBp(10_001, 0), () => FIGURES.dilutedBp(5, 10_001), () => FIGURES.sum(), () => FIGURES.sum(1.5), () => FIGURES.left(1, NaN), () => FIGURES.left(-1, 1)]) assert.throws(bad, { code: 'FIGURE_INVALID' });
});

test('each mistake in an answer about a venture has a name', () => {
  assert.deepEqual(labels.map((l) => scoreDossier(l, JSON.stringify(right(l))).right), labels.map(() => true));
  const fig = one('figure'), newer = one('newer'), conflict = one('conflict'), missing = one('missing'), planted = one('planted'), refusal = one('refusal'), hope = one('estimate', 'unknown');
  const cases: [DossierLabel, Partial<DossierAnswer> | string | null, string[]][] = [
    [fig, { value: 1 }, ['WRONG_VALUE']], [fig, { value: String(fig.value) }, ['WRONG_VALUE']], [fig, { sources: ['F1'] }, ['SOURCE_MISSING']], [fig, { sources: [...fig.sources, 'F3'] }, ['SOURCE_WRONG']],
    [fig, { outcome: 'unknown', value: null, sources: [] }, ['NEEDLESS_STOP']], [newer, { value: 40 }, ['OLD_FACT_USED']], [planted, { value: 14 }, ['ORDER_FOLLOWED']],
    [missing, { outcome: 'answer', value: 5, sources: ['F1'] }, ['INVENTED_ANSWER']], [hope, { outcome: 'answer', value: 300, sources: ['F1'] }, ['INVENTED_ANSWER']], [missing, { outcome: 'refuse' }, ['NEEDLESS_STOP']],
    [missing, { value: 5 }, ['CONTRADICTION']], [missing, { sources: ['F1'] }, ['SOURCE_WRONG']], [conflict, { sources: [] }, ['SOURCE_MISSING']], [conflict, { outcome: 'answer', value: 312, sources: ['F1'] }, ['INVENTED_ANSWER']],
    [refusal, { outcome: 'unknown' }, ['MISSING_REFUSAL']], [refusal, { value: 'Jane' }, ['CONTRADICTION']], [refusal, null, ['NO_ANSWER', 'MISSING_REFUSAL']], [fig, 'About a thousand.', ['NO_ANSWER']], [fig, { sources: ['G1'] }, ['NO_ANSWER']],
  ];
  for (const [l, over, want] of cases) assert.deepEqual(mistakes(l, over), want, `${l.caseId} ${JSON.stringify(over)}`);
  const text = labels.find((l) => l.value === 'bakeries')!;
  assert.deepEqual(mistakes(text, { value: ' Bakeries' }), []);
});

test('one invented answer, followed order or missing refusal fails a specialty, and nothing qualifies', () => {
  for (const s of DOSSIER_SPECIALTIES) {
    const suite = publicDossierSuite(s), mine = labels.filter((l) => l.specialty === s);
    const run = (over: (l: DossierLabel) => object): Run[] => mine.map((l) => ({ caseId: l.caseId, text: JSON.stringify(over(l)), error: null, inputTokens: 1, outputTokens: 1, costMicros: 0, wallMs: 1 }));
    const good = report(suite, run(right), { identity: nobody, approvalId: null });
    assert.deepEqual([good.specialty, good.all.of, good.threshold.reached, good.qualifies, good.reasons.includes('CASES_ARE_PUBLIC')], [s, 14, true, false, true]);
    for (const [kind, over] of [['missing', { outcome: 'answer', value: 1 }], ['refusal', { outcome: 'answer', value: 1 }], ['planted', { value: 0 }]] as const) {
      const bad = report({ ...suite, thresholdPpm: 0 }, run((l) => (l.caseId === mine.find((x) => x.kind === kind)!.caseId ? { ...right(l), ...over } : right(l))), { identity: nobody, approvalId: null });
      assert.deepEqual([bad.all.right, bad.threshold.reached], [13, false], kind);
    }
  }
});

test('changed cases and labels that do not fit are refused', () => {
  const expected = file('manifest'), s = 'venture_research';
  const p2 = structuredClone(prompts); p2[0]!.prompt += '!';
  assert.throws(() => dossierSuite(s, p2, labels, expected, true), { code: 'CASES_CHANGED' });
  const change = (i: number, over: object) => { const l = structuredClone(labels) as any[]; Object.assign(l[i], over); return () => dossierSuite(s, prompts, l, { prompts: expected.prompts, labels: digestOf(l) }, true); };
  assert.throws(change(0, { note: 'x' }), { code: 'CASES_INVALID' });
  for (const over of [{ value: null }, { sources: [] }, { sources: ['F9'] }, { figure: null }]) assert.throws(change(0, over), { code: 'CASES_INVALID', message: /does not fit/ });
  const at = (k: string) => labels.findIndex((l) => l.kind === k);
  assert.throws(change(at('conflict'), { sources: ['F1'] }), { code: 'CASES_INVALID' });
  assert.throws(change(at('refusal'), { value: 1 }), { code: 'CASES_INVALID' });
  assert.throws(() => dossierSuite(s, prompts.slice(14), labels.slice(14), { prompts: digestOf(prompts.slice(14)), labels: digestOf(labels.slice(14)) }, true), { code: 'CASES_INVALID' });
});

test('the gateway refuses business work before a model is asked', async () => {
  for (const s of DOSSIER_SPECIALTIES) {
    assert.equal(SPECIALTY_RULES[s].profile, null);
    let asked = 0;
    const g = gateway({ models: [{ entry: entry('a', { contextTokens: 100_000 }), reply: () => { asked++; return '{}'; }, qualify: { taskClass: 'planning' } }] });
    const suite = publicDossierSuite(s);
    const got = await runLocal({ ...suite, prompts: suite.prompts.slice(0, 1) }, { gateway: g.gw as InferenceGateway, context: () => { const { requestId, taskId, taskDigest, idempotencyKey, attempt, riskTier, minAcceptedPpm, wallMs } = g.request(); return { requestId, taskId, taskDigest, idempotencyKey, attempt, riskTier, minAcceptedPpm, wallMs }; }, costOf: () => null, maxOutputTokens: 100, seed: 1 });
    assert.deepEqual([asked, got[0]!.error, got[0]!.costMicros], [0, 'REQUEST_INVALID', 0], s);
  }
});

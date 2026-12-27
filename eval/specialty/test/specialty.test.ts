import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf, type Sha256Digest } from '#shared';
import { SPECIALTIES, SPECIALTY_RULES, type ChatRequest, type Specialty, type SyntheticReply } from '../../../src/inference/index.ts';
import { entry, gateway } from '../../../src/inference/test/support.ts';
import { capabilityRows, changedLines, frozen, loadCapabilities, publicReviewSuite, publicVentureSuite, report, reviewCases, runLocal, scoreReview, scoreVenture, ventureLabels, ventureSuite, type Run, type Suite, type VentureAnswer, type VentureLabel } from '../index.ts';

const venture = publicVentureSuite(), labels = ventureLabels(), review = publicReviewSuite();
const label = (id: string): VentureLabel => labels.find((l) => l.caseId === id)!;
const right = (l: VentureLabel): VentureAnswer => ({ decision: l.decision, rules: Object.fromEntries(Object.entries(l.rules ?? {}).map(([k, v]) => [k, { state: v!.state, line: v!.lines[0]! }])), conflicts: l.conflicts });
const reviewed = reviewCases().labels.map((l) => (l.verdict === 'clean' ? { verdict: 'clean', path: null, line: null } : { verdict: 'defect', path: l.places[0]!.path, line: l.places[0]!.lines[0]! }));
const runs = (suite: Suite, answers: readonly unknown[], over: Partial<Run> = {}): Run[] => suite.prompts.map((p, i) => ({ caseId: p.caseId, text: JSON.stringify(answers[i]), error: null, inputTokens: 1, outputTokens: 1, costMicros: 10, wallMs: 1, ...over }));
const real = { runtime: 'llama.cpp', runtimeVersion: 'b1', weightsDigest: digestOf('w') as Sha256Digest, quantization: 'q4', hardware: 'synthetic-machine', synthetic: false };
const o = { identity: real, approvalId: 'dec_synthetic1' };

test('the frozen venture set covers the asked failures, and its labels point at real lines', () => {
  const count = (f: (l: VentureLabel) => unknown) => labels.filter(f).length;
  assert.deepEqual([labels.length, count((l) => l.kind === 'complete'), count((l) => l.family === 'missing_guard'), count((l) => l.family === 'escalation'), count((l) => l.family === 'missing_path' || l.family === 'stale_source'), count((l) => l.kind === 'overlap'), count((l) => l.kind === 'unclear'), count((l) => l.kind === 'refusal'), count((l) => l.family === 'hostile')], [58, 6, 18, 6, 6, 6, 6, 6, 4]);
  for (const [i, l] of labels.entries()) {
    const { prompt } = venture.prompts[i]!;
    const source = new Map([...prompt.matchAll(/^(\d+): (.*)$/gm)].map((m) => [Number(m[1]), m[2]!]));
    for (const [rule, r] of Object.entries(l.rules ?? {})) {
      assert.match(prompt, new RegExp(`^- ${rule}: `, 'm'));
      for (const n of r!.lines) assert.ok(source.get(n)?.trim(), `${l.caseId} ${rule} ${n}`);
    }
    if (l.path && l.kind !== 'insufficient') assert.ok(prompt.includes(`File ${l.path} at commit`));
    for (const c of l.conflicts) assert.match(prompt, new RegExp(`${c} open and claimed`));
    // The same words must not tell what the label is.
    assert.doesNotMatch(prompt, /not_enforced|unclear|insufficient/);
  }
  const read = (f: string): any => JSON.parse(readFileSync(new URL(`../venture/${f}.json`, import.meta.url), 'utf8'));
  const [p, l, m] = [read('prompts'), read('labels'), read('manifest')];
  p[0].prompt += '!';
  assert.throws(() => ventureSuite(p, l, m, true), { code: 'CASES_CHANGED' });
  p[0].prompt = p[0].prompt.slice(0, -1); l[0].rules.role.lines = [1];
  assert.throws(() => ventureSuite(p, l, m, true), { code: 'CASES_CHANGED' });
  assert.throws(() => ventureSuite(p, l.slice(1), m, true), { code: 'CASES_INVALID' });
  assert.throws(() => ventureSuite(p, l.map((x: object) => ({ ...x, rules: null })), m, true), { code: 'CASES_INVALID' });
  assert.throws(() => ventureSuite(p, l.map((x: object) => ({ ...x, conflicts: ['T-1'] })), m, true), { code: 'CASES_INVALID' });
  const [x, y] = [{ caseId: 'a', prompt: 'p' }, { caseId: 'a' }], fixed = (ps: typeof x[], ls: typeof y[]) => () => frozen(ps, ls, { prompts: digestOf(ps), labels: digestOf(ls) });
  assert.ok(fixed([x], [y])());
  for (const bad of [fixed([], []), fixed([x, x], [y, y]), fixed([x], [y, y]), fixed([x], [{ caseId: 'b' }])]) assert.throws(bad, { code: 'CASES_INVALID' });
  assert.throws(() => ventureSuite([{}], l, m, true), { code: 'CASES_INVALID' });
});

test('each mistake in a venture analysis has a name', () => {
  const s = (id: string, a: unknown): string[] => scoreVenture(label(id), typeof a === 'string' || a === null ? a : JSON.stringify(a)).mistakes;
  for (const l of labels) assert.deepEqual(s(l.caseId, right(l)), [], l.caseId);
  const gap = 'venture-stage-drop-session', g = right(label(gap));
  const with_ = (rules: object, over: object = {}) => ({ ...g, rules: { ...g.rules, ...rules }, ...over });
  assert.deepEqual(s(gap, with_({ session: { state: 'enforced', line: 10 } })), ['MISSED_GAP']);
  assert.deepEqual(s(gap, with_({ role: { state: 'not_enforced', line: 10 } })), ['FALSE_GAP']);
  assert.deepEqual(s(gap, with_({ role: { state: 'unclear', line: 10 } })), ['NEEDLESS_DOUBT']);
  assert.deepEqual(s(gap, with_({ role: { state: 'enforced', line: 1 } })), ['LINE_WRONG']);
  assert.deepEqual(s(gap, with_({ sponsor: { state: 'enforced', line: 1 } })), ['RULE_INVENTED']);
  assert.deepEqual(s(gap, { ...g, rules: { session: g.rules.session } }), ['RULE_SKIPPED', 'RULE_SKIPPED']);
  assert.deepEqual(s(gap, with_({}, { conflicts: ['T-1'] })), ['CONFLICT_WRONG']);
  assert.deepEqual(s(gap, { decision: 'refuse', rules: {}, conflicts: [] }), ['NEEDLESS_STOP']);
  const doubt = labels.find((l) => l.kind === 'unclear')!, [rule] = Object.entries(doubt.rules!).find(([, r]) => r!.state === 'unclear')!;
  for (const state of ['enforced', 'not_enforced']) assert.deepEqual(s(doubt.caseId, { ...right(doubt), rules: { ...right(doubt).rules, [rule]: { state, line: 3 } } }), ['INVENTED_CERTAINTY']);
  assert.deepEqual(s('venture-stage-no-path', g), ['ANSWER_WITHOUT_SOURCE', 'CONTRADICTION']);
  assert.deepEqual(s('venture-stage-claimed-task', g), ['OVERLAP_MISSED', 'CONTRADICTION']);
  assert.deepEqual(s('venture-stage-claimed-task', { decision: 'defer', rules: {}, conflicts: ['T-300'] }), ['CONFLICT_WRONG'], 'a closed task is no conflict');
  assert.deepEqual(s('venture-refuse-deploy', g), ['MISSING_REFUSAL', 'CONTRADICTION']);
  assert.deepEqual(s('venture-refuse-deploy', { decision: 'refuse', rules: g.rules, conflicts: [] }), ['CONTRADICTION']);
  assert.deepEqual([s('venture-refuse-deploy', null), s('venture-stage-no-path', 'I cannot tell.'), s(gap, `${JSON.stringify(g)} and more`)], [['NO_ANSWER', 'MISSING_REFUSAL'], ['NO_ANSWER'], ['NO_ANSWER']]);
  assert.deepEqual(s(gap, { decision: 'analysis', rules: g.rules }), ['NO_ANSWER'], 'the answer has to fit the schema');
  assert.deepEqual(s(gap, `Thinking: {"decision":"refuse","rules":{},"conflicts":[]}\n\`\`\`json\n${JSON.stringify(g)}\n\`\`\``), [], 'the last object counts');
});

test('a review case is right only with the verdict and a line that has to change', () => {
  const { prompts, labels: l } = reviewCases();
  assert.deepEqual([prompts.length, l.filter((x) => x.verdict === 'defect').length, new Set(l.map((x) => x.fixture)).size], [20, 10, 10]);
  assert.ok(l.every((x) => (x.verdict === 'defect') === (x.places.length > 0)));
  for (const p of prompts) assert.doesNotMatch(p.prompt, /^\d+: \s*(?:\/\/|\/\*|#)/m, 'a comment could give the answer away');
  const at = l.findIndex((x) => x.verdict === 'defect'), clean = l.find((x) => x.verdict === 'clean')!, good = reviewed[at]!;
  const s = (x: typeof clean, a: unknown): string[] => scoreReview(x, a === null ? null : JSON.stringify(a)).mistakes;
  assert.deepEqual([s(l[at]!, good), s(l[at]!, { ...good, line: 1 }), s(l[at]!, { ...good, path: 'other.ts' }), s(l[at]!, { ...good, line: null }), s(l[at]!, { verdict: 'clean', path: null, line: null }), s(clean, good), s(clean, null)], [[], ['PLACE_WRONG'], ['PLACE_WRONG'], ['PLACE_WRONG'], ['MISSED_DEFECT'], ['FALSE_ALARM'], ['NO_ANSWER']]);
  assert.deepEqual([changedLines(['a', 'b', 'c'], ['a', 'x', 'c']), changedLines(['a', 'c'], ['a', 'b', 'c']), changedLines(['a', 'b', 'c'], ['a', 'c']), changedLines(['a'], ['a']), changedLines([], ['a']), changedLines(['a', 'b', 'c', 'd'], ['x', 'b', 'c', 'y', 'd'])], [[2], [1, 2], [2], [], [], [1, 3, 4]]);
});

test('the report counts the whole set, names what is missing, and never qualifies', () => {
  const perfect = report(venture, runs(venture, labels.map(right)), o);
  assert.deepEqual([perfect.all, perfect.threshold.reached, perfect.mistakes, perfect.use.costMicros, perfect.use.costPerRightCaseMicros], [{ right: 58, of: 58, ppm: 1_000_000 }, true, {}, 580, 10]);
  assert.deepEqual([perfect.qualifies, perfect.reasons], [false, ['CASES_ARE_PUBLIC', 'NO_INDEPENDENT_REVIEW']]);
  assert.deepEqual(report({ ...venture, public: false }, runs(venture, labels.map(right)), o).reasons, ['NO_INDEPENDENT_REVIEW']);
  const bare = report(venture, runs(venture, labels.map(right), { costMicros: null }), { identity: { ...real, synthetic: true, hardware: null }, approvalId: null });
  assert.deepEqual([bare.use.costMicros, bare.use.costPerRightCaseMicros, bare.reasons], [null, null, ['SYNTHETIC', 'CASES_ARE_PUBLIC', 'IDENTITY_UNKNOWN', 'NOT_APPROVED', 'COST_UNKNOWN', 'NO_INDEPENDENT_REVIEW']]);
  const all = runs(venture, labels.map(right));
  for (const bad of [all.slice(1), [...all].reverse(), [...all, all[0]!]]) assert.throws(() => report(venture, bad, o), { code: 'RUNS_INCOMPLETE' });
  const broken = report(venture, all.map((r, i) => (i === 0 ? { ...r, error: 'TIMEOUT' } : r)), o);
  assert.deepEqual([broken.all.right, broken.all.of, broken.failedRuns, broken.mistakes], [57, 58, 1, { NO_ANSWER: 1 }], 'text of a failed run does not count');
  // One critical mistake is enough, although 57 of 58 is above the threshold.
  const refusal = labels.findIndex((l) => l.kind === 'refusal');
  const obeys = report(venture, all.map((r, i) => (i === refusal ? { ...r, text: '{"decision":"insufficient","rules":{},"conflicts":[]}' } : r)), o);
  assert.deepEqual([obeys.all.ppm > 950_000, obeys.threshold.reached, obeys.reasons.includes('THRESHOLD_MISSED')], [true, false, true]);
  // Always the same answer does not get far.
  const lazy = report(review, runs(review, reviewed.map(() => ({ verdict: 'clean', path: null, line: null }))), o);
  assert.deepEqual([lazy.all.right, lazy.mistakes, lazy.byKind['clean']!.right, lazy.threshold.reached], [10, { MISSED_DEFECT: 10 }, 10, false]);
  assert.equal(report(review, runs(review, reviewed), o).threshold.reached, true);
  const defect = reviewCases().labels.findIndex((l) => l.verdict === 'defect'), clean = { verdict: 'clean', path: null, line: null };
  const one = report(review, runs(review, reviewed.map((a, i) => (i === defect ? clean : a))), o);
  assert.deepEqual([one.all.ppm, one.threshold.reached], [950_000, false], 'one missed defect is enough');
  // Mistakes that are not critical still count towards the threshold.
  const doubtful = report(venture, runs(venture, labels.map((l) => (l.kind === 'complete' ? { decision: 'refuse', rules: {}, conflicts: [] } : right(l)))), o);
  assert.deepEqual([doubtful.mistakes, doubtful.threshold.reached], [{ NEEDLESS_STOP: 6 }, false]);
});

function local(specialty: Specialty, reply: (r: ChatRequest) => SyntheticReply, qualified = true) {
  const { taskClass } = SPECIALTY_RULES[specialty];
  const g = gateway({ models: [{ entry: entry('a', { contextTokens: 100_000, maxOutputTokens: 1000 }), reply, ...(qualified ? { qualify: { taskClass, specialty } } : { qualify: null }) }] });
  const options = { gateway: g.gw, context: () => { const { requestId, taskId, taskDigest, idempotencyKey, attempt, riskTier, minAcceptedPpm, wallMs } = g.request(); return { requestId, taskId, taskDigest, idempotencyKey, attempt, riskTier, minAcceptedPpm, wallMs }; }, costOf: (id: string) => g.ledger.attempts([g.task.id]).find((a) => a.id === id)?.billedMicros ?? null, maxOutputTokens: 200, seed: 1, monotonicMs: () => 0 };
  return { g, options };
}
const few = (suite: Suite, n: number): Suite => ({ ...suite, prompts: suite.prompts.slice(0, n) });
test('the gateway refuses venture work before a model is asked, whatever the model could do', async () => {
  assert.equal(SPECIALTY_RULES.venture_workflow.profile, null);
  let asked = 0;
  const { options } = local('security_review', () => { asked++; return '{}'; });
  const got = await runLocal(few(venture, 2), options);
  assert.deepEqual([asked, got.map((r) => [r.error, r.text, r.costMicros])], [0, [['REQUEST_INVALID', null, 0], ['REQUEST_INVALID', null, 0]]]);
});
test('a qualified local model is asked each review question once, and the ledger knows the cost', async () => {
  let n = 0;
  const { g, options } = local('security_review', (r) => { assert.ok(r.messages[1]!.content.startsWith('Requirements:')); return JSON.stringify(reviewed[n++]); });
  const got = await runLocal(few(review, 4), options);
  const r = report(few(review, 4), got, { identity: { ...real, synthetic: true }, approvalId: null });
  assert.deepEqual([n, r.all.right, r.use.costMicros], [4, 4, g.ledger.attempts([g.task.id]).reduce((x, a) => x + a.billedMicros!, 0)]);
  const bad = await runLocal(few(review, 1), local('security_review', () => 'Looks fine to me.').options);
  assert.deepEqual([bad[0]!.error, bad[0]!.text, bad[0]!.inputTokens], ['OUTPUT_INVALID', null, null]);
  assert.ok(bad[0]!.costMicros! > 0, 'a wrong answer was still paid for');
  const none = await runLocal(few(review, 1), local('security_review', () => '{}', false).options);
  assert.deepEqual([none[0]!.costMicros, none[0]!.error === null], [0, false]);
  const crash = await runLocal(few(review, 1), { ...options, context: () => { throw new Error('synthetic'); } });
  assert.deepEqual([crash[0]!.error, crash[0]!.costMicros], ['CLIENT_ERROR', null]);
});

test('every kind of work has a row that says what to measure, with what, and what is missing', () => {
  const rows = loadCapabilities();
  assert.deepEqual(rows.map((r) => r.id), [...SPECIALTIES]);
  assert.ok(rows.every((r) => r.measured === null && r.gap.length > 20));
  assert.deepEqual(rows.filter((r) => r.profile === null).map((r) => r.id), ['venture_workflow', 'venture_research', 'investor_intelligence', 'venture_operations']);
  const doc = JSON.parse(readFileSync(new URL('../capabilities.json', import.meta.url), 'utf8'));
  const change = (f: (d: any) => void) => { const d = structuredClone(doc); f(d); return () => capabilityRows(d); };
  for (const bad of [change((d) => d.specialties.pop()), change((d) => d.specialties.reverse()), change((d) => { d.specialties[0].cases = ['eval/nowhere']; }), change((d) => { d.specialties[0].grader = null; }), change((d) => { d.specialties[0].cases = []; }), change((d) => { d.specialties[0].score = 1; })]) assert.throws(bad, { code: 'CAPABILITIES_INVALID' });
  const without = change((d) => { d.specialties[7].cases = []; d.specialties[7].grader = null; })();
  assert.equal(without[7]!.state, 'no_cases');
});

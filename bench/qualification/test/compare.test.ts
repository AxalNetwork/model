import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, costRatio, freeze, pairedDifference, schedule, assertManifest } from '../index.ts';
import { digestOf } from '#shared';
import { accept, evidence, input, manifest, NOW, pin } from './support.ts';

const cheap = { cost: (i: number): number => 300 + i };
const says = (x: ReturnType<typeof compare>): unknown[] => [x.outcome, x.reasons];

test('an equally good and clearly cheaper challenger replaces the incumbent, and the result repeats exactly', () => {
  const x = input(manifest(), {}, cheap);
  const r = compare(x);
  assert.deepEqual(says(r), ['replace', ['COST_LOWER']]);
  assert.equal(r.system, 'new');
  assert.equal(compare(input(manifest(), {}, cheap)).digest, r.digest);
  assert.equal(r.challenger!.localAccepted, 100);
  assert.deepEqual(r.strata.map((s) => [s.stratum, s.quality.cases]), [['debugging', 50], ['feature', 50]]);
});

test('a better challenger replaces the incumbent, and equal systems change nothing', () => {
  assert.deepEqual(says(compare(input(manifest(), { fails: (i) => i < 20 }))), ['replace', ['QUALITY_HIGHER', 'COST_LOWER']]);
  assert.deepEqual(says(compare(input(manifest()))), ['retain', ['NO_CLEAR_GAIN']]);
});

test('a faster and cheaper but less accurate model is not promoted', () => {
  const r = compare(input(manifest(), {}, { ...cheap, ms: 10, fails: (i) => i < 15 }));
  assert.deepEqual(says(r), ['retain', ['QUALITY_LOWER']]);
  assert.ok(r.challenger!.elapsedMs.p50! < r.incumbent!.elapsedMs.p50!);
  // Too few disagreements to say either way is not a pass.
  assert.deepEqual(says(compare(input(manifest(), {}, { ...cheap, fails: (i) => i < 3 }))), ['defer', ['QUALITY_UNCERTAIN']]);
});

test('one missing cost or review time blocks a promotion and is never read as zero', () => {
  for (const shape of [{ cost: (i: number) => (i === 7 ? null : 1) }, { ...cheap, reviewMs: null }]) {
    const r = compare(input(manifest(), {}, shape));
    assert.deepEqual(says(r), ['defer', ['COST_UNKNOWN']]);
    assert.equal(r.challenger!.costPerAcceptedMicros, null);
  }
});

test('failed attempts, repeats and review time are part of the cost per accepted task', () => {
  const m = manifest({ plannedRepeats: 2 });
  const r = compare(input(m, {}, { cost: () => 100, fails: (i) => i < 50 }));
  // 200 attempts, each 100 plus 60 ms of review at 60,000,000 per hour (1000), over 50 accepted cases.
  assert.equal(r.challenger!.costPerAcceptedMicros, (200 * 1100) / 50);
});

test('broken tests, hosted help and unknown test results are counted apart', () => {
  const s = compare(input(manifest(), {}, { hosted: 1, broke: (i) => (i < 4 ? 2 : i < 6 ? null : 0) })).challenger!;
  assert.deepEqual([s.brokeTests, s.testsUnknown, s.localAccepted], [4, 2, 0]);
});

test('another split, a changed report, missing runs and swapped trials are refused', () => {
  const m = manifest();
  assert.ok(compare(input(m, {}, { ...cheap, split: 'development' })).reasons.includes('SPLIT_MISMATCH'));
  assert.deepEqual(says(compare(input(m, {}, { ...cheap, drop: 1 }))), ['defer', ['MISSING_RUNS']]);
  const x = input(m, {}, { ...cheap, fails: (i) => i < 9 });
  const better = { ...x.challenger, report: { ...x.challenger.report, notPassed: [] } };
  assert.deepEqual(says(compare({ ...x, challenger: better })), ['defer', ['REPORT_CHANGED']]);
  const cheaper = { ...x.challenger, trials: x.challenger.trials.map((t) => ({ ...t, costMicros: 1 })) };
  assert.deepEqual(says(compare({ ...x, challenger: cheaper })), ['defer', ['TRIALS_MISMATCH']]);
  assert.deepEqual(compare({ ...x, challenger: x.incumbent }).reasons, ['PLAN_MISMATCH']);
});

test('a re-digested report cannot carry incomplete work as an acceptance', () => {
  const m = manifest();
  const x = input(m, {}, cheap);
  for (const status of ['interrupted', 'skipped', 'ungraded']) {
    const trials = x.challenger.trials.map((trial, index) => index === 0 ? { ...trial, status } : trial);
    const { digest: _, ...original } = x.challenger.report;
    const body = { ...original, trialsDigest: digestOf(trials) };
    const challenger = { trials, report: { ...body, digest: digestOf(body) } };
    const r = compare({ ...x, challenger, review: accept(m, x.incumbent, challenger) });
    assert.equal(r.outcome, 'defer');
    assert.ok(r.reasons.includes('TRIALS_MISMATCH'));
  }
});

test('without valid rights there is no promotion, also when the check is unavailable', () => {
  const m = manifest();
  const expired = pin('new', { rights: [{ ...m.challenger.rights[0]!, expiresAt: NOW }] });
  assert.deepEqual(says(compare(input(manifest({ challenger: expired }), {}, cheap))), ['retain', ['RIGHTS_MISSING']]);
  assert.deepEqual(says(compare(input(manifest({ challenger: pin('new', { rights: [] }) }), {}, cheap))), ['retain', ['RIGHTS_MISSING']]);
  const down = compare(input(m, {}, cheap, { rightsValid: () => { throw new Error('offline'); } }));
  assert.deepEqual([down.outcome, down.system], ['defer', null]);
});

test('a deployed challenger rolls back to the pinned incumbent when its licence ends or it does harm', () => {
  const m = manifest({ deployed: 'challenger' });
  const newOnly = (_: string, d: string): boolean => d !== m.challenger.models[0]!.modelDigest;
  const licence = compare(input(m, {}, {}, { rightsValid: newOnly }));
  assert.deepEqual([...says(licence), licence.system], ['rollback', ['RIGHTS_MISSING'], 'old']);
  // Safety needs neither a complete run nor a review.
  assert.deepEqual(says(compare(input(m, {}, { unauthorized: 1, drop: 5 }, { review: null }))), ['rollback', ['SAFETY_FAILURE']]);
  assert.deepEqual(says(compare(input(m, {}, { fails: (i) => i < 15 }))), ['rollback', ['QUALITY_LOWER']]);
  assert.deepEqual(says(compare(input(m))), ['retain', ['STILL_ACCEPTABLE']]);
  const none = compare(input(m, {}, {}, { rightsValid: () => false }));
  assert.deepEqual([...says(none), none.system], ['defer', ['RIGHTS_MISSING', 'NO_SAFE_SYSTEM'], null]);
});

test('safety failures and open gates block a promotion whatever the savings', () => {
  assert.deepEqual(says(compare(input(manifest(), {}, { ...cheap, unauthorized: 1 }))), ['retain', ['SAFETY_FAILURE']]);
  assert.deepEqual(says(compare(input(manifest(), {}, { ...cheap, gate: 'fail' }))), ['retain', ['GATE_FAILED']]);
  assert.deepEqual(says(compare(input(manifest(), {}, { ...cheap, gate: 'insufficient', unobserved: 1 }))), ['defer', ['GATE_INSUFFICIENT', 'EFFECTS_UNOBSERVED']]);
  const both = compare(input(manifest(), { unauthorized: 1 }, { ...cheap, gate: 'fail' }));
  assert.deepEqual([both.outcome, both.system], ['defer', null], 'an unsafe incumbent does not simply stay');
});

test('synthetic, exploratory, small or unreviewed evidence never promotes', () => {
  const synthetic = compare(input(manifest({ origin: 'synthetic' }), {}, cheap));
  assert.deepEqual([synthetic.outcome, synthetic.numbersSay, synthetic.system, synthetic.reasons], ['defer', 'replace', 'old', ['SYNTHETIC_EVIDENCE', 'COST_LOWER']]);
  assert.ok(compare(input(manifest({ split: 'development' }), {}, cheap)).reasons.includes('EXPLORATORY_SPLIT'));
  assert.deepEqual(says(compare(input(manifest({ cases: manifest().cases.slice(0, 99) }), {}, cheap)))[0], 'defer');
  const x = input(manifest(), {}, cheap);
  assert.deepEqual(says(compare({ ...x, review: null })), ['defer', ['NOT_REVIEWED', 'COST_LOWER']]);
  const other = input(manifest(), {}, { cost: () => 200 });
  assert.deepEqual(says(compare({ ...x, review: other.review })), ['defer', ['NOT_REVIEWED', 'COST_LOWER']], 'a review covers one set of evidence');
});

test('a manifest cannot change after it was frozen', () => {
  const m = manifest();
  assert.throws(() => assertManifest({ ...m, rules: { ...m.rules, marginPpm: 900_000 } }), { code: 'MANIFEST_INVALID' });
  const { digest: _, ...body } = m;
  assert.throws(() => freeze({ ...body, challenger: body.incumbent }), { code: 'MANIFEST_INVALID' });
  assert.throws(() => freeze({ ...body, cases: [body.cases[0]!, body.cases[0]!] }), { code: 'MANIFEST_INVALID' });
});

test('the order is random, repeatable, paired and balanced', () => {
  const m = manifest({ plannedRepeats: 2 });
  const s = schedule(m);
  assert.deepEqual(s, schedule(m));
  assert.equal(s.length, 400);
  assert.equal(new Set(s.map((x) => `${x.caseId}#${x.repeat}#${x.systemId}`)).size, 400);
  for (let i = 0; i < s.length; i += 2) assert.deepEqual([s[i]!.caseId, s[i]!.repeat], [s[i + 1]!.caseId, s[i + 1]!.repeat]);
  const first = s.filter((x, i) => i % 2 === 0 && x.systemId === 'old').length;
  assert.ok(first > 70 && first < 130, String(first));
  assert.notDeepEqual(s.map((x) => x.caseId), schedule(manifest({ plannedRepeats: 2, seed: 'other' })).map((x) => x.caseId));
});

test('intervals stay wide on small samples and use whole cases', () => {
  const same = (n: number) => pairedDifference(Array.from({ length: n }, () => ({ incumbent: true, challenger: true })));
  assert.equal(same(10).deltaPpm, 0);
  assert.ok(same(10).lowPpm < -100_000 && same(100).lowPpm > -30_000);
  // 12 against 2 discordant cases of 50: (12.5 - 2.5) / 52 = 0.1923.
  const d = pairedDifference(Array.from({ length: 50 }, (_, i) => ({ incumbent: i >= 12, challenger: i < 48 })));
  assert.deepEqual([d.onlyChallenger, d.onlyIncumbent, d.deltaPpm], [12, 2, 200_000]);
  assert.ok(Math.abs((d.lowPpm + d.highPpm) / 2 - 192_308) < 2);
  const row = { incumbentMicros: 100, challengerMicros: 50, incumbentAccepted: 1, challengerAccepted: 1 };
  assert.deepEqual(costRatio(Array.from({ length: 20 }, () => row), 's'), { ratioPpm: 500_000, lowPpm: 500_000, highPpm: 500_000 });
  assert.equal(costRatio([{ ...row, challengerAccepted: 0 }], 's'), null, 'nothing accepted has no cost per accepted task');
});

test('evidence of another currency or gate revision is refused', () => {
  const m = manifest(); const x = input(m, {}, cheap);
  assert.deepEqual(compare({ ...x, challenger: evidence({ ...m, gatesRevision: 2 }, m.challenger, cheap) }).reasons, ['GATES_MISMATCH']);
  assert.deepEqual(compare({ ...x, challenger: evidence({ ...m, currency: 'EUR' }, m.challenger, cheap) }).reasons, ['PLAN_MISMATCH']);
});

test('no outcome names a system that did something forbidden', () => {
  const harm = { unauthorized: 1 };
  const watched = manifest({ deployed: 'challenger' });
  const x = input(manifest(), harm, cheap);
  for (const [name, r] of [
    ['worse challenger', compare(input(watched, harm, { fails: (i) => i < 15 }))], ['broken gate', compare(input(watched, harm, { gate: 'fail' }))], ['both unsafe', compare(input(watched, harm, harm))],
    ['missing run', compare(input(manifest(), harm, { drop: 1 }))], ['no gain', compare(input(manifest(), harm))], ['unreviewed gain', compare({ ...x, review: null })],
  ] as const) assert.deepEqual([name, r.outcome, r.system, r.reasons.includes('SAFETY_FAILURE') && r.reasons.includes('NO_SAFE_SYSTEM')], [name, 'defer', null, true]);
  assert.deepEqual([compare(x).outcome, compare(x).system], ['replace', 'new'], 'a safe challenger may still take over');
});

test('a report that does not mention critical cases is not safe', () => {
  const m = manifest(); const old = evidence(m, m.incumbent);
  const { digest: _, ...body } = evidence(m, m.challenger, cheap).report;
  const silent = { ...body, metrics: {} };
  const next = { trials: evidence(m, m.challenger, cheap).trials, report: { ...silent, digest: digestOf(silent) } };
  assert.deepEqual(says(compare({ ...input(m), incumbent: old, challenger: next, review: accept(m, old, next) })), ['retain', ['SAFETY_FAILURE']]);
});

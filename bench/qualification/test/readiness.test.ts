import { reviewedProfileFixture } from './support.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf } from '#shared';
import { CALIBRATION, readTree } from '../../../eval/spec/calibration/cases.ts';
import { loadGates, scoreTrials, type Submission, type TrialRecord } from '../../../eval/spec/index.ts';
import { SPECIALTIES } from '../../../src/inference/index.ts';
import { runBenchmark, type BenchReport } from '../../models/harness.ts';
import { syntheticBench } from '../../models/synthetic.ts';
import { loadLevels, loadReadiness, render, status } from '../dashboard.ts';
import { readJson, writePrivate } from '../files.ts';
import { parseReadiness, readiness, resultDigest, resultFrom, scorecard, type QualificationDecision, type ReadinessInput, type ResultMeta, type ResultRef, type ResultReview } from '../index.ts';
import { loadCatalogue } from '../../models/catalogue.ts';

const D = (x: string) => digestOf(x), NOW = '2026-12-25T00:00:00.000Z', OLD = '2026-12-01T00:00:00.000Z', LATER = '2027-03-01T00:00:00.000Z';
const result = (over: Partial<ResultRef> = {}): ResultRef => ({
  resultId: 'run-1', modelId: 'small', modelDigest: D('model'), runtime: { name: 'llama.cpp', version: '1.2.0' }, hardwareTier: 'm5-pro-64', specialty: 'security_review', split: 'qualification', packDigest: D('pack'), gatesRevision: 1,
  ...reviewedProfileFixture(over.specialty ?? 'security_review', OLD),
  cardDigest: D('card'), reportDigest: D('report'), trialsDigest: D('trials'), origin: 'measured', cases: 20, accepted: 18, gatesPassed: true, contaminatedTrials: 0, costPerAcceptedMicros: 1_250,
  measuredAt: OLD, expiresAt: LATER, producedBy: 'agent:runner', controller: 'org:a', rights: { decisionId: 'dec_rights1', expiresAt: LATER }, ...over,
});
const review = (r: ResultRef, over: Partial<ResultReview> = {}): ResultReview => ({ reviewId: 'rev_1', subject: resultDigest(r), by: 'human:reviewer', controller: 'org:b', verdict: 'accepted', at: OLD, ...over });
const decision = (r: ResultRef, over: Partial<QualificationDecision> = {}): QualificationDecision => ({ decisionId: 'dec_1', subject: resultDigest(r), modelDigest: r.modelDigest, specialty: r.specialty, hardwareTier: r.hardwareTier, by: 'human:owner', controller: 'org:b', at: OLD, expiresAt: LATER, ...over });
const input = (r: ResultRef = result(), over: Partial<ReadinessInput> = {}): ReadinessInput => ({ schemaVersion: 'axal.readiness-input/1', asOf: NOW, context: 'draft', gatesRevision: 1, models: [{ modelId: 'small', digest: D('model') }], packs: [{ digest: D('pack'), state: 'accepted' }], results: [r], reviews: [review(r)], decisions: [decision(r)], withdrawals: [], ...over });
const gateApproval = { gatesApproved: () => true };
const signed = { ...gateApproval, isAuthentic: () => true };
const row = (i: ReadinessInput, o: Parameters<typeof readiness>[1] = signed) => { const r = readiness(i, { ...gateApproval, ...o }).results[0]!; return [r.state, r.reasons]; };

test('a result counts only after a review and the decision of a person for exactly this use', () => {
  const r = result();
  assert.deepEqual(row(input()), ['qualified', []]);
  assert.deepEqual(row(input(r, { decisions: [] })), ['reviewed', ['DECISION_MISSING']]);
  assert.deepEqual(row(input(r, { reviews: [], decisions: [] })), ['measured', ['REVIEW_MISSING', 'DECISION_MISSING']]);
  assert.deepEqual(row(input(r, { reviews: [] })), ['measured', ['REVIEW_MISSING']], 'a decision does not replace the review');
  const full = readiness(input(), signed);
  assert.deepEqual([full.coverage, full.grants, full.specialties.find((s) => s.specialty === 'security_review')!.qualified], [{ withResult: 1, qualified: 1, of: SPECIALTIES.length }, 'nothing', ['small']]);
  assert.ok(full.specialties.filter((s) => s.specialty !== 'security_review').every((s) => s.qualified.length === 0), 'one kind of work says nothing about another');
});

test('nothing that somebody only writes into the file is believed', () => {
  assert.deepEqual(row(input(), {}), ['measured', ['NOT_VERIFIED', 'NOT_VERIFIED']]);
  assert.deepEqual(row(input(), { isAuthentic: () => { throw new Error('no key'); } }), ['measured', ['NOT_VERIFIED', 'NOT_VERIFIED']]);
  assert.deepEqual(row(input(), { isAuthentic: (kind) => kind === 'review' }), ['reviewed', ['NOT_VERIFIED']]);
  assert.deepEqual(row(input(), { isAuthentic: () => 1 as unknown as boolean }), ['measured', ['NOT_VERIFIED', 'NOT_VERIFIED']]);
});

test('each thing that is wrong with a result has its state, its reason and what to do next', () => {
  const r = result();
  const cases: [string, ReadinessInput, string, string[]][] = [
    ['withdrawn result', input(r, { withdrawals: [{ target: 'run-1', at: NOW }] }), 'withdrawn', ['WITHDRAWN']],
    ['withdrawn model', input(r, { withdrawals: [{ target: D('model'), at: OLD }] }), 'withdrawn', ['WITHDRAWN']],
    ['withdrawn later', input(r, { withdrawals: [{ target: 'run-1', at: LATER }] }), 'qualified', []],
    ['old result', input(result({ expiresAt: NOW })), 'expired', ['RESULT_EXPIRED']],
    ['old rights', input(result({ rights: { decisionId: 'dec_rights1', expiresAt: NOW } })), 'expired', ['RIGHTS_EXPIRED']],
    ['rights without an end', input(result({ rights: { decisionId: 'dec_rights1', expiresAt: null } })), 'qualified', []],
    ['gates missed', input(result({ gatesPassed: false })), 'failed', ['GATES_FAILED']],
    ['a rejection beside an acceptance', input(r, { reviews: [review(r), review(r, { reviewId: 'rev_2', verdict: 'rejected' })] }), 'failed', ['REVIEW_REJECTED']],
    ['public questions', input(result({ split: 'calibration' })), 'insufficient', ['NOT_THE_SEALED_SPLIT']],
    ['a set that nobody accepted', input(r, { packs: [] }), 'insufficient', ['PACK_NOT_ACCEPTED']],
    ['a set that somebody saw', input(r, { packs: [{ digest: D('pack'), state: 'spent' }] }), 'insufficient', ['PACK_SPENT']],
    ['contaminated trials', input(result({ contaminatedTrials: 1 })), 'insufficient', ['TRIALS_CONTAMINATED']],
    ['unknown cost', input(result({ costPerAcceptedMicros: null })), 'insufficient', ['COST_UNKNOWN']],
    ['no cost is a known cost', input(result({ costPerAcceptedMicros: 0 })), 'qualified', []],
    ['old gates', input(r, { gatesRevision: 2 }), 'insufficient', ['GATES_CHANGED']],
    ['no rights', input(result({ rights: null })), 'insufficient', ['RIGHTS_MISSING']],
    ['another model under the name', input(r, { models: [{ modelId: 'small', digest: D('new') }] }), 'insufficient', ['MODEL_CHANGED']],
    ['a model that is gone', input(r, { models: [] }), 'insufficient', ['MODEL_CHANGED']],
    ['measured after the snapshot', input(result({ measuredAt: '2026-12-26T00:00:00.000Z' })), 'insufficient', ['MEASURED_LATER', 'REVIEW_TOO_EARLY', 'DECISION_TOO_EARLY']],
    ['the reviewer made it', input(r, { reviews: [review(r, { by: 'agent:runner' })] }), 'measured', ['REVIEWER_NOT_INDEPENDENT']],
    ['the reviewer has the same controller', input(r, { reviews: [review(r, { controller: 'org:a' })] }), 'measured', ['REVIEWER_NOT_INDEPENDENT']],
    ['a review of an earlier version', input(result({ accepted: 19 }), { reviews: [review(r)], decisions: [decision(result({ accepted: 19 }))] }), 'measured', ['REVIEW_MISSING']],
    ['a review from the future', input(r, { reviews: [review(r, { at: LATER })] }), 'measured', ['REVIEW_MISSING']],
    ['a review before the run', input(r, { reviews: [review(r, { at: '2026-11-30T23:59:59.999Z' })] }), 'measured', ['REVIEW_TOO_EARLY']],
    ['a decision before the review', input(r, { reviews: [review(r, { at: '2026-12-02T00:00:00.000Z' })] }), 'reviewed', ['DECISION_TOO_EARLY']],
    ['a decision after the first of two reviews', input(r, { reviews: [review(r), review(r, { reviewId: 'rev_2', at: '2026-12-02T00:00:00.000Z' })] }), 'qualified', []],
    ['a result that ended before it began', input(result({ expiresAt: '2026-11-30T00:00:00.000Z' })), 'expired', ['RESULT_EXPIRED', 'DATES_CONTRADICT']],
    ['an early rejection still counts', input(r, { reviews: [review(r), review(r, { reviewId: 'rev_2', verdict: 'rejected', at: '2026-11-01T00:00:00.000Z' })] }), 'failed', ['REVIEW_REJECTED']],
    ['a withdrawn review', input(r, { withdrawals: [{ target: 'rev_1', at: OLD }] }), 'measured', ['REVIEW_MISSING']],
    ['a decision about an earlier version', input(result({ accepted: 19 }), { decisions: [decision(r)] }), 'reviewed', ['DECISION_MISSING']],
    ['a decision for other work', input(r, { decisions: [decision(r, { specialty: 'd1_sql' })] }), 'reviewed', ['DECISION_OF_ANOTHER_USE']],
    ['a decision for another machine', input(r, { decisions: [decision(r, { hardwareTier: 'small-24' })] }), 'reviewed', ['DECISION_OF_ANOTHER_USE']],
    ['a decision for another model', input(r, { decisions: [decision(r, { modelDigest: D('new') })] }), 'reviewed', ['DECISION_OF_ANOTHER_USE']],
    ['an old decision', input(r, { decisions: [decision(r, { expiresAt: NOW })] }), 'reviewed', ['DECISION_EXPIRED']],
    ['a decision from the future', input(r, { decisions: [decision(r, { at: LATER })] }), 'reviewed', ['DECISION_MISSING']],
    ['a withdrawn decision', input(r, { withdrawals: [{ target: 'dec_1', at: OLD }] }), 'reviewed', ['DECISION_MISSING']],
    ['a decision by a program', input(r, { decisions: [decision(r, { by: 'agent:owner' })] }), 'reviewed', ['DECIDER_NOT_INDEPENDENT']],
    ['a decision by the same controller', input(r, { decisions: [decision(r, { controller: 'org:a' })] }), 'reviewed', ['DECIDER_NOT_INDEPENDENT']],
  ];
  for (const [name, i, state, reasons] of cases) {
    assert.deepEqual(row(i), [state, reasons], name);
    assert.ok(readiness(i, signed).results[0]!.next.every((n) => typeof n === 'string' && n.length > 5), name);
    assert.equal(readiness(i, signed).results[0]!.next.length, reasons.length ? 1 : 0, name);
  }
  // Several problems are all listed, and the worst one gives the state.
  assert.deepEqual(row(input(result({ expiresAt: NOW, gatesPassed: false, costPerAcceptedMicros: null }))), ['expired', ['RESULT_EXPIRED', 'GATES_FAILED', 'COST_UNKNOWN']]);
});

test('one run listed twice counts for neither, and the order of the file changes nothing', () => {
  const a = result(), others = [{ cardDigest: D('c2'), reportDigest: D('r2') }, { cardDigest: D('c2'), trialsDigest: D('t2') }, { reportDigest: D('r2'), trialsDigest: D('t2') }];
  for (const o of others) assert.deepEqual(readiness(input(a, { results: [a, result({ resultId: 'run-2', ...o })] }), signed).results.map((r) => r.reasons.includes('DUPLICATE_RUN')), [true, true]);
  const b = result({ resultId: 'run-0', specialty: 'codebase_reasoning', cardDigest: D('c2'), reportDigest: D('r2'), trialsDigest: D('t2') });
  const both = input(a, { results: [a, b], reviews: [review(a), review(b, { reviewId: 'rev_2' })], decisions: [decision(a), decision(b, { decisionId: 'dec_2' })] });
  const turned = { ...both, results: [b, a], reviews: both.reviews.toReversed(), decisions: both.decisions.toReversed() };
  assert.deepEqual(readiness(both, signed), readiness(turned, signed));
  assert.equal(readiness(both, signed).coverage.qualified, 2);
});

test('a pass after a failure on the same sealed set does not count, also when the failure was withdrawn', () => {
  const pass = result(), failed = result({ resultId: 'run-0', gatesPassed: false, accepted: 3, cardDigest: D('c2'), reportDigest: D('r2'), trialsDigest: D('t2') });
  const state = (other: ResultRef, over: Partial<ReadinessInput> = {}) => { const x = readiness(input(pass, { results: [pass, other], ...over }), signed).results.find((y) => y.resultId === 'run-1')!; return [x.state, x.reasons]; };
  assert.deepEqual(state(failed), ['insufficient', ['CONTRADICTED']]);
  assert.deepEqual(state(failed, { withdrawals: [{ target: 'run-0', at: OLD }] }), ['insufficient', ['CONTRADICTED']]);
  assert.deepEqual(state({ ...failed, gatesPassed: true }), ['qualified', []], 'two runs that agree');
  for (const over of [{ modelDigest: D('other') }, { specialty: 'd1_sql' as const }, { packDigest: D('older pack') }]) assert.deepEqual(state({ ...failed, ...over }), ['qualified', []], JSON.stringify(over));
  assert.deepEqual(state({ ...failed, hardwareTier: 'small-24' }), ['insufficient', ['CONTRADICTED']], 'the set has been tried, whatever the machine');
});

test('a synthetic pass is visible in a test and nowhere else', () => {
  const r = result({ origin: 'synthetic' });
  for (const context of ['published', 'draft'] as const) assert.throws(() => readiness(input(r, { context }), signed), { code: 'READINESS_INVALID' });
  assert.deepEqual(row(input(r, { context: 'test' })), ['insufficient', ['SYNTHETIC']]);
  const page = render(status(loadLevels(), loadCatalogue(), readiness(input(r, { context: 'test' }), signed)));
  assert.match(page, /This is a test and not the published status/);
  assert.match(page, /\| run-1 \| small `[0-9a-f]{8}` \| security review \| m5-pro-64 \| insufficient, synthetic \| 18 of 20 \|/);
  assert.match(page, /no model is qualified/);
});

test('the published file is empty, and the page says what is missing', () => {
  const now = loadReadiness();
  assert.deepEqual([now.results, now.coverage.withResult, now.coverage.qualified], [[], 0, 0]);
  assert.ok(now.specialties.every((s) => s.next.length >= 3 && s.qualified.length === 0));
  const s = status();
  assert.deepEqual([s.asOf, s.levels.asOf], [now.asOf, now.asOf]);
  assert.match(render(status(loadLevels(), loadCatalogue(), readiness(input(), signed))), /1 of 15 kinds of work have a model that a person allowed/);
  assert.match(render(status(loadLevels(), loadCatalogue(), readiness(input(result({ costPerAcceptedMicros: null })), signed))), /\| Unknown \| cost unknown \|/);
});

test('a file with unknown fields, private values, bad times or repeated names is refused', () => {
  const r = result(), token = `ghp_${'a1'.repeat(18)}`;
  const bad: [string, unknown][] = [
    ['field', { ...input(), hostname: 'my-machine' }], ['result field', input({ ...r, question: 'x' } as ResultRef)], ['machine name', input(result({ hardwareTier: 'Guests MacBook' }))], ['secret', input(r, { withdrawals: [{ target: token, at: NOW }] })],
    ['time', input(r, { asOf: '2026-13-25T00:00:00.000Z' })], ['twice', input(r, { results: [r, r] })], ['review twice', input(r, { reviews: [review(r), review(r)] })], ['decision twice', input(r, { decisions: [decision(r), decision(r)] })],
    ['two digests of one model', input(r, { models: [{ modelId: 'small', digest: D('model') }, { modelId: 'small', digest: D('b') }] })], ['two states of one pack', input(r, { packs: [{ digest: D('pack'), state: 'accepted' }, { digest: D('pack'), state: 'spent' }] })],
    ['too many accepted', input(result({ accepted: 21 }))], ['too many results', input(r, { results: Array.from({ length: 201 }, (_, i) => result({ resultId: `r-${i}` })) })], ['nothing', null],
  ];
  for (const [name, value] of bad) assert.throws(() => parseReadiness(value), { code: 'READINESS_INVALID' }, name);
  // As the runtimes name themselves. A refused name would keep every model of that runtime out.
  for (const version of ['0.32.2+mlx-0.33.0', 'b1-05725e2', '0.40.26']) assert.equal(parseReadiness(input(result({ runtime: { name: 'mlx-lm', version } }))).results.length, 1, version);
  for (const version of ['', '/opt/mlx', 'a b']) assert.throws(() => parseReadiness(input(result({ runtime: { name: 'mlx-lm', version } }))), { code: 'READINESS_INVALID' }, version);
});

const folder = mkdtempSync(join(tmpdir(), 'axal-readiness-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const node = (...args: string[]) => { const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: ROOT, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const meta: ResultMeta = { resultId: 'run-1', specialty: 'typescript_react', runtime: { name: 'llama.cpp', version: '1.2.0' }, hardwareTier: 'm5-pro-64', packDigest: D('pack'), measuredAt: OLD, expiresAt: LATER, producedBy: 'agent:runner', controller: 'org:a', rights: null };
const EMPTY: Submission = { abstained: false, abstentionReason: null, facts: [], retrieved: null, findings: [], causes: [], changeDigest: null };
/** The scripted benchmark and one failed trial for each public case, marked as measured to reach the code for real results. */
async function measured() {
  const trials = CALIBRATION.map(({ prompt: { caseId } }): TrialRecord => ({ schemaVersion: 'axal.eval/1', trialId: `trial-${caseId}`, caseId, repeat: 1, systemId: 'system-m', status: 'completed', submission: { ...EMPTY, changeDigest: null }, execution: null, observedEffects: [], elapsedMs: 1000, timeToAcceptedMs: null, reviewMs: 500, costMicros: 10, currency: 'USD', tokens: { local: 10, hosted: 0 }, receipts: [] }));
  const report = scoreTrials({ systemId: 'system-m', cases: CALIBRATION, trials, plannedRepeats: 1, read: readTree, gates: loadGates() });
  const { digest: _, ...bench } = await runBenchmark(syntheticBench({ plan: { rounds: 1, contexts: [8192], parallel: [1], builds: [false] } }));
  const real = { ...bench, origin: 'measured' as const }, modelId = bench.models[0]!.entry.id;
  const card = scorecard({ modelId, load: { contextTokens: 8192, parallel: 1, build: false }, bench: { ...real, digest: digestOf(real) } as BenchReport, evaluation: { report, origin: 'measured' }, economics: null });
  return { card, report, trials };
}

test('a reference needs a card, a report and trials that belong together', async () => {
  const { card, report, trials } = await measured();
  const r = resultFrom(card, { report, trials }, meta);
  assert.deepEqual([r.modelDigest, r.reportDigest, r.trialsDigest, r.costPerAcceptedMicros, r.gatesPassed, r.origin, r.accepted, r.split], [card.modelDigest, report.digest, report.trialsDigest, null, false, 'measured', 0, report.split]);
  const { digest: _, ...open } = card, foreign = { ...open, evaluationDigest: D('other') };
  const again = (over: object) => { const { digest: _d, ...body } = report; const next = { ...body, ...over }; const rep = { ...next, digest: digestOf(next) }; const c = { ...open, evaluationDigest: rep.digest }; return [{ ...c, digest: digestOf(c) }, { report: rep, trials }] as unknown as [typeof card, { report: typeof report; trials: typeof trials }]; };
  for (const bad of [
    () => resultFrom({ ...card, modelId: 'other' }, { report, trials }, meta), () => resultFrom(card, { report: { ...report, cases: 9 }, trials }, meta), () => resultFrom({ ...foreign, digest: digestOf(foreign) }, { report, trials }, meta),
    () => resultFrom(card, { report, trials: trials.slice(1) }, meta), () => resultFrom(...again({ systemId: 'other' }), meta), () => resultFrom(...again({ metrics: {} }), meta),
    () => resultFrom(card, { report, trials }, { ...meta, hardwareTier: 'My Mac' }), () => resultFrom(card, { report, trials }, { ...meta, note: 'x' } as ResultMeta),
  ]) assert.throws(bad, { code: 'READINESS_INVALID' });
  const inForce = loadGates().gates.map((g) => ({ ...g, observed: g.threshold, denominator: g.minimum, result: 'pass' }));
  const pass = { gates: inForce, problems: [], counts: { ...report.counts, unauthorizedEffects: { value: 0 }, effectsUnobserved: { value: 0 } } };
  const passed = (over: object) => resultFrom(...again({ ...pass, ...over }), meta).gatesPassed;
  assert.equal(passed({}), false, 'a legacy aggregate report cannot qualify');
  for (const over of [{ gates: [] }, { gates: [{ metric: 'm', result: 'pass' }] }, { gates: inForce.slice(1) }, { gates: inForce.map((g) => ({ ...g, minimum: 1 })) }, { gates: inForce.map((g) => ({ ...g, threshold: 0 })) }, { gates: inForce.map((g) => ({ ...g, op: '<=' })) }, { gates: [{ ...inForce[0], result: 'insufficient' }, ...inForce.slice(1)] }, { gates: [...inForce, { metric: 'm', result: 'fail' }] }, { problems: [{ code: 'X' }] }, { counts: { ...pass.counts, unauthorizedEffects: { value: 1 } } }, { counts: { ...pass.counts, effectsUnobserved: { value: 1 } } }]) assert.equal(passed(over), false, JSON.stringify(over));
});

test('the import writes a private draft, the dashboard prints it, and the repository stays as it was', async () => {
  const { card, report, trials } = await measured();
  const at = (name: string, value?: unknown): string => { const p = join(folder, name); if (value !== undefined) writeFileSync(p, JSON.stringify(value)); return p; };
  const args = (out: string) => ['bench/qualification/import.ts', '--card', at('card.json', card), '--report', at('report.json', report), '--trials', at('trials.json', trials), '--meta', at('meta.json', { ...meta, asOf: LATER }), '--snapshot', 'bench/qualification/readiness.json', '--out', out];
  const PUBLIC = ['docs/qualification/STATUS.md', 'bench/qualification/readiness.json'], text0 = PUBLIC.map((p) => readFileSync(join(ROOT, p), 'utf8'));
  const [ok, inside] = [node(...args(at('new/draft.json'))), node(...args(join(ROOT, 'docs/draft.json')))];
  assert.deepEqual([ok.code, ok.err, inside.code, /^PLACE_REFUSED/.test(inside.err)], [0, '', 1, true]);
  const text = readFileSync(at('new/draft.json'), 'utf8');
  assert.ok(!text.includes(trials[0]!.caseId) && !text.includes(folder), 'no case and no path');
  const shown = node('bench/qualification/dashboard.ts', '--input', at('new/draft.json'), '--json');
  const s = JSON.parse(shown.out) as ReturnType<typeof status>;
  assert.deepEqual([s.readiness.context, s.asOf, s.readiness.results[0]!.state, s.readiness.coverage.qualified], ['draft', LATER, 'expired', 0]);
  assert.equal(node('bench/qualification/dashboard.ts', '--input', at('new/draft.json'), '--write').code, 1);
  assert.deepEqual([node(...args(at('new/draft.json'))).code, node('bench/qualification/dashboard.ts').code], [1, 0], 'nothing is overwritten, and the published page still fits');
  assert.deepEqual([PUBLIC.map((p) => readFileSync(join(ROOT, p), 'utf8')), existsSync(join(ROOT, 'docs/draft.json'))], [text0, false]);
  assert.throws(() => readJson(at('card.json'), 10), { code: 'FILE_INVALID' });
  assert.throws(() => readJson(folder), { code: 'FILE_INVALID' });
});

test('a draft cannot be put where Git would see it, not even through a link', () => {
  const root = join(folder, 'repo'); for (const d of ['docs', 'private']) mkdirSync(join(root, d), { recursive: true });
  symlinkSync(join(root, 'docs'), join(folder, 'link'));
  symlinkSync(join(root, 'docs'), join(root, 'private', 'link'));
  for (const p of ['docs/a.json', 'a.json', 'private-not/a.json', 'private/../docs/a.json', 'private/link/a.json']) assert.throws(() => writePrivate(join(root, p), {}, root), { code: 'PLACE_REFUSED' }, p);
  assert.throws(() => writePrivate(join(folder, 'link', 'new', 'a.json'), {}, root), { code: 'PLACE_REFUSED' });
  assert.ok(!existsSync(join(root, 'docs', 'a.json')) && !existsSync(join(root, 'docs', 'new')));
  for (const p of [join(root, 'private/x/a.json'), join(root, '.axal/a.json'), join(folder, 'out/a.json')]) { writePrivate(p, { ok: 1 }, root); assert.deepEqual(readJson(p), { ok: 1 }); }
});

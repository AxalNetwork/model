import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { digestOf } from '#shared';
import { readTree } from '../../../eval/spec/calibration/cases.ts';
import { gradeCandidate } from '../../../eval/specialty/index.ts';
import { PACK, RIGHT, setup, THREE } from '../../../eval/specialty/test/candidate.support.ts';
import type { SyntheticReply } from '../../../src/inference/index.ts';
import { runBenchmark, type BenchReport } from '../../models/harness.ts';
import { syntheticBench } from '../../models/synthetic.ts';
import { readJson } from '../files.ts';
import { addToSnapshot, bundle, readiness, writeBundle, type BundleInput, type ReadinessInput } from '../index.ts';

const folder = mkdtempSync(join(tmpdir(), 'axal-bundle-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const EMPTY = JSON.parse(readFileSync(new URL('../readiness.json', import.meta.url), 'utf8')) as ReadinessInput;
const meta: BundleInput['meta'] = { resultId: 'run-1', hardwareTier: 'synthetic-machine', packDigest: digestOf('pack'), expiresAt: '2027-01-15T00:00:00.000Z', producedBy: 'agent:runner', controller: 'org:a' };

/** The scripted benchmark, told about the scripted candidate. The speed is invented, as everything here. */
async function made(replies: readonly SyntheticReply[] = THREE) {
  const h = setup(replies); const { run, approval } = await h.run();
  const grade = gradeCandidate(run, PACK, readTree, h.host(approval));
  const { digest: _, ...raw } = await runBenchmark(syntheticBench({ plan: { rounds: 1, contexts: [8192], parallel: [1], builds: [false] } }));
  const own = JSON.parse(JSON.stringify(raw).replaceAll(`"${raw.models[0]!.entry.id}"`, `"${run.model.entry.id}"`)) as typeof raw;
  const body = { ...own, hardwareProfile: run.hardwareProfile, models: own.models.slice(0, 1).map((m) => ({ ...m, entry: run.model.entry, digest: run.model.digest })) };
  const bench = { ...body, digest: digestOf(body) } as BenchReport;
  const input: BundleInput = { run, grade, bench, benchUnconfirmed: null, load: { contextTokens: 8192, parallel: 1, build: false }, reviewMicros: 30, meta };
  return { h, input };
}

test('a graded run becomes a private result that qualifies nothing', async () => {
  const { h, input } = await made();
  const b = bundle(input, h.w.clock);
  assert.deepEqual([b.result.cases, b.result.accepted, b.result.origin, b.result.gatesPassed, b.result.costPerAcceptedMicros, b.result.trialsDigest], [3, 1, 'synthetic', false, null, digestOf(input.run.trials)]);
  assert.deepEqual([b.card.origin, b.card.evaluationDigest], ['synthetic', input.grade.report.digest]);
  const cost = b.card.measures.find((m) => m.source === 'ledger' && m.value === null)!;
  assert.match(JSON.stringify(cost), /TRIAL_COST_UNKNOWN/, 'the card says why the cost is missing');
  const snap = addToSnapshot(b, EMPTY); const s = readiness(snap);
  assert.deepEqual([snap.context, s.coverage.qualified, s.results[0]!.accepted, s.results[0]!.cases], ['test', 0, 1, 3]);
  writeBundle(b, join(folder, 'out'));
  assert.deepEqual(readJson(join(folder, 'out', 'trials.json')), JSON.parse(JSON.stringify(input.run.trials)));
  assert.throws(() => writeBundle(b, join(folder, 'out')), { code: 'PLACE_REFUSED' }, 'an earlier result is not overwritten');
  assert.throws(() => writeBundle(b, new URL('../../../docs/bundle', import.meta.url).pathname), { code: 'PLACE_REFUSED' });
  writeFileSync(join(folder, 'snapshot.json'), JSON.stringify(snap));
  assert.ok(!readFileSync(join(folder, 'snapshot.json'), 'utf8').includes(PACK[0]!.prompt.caseId), 'the snapshot names no case');
});

test('the cost of a right answer has every trial and the review in it', async () => {
  const all = await made([RIGHT, 'no answer', RIGHT]);
  const { run, grade } = all.input; const right = grade.report.metrics['passRate']!.numerator;
  assert.deepEqual([right, run.trials.every((t) => t.costMicros !== null)], [1, true]);
  assert.equal(bundle(all.input, all.h.w.clock).result.costPerAcceptedMicros, run.trials.reduce((n, t) => n + t.costMicros!, 0) + 30);
  assert.equal(bundle({ ...all.input, reviewMicros: null }, all.h.w.clock).result.costPerAcceptedMicros, null);
  const none = await made(['no answer']);
  assert.deepEqual([bundle(none.input, none.h.w.clock).result.accepted, bundle(none.input, none.h.w.clock).result.costPerAcceptedMicros], [0, null]);
});

test('parts that do not belong together make no result', async () => {
  const { h, input } = await made(); const { grade, bench, run } = input;
  const refuse = (code: string, over: Partial<BundleInput>): void => { assert.throws(() => bundle({ ...input, ...over }, h.w.clock), { code }); };
  refuse('BUNDLE_INVALID', { grade: { ...grade, runDigest: digestOf('x') } });
  refuse('NOT_IN_LEDGER', { grade: { ...grade, unconfirmed: ['NOT_IN_LEDGER'] } });
  refuse('RUNS_INCOMPLETE', { grade: { ...grade, rows: 2 } });
  refuse('RUNS_INCOMPLETE', { grade: { ...grade, rows: 2, planned: 2 } });
  refuse('MODEL_MISMATCH', { bench: { ...bench, hardwareProfile: 'other' } });
  refuse('MODEL_MISMATCH', { bench: { ...bench, origin: 'measured' } as BenchReport });
  refuse('MODEL_MISMATCH', { bench: { ...bench, models: [] } });
  // The same parts, called measured: the benchmark needs the word of the host, and a scripted one never has it.
  const real = { ...run, origin: 'measured' as const }, body = (({ digest: _, ...x }) => ({ ...x, origin: 'measured' as const, authorization: 'verified' as const }))(bench), signed = { ...body, digest: digestOf(body) } as BenchReport;
  for (const over of [{ benchUnconfirmed: null }, { benchUnconfirmed: ['NOT_IN_LEDGER'] }, { benchUnconfirmed: [], bench: { ...signed, authorization: 'operator_statement' } as BenchReport }]) refuse('AUTHORIZATION_NOT_VERIFIED', { run: real, bench: signed, ...over });
  assert.equal(bundle({ ...input, run: real, bench: signed, benchUnconfirmed: [] }, h.w.clock).result.origin, 'measured');
  refuse('READINESS_INVALID', { run: { ...run, trials: run.trials.slice(1) } });
  refuse('READINESS_INVALID', { meta: { ...meta, hardwareTier: 'My Mac' } });
});

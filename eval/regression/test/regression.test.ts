import assert from 'node:assert/strict';
import test from 'node:test';
import { AxalError, digestOf } from '#shared';
import { compare, financialKillMatrix, loadBudgets, observeDependencies, random, ratioInterval, runSuite, NOW, WORKLOADS, type Measurement, type Workload } from '../index.ts';
import { ORACLE, WORKED, expectedTotals, grid } from '../financial/oracle.ts';
import { MUTANTS, UNCOVERED } from '../financial/mutants.ts';
import { REFERENCE } from '../financial/subject.ts';
import { LOCKS, SNAPSHOT } from '../workloads/dependencies.ts';
import { ACCESS, observeAuthorization } from '../workloads/services.ts';
import { ASKERS, observeRetrieval, RECORDED_REFUSALS } from '../workloads/engine.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ENV = digestOf('test environment');
const budgets = loadBudgets();
const only = (area: string) => ({ ...budgets, budgets: budgets.budgets.filter((b) => b.area === area) });
const timing = { ...budgets, budgets: budgets.budgets.filter((b) => b.kind === 'timed') };
/** Noise with a fixed seed: 100 ms, +/- `noise`, scaled. */
const samples = (seed: number, scale = 1, noise = 0.1, n = 20): number[] => { const next = random(seed); return Array.from({ length: n }, () => 100 * scale * (1 + noise * (2 * next() - 1))); };
const timed = (name: string, cold: number[], warm = cold, failures = 0): Measurement => ({ subject: digestOf(name), environment: ENV, exact: {}, timed: [{ metric: 'typescript.check_ms', condition: 'cold', samplesMs: cold, failures }, { metric: 'typescript.check_ms', condition: 'warm', samplesMs: warm, failures }] });

test('every seeded defect is noticed by the metric that names it, and no control is', async () => {
  const receipt = await runSuite(ENV);
  assert.deepEqual(receipt.defects.survived, []);
  assert.deepEqual(receipt.controls.falsePositives, []);
  assert.equal(receipt.defects.criticalBlocked, receipt.defects.critical);
  assert.ok(receipt.defects.critical >= 36 && receipt.defects.seeded >= 58, 'the number of seeded defects may only grow');
  assert.equal(receipt.verdict, 'pass');
  assert.equal((await runSuite(ENV)).digest, receipt.digest, 'exact measurements repeat');
  const areas = new Set(budgets.budgets.filter((b) => b.kind === 'exact' && b.area !== 'typescript_build').map((b) => b.metric.split('.')[0]));
  assert.deepEqual(new Set(WORKLOADS.map((w) => w.id)), areas, 'each area has a workload');
});

test('a survivor or a false alarm fails the suite', async () => {
  const base = WORKLOADS.find((w) => w.id === 'authorization')!;
  const blind: Workload = { ...base, variants: base.variants.map((v) => (v.id.endsWith('acceptsExpired') ? { ...v, observe: base.baseline } : v)) };
  const missed = await runSuite(ENV, { workloads: [blind] });
  assert.equal(missed.verdict, 'fail');
  assert.deepEqual(missed.defects.survived, ['authorization/acceptsExpired']);
  const noisy: Workload = { ...base, variants: base.variants.map((v) => (v.kind === 'control' ? { ...v, observe: () => observeAuthorization(ACCESS.refusesMembers) } : v)) };
  assert.deepEqual((await runSuite(ENV, { workloads: [noisy] })).controls.falsePositives, ['authorization/control']);
});

test('a known slowdown is over budget and a noisy control is not', () => {
  const base = timed('base', samples(1));
  assert.equal(compare(base, timed('same', samples(2)), timing).verdict, 'pass');
  const slow = compare(base, timed('slow', samples(3, 1.6)), timing);
  assert.ok(slow.deltas.every((d) => d.status === 'over_budget' && d.interval![0] > 1.25));
  assert.equal(slow.verdict, 'review', 'a medium budget asks for a person');
  const wide = compare(base, timed('wide', samples(4, 1.3, 0.6)), timing);
  assert.ok(wide.deltas.some((d) => d.status === 'inconclusive'));
  assert.notEqual(wide.verdict, 'pass');
});

test('false alarms on identical noisy samples stay rare', () => {
  let alarms = 0;
  for (let i = 0; i < 100; i++) if (compare(timed('a', samples(1000 + i, 1, 0.3)), timed('b', samples(5000 + i, 1, 0.3)), timing).deltas.some((d) => d.status === 'over_budget')) alarms++;
  assert.equal(alarms, 0);
});

test('one slow run moves p95 but not the decision', () => {
  const spiked = samples(6); spiked[3] = 5000;
  const d = compare(timed('base', samples(5)), timed('spike', spiked), timing).deltas[0]!;
  assert.equal(d.status, 'within_budget');
  assert.ok(d.candidate!.spread < 20);
  assert.deepEqual(ratioInterval(samples(5), spiked), ratioInterval(samples(5), spiked), 'the interval repeats');
});

test('missing samples, failed runs and missing or foreign baselines are unavailable', () => {
  const base = timed('base', samples(1));
  const status = (b: Measurement | null, c: Measurement) => { const r = compare(b, c, timing); return [r.verdict, ...new Set(r.deltas.map((d) => d.status))]; };
  const open = ['unavailable', 'unavailable'];
  assert.deepEqual(status(base, timed('short', samples(2).slice(1))), open);
  assert.deepEqual(status(timed('short', samples(2).slice(1)), base), open);
  assert.deepEqual(status(base, timed('failed', samples(2), samples(2), 1)), open);
  assert.deepEqual(status(null, base), open);
  assert.deepEqual(status({ ...base, environment: digestOf('another machine') }, base), open);
  assert.deepEqual(status(base, { ...base, timed: [] }), open);
});

test('a missing baseline does not hide a broken ceiling', () => {
  const bad: Measurement = { subject: digestOf('bad'), environment: ENV, exact: { 'authorization.wrongly_allowed': 1, 'authorization.wrongly_refused': 0 }, timed: [] };
  assert.equal(compare(null, bad, only('authorization')).verdict, 'block');
  assert.equal(compare(null, { ...bad, exact: { 'authorization.wrongly_allowed': 0, 'authorization.wrongly_refused': 0 } }, only('authorization')).verdict, 'unavailable');
});

test('a metric without a declared budget is refused', () => {
  assert.throws(() => compare(null, { subject: ENV, environment: ENV, exact: { 'new.metric': 1 }, timed: [] }, budgets), (e) => e instanceof AxalError && e.code === 'NO_BUDGET');
});

test('stale, future or missing advisory data is unavailable, never clean', () => {
  const at = (takenAt: string | null) => {
    const exact = observeDependencies(LOCKS.baseline, LOCKS.control, takenAt ? { ...SNAPSHOT, takenAt } : null, NOW);
    return compare({ subject: ENV, environment: ENV, exact: observeDependencies(LOCKS.baseline, LOCKS.baseline, SNAPSHOT, NOW), timed: [] }, { subject: ENV, environment: ENV, exact, timed: [] }, only('dependencies')).verdict;
  };
  assert.equal(at('2026-12-23T00:00:00.000Z'), 'pass');
  assert.equal(at('2026-12-01T00:00:00.000Z'), 'unavailable');
  assert.equal(at('2026-12-30T00:00:00.000Z'), 'unavailable');
  assert.equal(at(null), 'unavailable');
});

test('invalid grants block', () => {
  for (const code of [ACCESS.acceptsExpired, ACCESS.crossProject]) assert.ok(observeAuthorization(code)['authorization.wrongly_allowed']! > 0);
  assert.equal(observeAuthorization(ACCESS.control)['authorization.wrongly_allowed'], 0);
});

test('the two methods of calculating money agree with each other and with hand-worked amounts', () => {
  for (const w of WORKED) { assert.deepEqual(expectedTotals(w.invoice), w.expected, w.name); assert.deepEqual(REFERENCE.totals(REFERENCE, w.invoice), w.expected, w.name); }
  assert.equal([...grid()].length, 336);
});

test('weakening any part of the financial oracle lets a defect survive', () => {
  assert.ok(financialKillMatrix().every((r) => r.killed));
  const survivors = (part: Partial<typeof ORACLE>) => financialKillMatrix({ ...ORACLE, ...part }).filter((r) => !r.killed).map((r) => r.id);
  assert.ok(survivors({ worked: false, grid: false }).length >= 7);
  assert.deepEqual(survivors({ crashes: false }), ['pays-again-on-replay', 'new-key-for-each-attempt', 'records-before-paying']);
  assert.deepEqual(survivors({ unknowns: false }), ['treats-unknown-as-unpaid', 'treats-unknown-as-paid']);
  assert.deepEqual(survivors({ readers: false }), ['renames-a-column', 'requires-a-new-column']);
  assert.ok(MUTANTS.length >= 14);
  assert.ok(UNCOVERED.length > 0, 'uncovered behaviour is published');
});

test('the TypeScript worker measures a real program and its type explosion', () => {
  const run = (variant: string) => JSON.parse(spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('../workloads/typecheck.ts', import.meta.url)), variant, '0', '1', fileURLToPath(new URL('../../../node_modules/typescript/lib', import.meta.url))], { encoding: 'utf8' }).stdout) as Record<string, number>;
  const exact = (r: Record<string, number>): Measurement => ({ subject: ENV, environment: ENV, exact: { 'typescript.errors': r['errors']!, 'typescript.instantiations': r['instantiations']! }, timed: [] });
  const file = { ...budgets, budgets: only('typescript_build').budgets.filter((b) => b.kind === 'exact') };
  const base = exact(run('baseline'));
  assert.equal(compare(base, exact(run('control')), file).verdict, 'pass');
  assert.equal(compare(base, exact(run('typeExplosion')), file).verdict, 'review');
});

test('the one accepted refusal is not needed today, and it names a single question', async () => {
  assert.deepEqual(RECORDED_REFUSALS, ['a15']);
  const seen = await observeRetrieval(ASKERS.baseline);
  assert.deepEqual([seen['retrieval.recorded_refusals'], seen['retrieval.questions_missed']], [0, 0], 'a15 is refused again: that is a step back, also if its budget still holds');
});

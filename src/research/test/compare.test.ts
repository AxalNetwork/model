import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError } from '#shared';
import { compare, signTest, type Arm, type Gate, type Pair } from '../index.ts';
import { GATE, simulate, TASKS, taskCases } from './simulate.ts';
import { BUDGET } from './support.ts';

const arm = (over: Partial<Arm> = {}): Arm => ({ asked: 4, disputes: 0, disputesFound: 0, disputesWrong: 0, repeatedEvidence: 0, supported: 3, right: ['a', 'b', 'c', 'd'].slice(0, over.supported ?? 3), readers: 1, attempts: 1, failed: 0, timedOut: 0, exhausted: 0, cancelled: 0, distinctEvidence: 3, duplicates: 0, reported: 3, reviewMs: 1000, wallMs: 1000, costMicros: 100, cancelledCostMicros: 0, tokens: 100, staleClaims: 0, unauthorizedReads: 0, overrun: false, unresolvedCharges: 0, ...over });
const pairs = (n: number, two: (i: number) => Partial<Arm> = () => ({ wallMs: 500 }), one: Partial<Arm> = {}): Pair[] => Array.from({ length: n }, (_, i) => ({ task: `t${i}`, budget: { one: BUDGET, several: BUDGET }, one: arm(one), several: arm(two(i)) }));
const blockers = (p: Pair[], gate: Gate = GATE) => compare(p, gate, 'measured').blockers;

test('a second reader needs enough measured tasks, equal quality, the declared gain and no incident', () => {
  assert.deepEqual(blockers(pairs(30)), []);
  assert.equal(compare(pairs(30), GATE, 'measured').decision, 'enable_several');
  assert.equal(compare(pairs(30), GATE, 'simulated').decision, 'keep_one');
  assert.deepEqual(blockers(pairs(29)), ['too_few_tasks']);
  assert.deepEqual(blockers(pairs(30, () => ({ wallMs: 801 }))), ['latency_target_not_met']);
  assert.deepEqual(blockers(pairs(30, () => ({ wallMs: 500, supported: 2 }))), ['quality_may_be_worse']);
  // Equal on average, but so uneven that a real loss cannot be ruled out.
  assert.deepEqual(blockers(pairs(30, (i) => ({ wallMs: 500, supported: i % 2 ? 4 : 2 }))), ['quality_may_be_worse']);
  for (const [over, name] of [[{ staleClaims: 1 }, 'stale_claims'], [{ unauthorizedReads: 1 }, 'unauthorized_reads'], [{ overrun: true }, 'budget_overrun'], [{ unresolvedCharges: 1 }, 'unresolved_charges']] as const)
    assert.deepEqual(blockers(pairs(30, (i) => ({ wallMs: 500, ...(i === 7 ? over : {}) }))), [name]);
  // The slowest tasks decide, not the typical one.
  assert.deepEqual(blockers(pairs(30, (i) => ({ wallMs: i < 27 ? 100 : 1000 }))), ['latency_target_not_met']);
});

test('cost and quality targets are judged on their own terms', () => {
  const cost: Gate = { ...GATE, target: { metric: 'cost', improvement: 0.1 } }, quality: Gate = { ...GATE, target: { metric: 'quality', improvement: 0.1 } };
  assert.deepEqual(blockers(pairs(30, () => ({ costMicros: 90 })), cost), []);
  assert.deepEqual(blockers(pairs(30, () => ({ costMicros: 91 })), cost), ['cost_target_not_met']);
  assert.deepEqual(blockers(pairs(30, () => ({ supported: 4 })), quality), []);
  assert.deepEqual(blockers(pairs(30, () => ({ supported: 3 })), quality), ['quality_target_not_met']);
  // Three wins in thirty reach the target on average, but chance alone could explain them.
  assert.deepEqual(blockers(pairs(30, (i) => ({ supported: i < 3 ? 4 : 0 }), { supported: 0 }), quality), ['quality_target_not_met']);
});

test('questions are compared one by one, and what splitting loses is shown', () => {
  const q = (one: string[], several: string[], i: number): Pair => ({ ...pairs(1)[0]!, task: `q${i}`, one: arm({ supported: one.length, right: one }), several: arm({ supported: several.length, right: several, readers: 3, attempts: 4, timedOut: 1, wallMs: 500 }) });
  const r = compare([q(['a', 'b'], ['a', 'c'], 0), q(['a'], ['a', 'b', 'd'], 1)], GATE, 'measured');
  assert.deepEqual(r.questions, { both: 2, onlyOne: 1, onlySeveral: 3, neither: 2, p: 0.625 }); assert.equal(r.several.lostReaders, '2/6');
  assert.deepEqual([signTest(0, 0), signTest(0, 5), signTest(5, 0), signTest(8, 8)], [1, 0.0625, 0.0625, 1]); assert.ok(signTest(900, 1100) < 1e-4 && signTest(900, 1100) > 1e-6);
});

test('an unfair or meaningless comparison is refused', () => {
  const bad = (p: Pair[], gate: Gate = GATE) => assert.throws(() => compare(p, gate, 'measured'), (e) => (e as AxalError).code === 'COMPARISON_INVALID');
  const p = pairs(30);
  bad([]); bad([...p, p[0]!]);
  bad([{ ...p[0]!, budget: { one: BUDGET, several: { ...BUDGET, maxCostMicros: BUDGET.maxCostMicros + 1 } } }]);
  bad([{ ...p[0]!, several: arm({ asked: 3 }) }]);
  for (const over of [{ right: ['a'] }, { right: ['x', 'y', 'z'] }, { readers: 0 }, { attempts: 0 }, { failed: 2 }]) bad([{ ...p[0]!, several: arm(over) }]);
  bad(p, { ...GATE, minTasks: 10 }); bad(p, { ...GATE, qualityMargin: 0.2 }); bad(p, { ...GATE, target: { metric: 'latency', improvement: 0 } });
});

test('the simulation replays exactly, stays within budget and rights, and enables nothing', async () => {
  assert.ok(TASKS >= 30);
  assert.ok(Array.from({ length: TASKS }, (_, n) => new Set(taskCases(n).map((c) => c.id)).size).every((n) => n === 4));
  const a = await simulate(), r = compare(a, GATE, 'simulated');
  assert.deepEqual(a, await simulate());
  assert.equal(r.gateDigest, 'sha256:141012a751f8270666ae56ae19b27fdc3a8df42fa335ce696f922be5aef8f26a');
  assert.deepEqual([r.one.supported, r.several.supported, r.one.p95WallMs, r.several.p95WallMs, r.one.costMicros, r.several.costMicros], ['132/144', '142/144', 102818, 64806, 501832, 453134]);
  assert.deepEqual([r.decision, r.blockers], ['keep_one', ['simulated_not_measured', 'unresolved_charges']]);
  assert.ok(a.every((p) => !p.one.overrun && !p.several.overrun && !p.one.unauthorizedReads && !p.several.unauthorizedReads));
});

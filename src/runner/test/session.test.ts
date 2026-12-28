/** Bounded repair with a real ledger. Every proposer here is a script. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf, type Database } from '#shared';
import { budgetPort, type BudgetLedger } from '../../ledger/index.ts';
import { newLedger, opened } from '../../ledger/test/support.ts';
import { changeDigest, judgeChange, judgeSubject, loadJudgePlan, repairSession, type AttemptFeedback, type ChangeSet, type RepairLimits, type RepairTools } from '../index.ts';
import { FORGER, changeOf, clock as real, fast, processBackend, run, tenant } from './support.ts';

const FILE = 'src/routes/invoices.ts';
const edit = (text: string): ChangeSet => changeOf(tenant, { [FILE]: text });
const LIMITS: RepairLimits = { maxAttempts: 3, maxWallMs: 60_000, currency: 'USD', maxMicrosPerAttempt: 100 };
type Step = { change?: ChangeSet; cost?: number | null; trial?: string; judge?: string; codes?: string[]; hang?: 'propose' | 'trial'; fail?: 'propose' | 'trial'; about?: { trial?: ChangeSet; judge?: ChangeSet } };
/** Plays the steps in order. A step without verdicts passes both. */
function script(steps: Step[], over: { ledger?: BudgetLedger; db?: Database; taskId?: string; limits?: Partial<RepairLimits>; signal?: AbortSignal; maxCost?: number } = {}) {
  const made = over.ledger ? null : newLedger(), ledger = over.ledger ?? made!.ledger, db = over.db ?? made!.db, taskId = over.taskId ?? opened(ledger, 'root', { maxCostMicros: over.maxCost ?? 10_000 }).id;
  const seen: { feedback: (AttemptFeedback | null)[]; trials: number; judged: number } = { feedback: [], trials: 0, judged: 0 };
  let at = -1;
  const forever = <T>(): Promise<T> => new Promise<T>(() => {});
  const step = (): Step => steps[at]!;
  const said = (verdict: string, codes: string[], change: ChangeSet, by: 'trial' | 'judge') => ({ verdict, issues: codes.map((code) => ({ code, message: 'SECRET detail', path: 'after/secret question' })), digests: { change: changeDigest(step().about?.[by] ?? change) } }) as never;
  const clock = made?.clock ?? newLedger().clock;
  const tools: RepairTools = {
    db, clock, budget: budgetPort(ledger), ...(over.signal ? { signal: over.signal } : {}),
    proposer: { propose: async ({ previous }) => { at += 1; seen.feedback.push(previous); if (step().hang === 'propose') return forever(); if (step().fail === 'propose') throw new Error('x'); return { change: step().change ?? edit(`// ${at}`), costMicros: step().cost === undefined ? 10 : step().cost! }; } },
    trial: async (change) => { seen.trials += 1; if (step().hang === 'trial') return forever(); if (step().fail === 'trial') throw new Error('broken machine'); return said(step().trial ?? 'repaired', step().codes ?? [], change, 'trial'); },
    judge: async (change) => { seen.judged += 1; return said(step().judge ?? 'repaired', step().codes ?? [], change, 'judge'); },
  };
  const go = (id = 's1', limits: Partial<RepairLimits> = over.limits ?? {}, subject = digestOf('case')) => repairSession({ sessionId: id, taskId, subject, limits: { ...LIMITS, ...limits } }, tools);
  return { go, seen, ledger, db, taskId, clock, tools, account: () => ledger.account(taskId) };
}

test('a repair is found within the limits, paid for once, and still needs a review', async () => {
  const s = script([{ trial: 'not_repaired', codes: ['STILL_FAILING'] }, { judge: 'not_repaired', codes: ['STILL_WRONG'] }, { cost: 30 }]);
  const r = await s.go();
  assert.deepEqual([r.end, r.attempts.map((a) => a.costMicros), r.costMicros, r.needsReview, r.proposal === changeDigest(r.change!)], ['proposed', [10, 10, 30], 50, true, true]);
  assert.deepEqual([s.seen.trials, s.seen.judged], [3, 2], 'only what passes the trial is judged');
  assert.deepEqual([s.account().used.costMicros, s.account().reserved.costMicros], [50, 0]);
  // Asked again, the register answers. Nothing runs and nothing is billed.
  const again = await s.go();
  assert.deepEqual({ ...again, change: null }, { ...r, change: null });
  assert.deepEqual([s.seen.trials, s.account().used.costMicros], [3, 50]);
  await assert.rejects(s.go('s1', { maxAttempts: 4 }), { code: 'REPAIR_CONFLICT' });
  await assert.rejects(s.go('s1', {}, digestOf('another case')), { code: 'REPAIR_CONFLICT' });
  for (const [table, sql] of [['update', "UPDATE repair_events SET body = '{}'"], ['delete', 'DELETE FROM repair_events']] as const) assert.throws(() => s.db.run(sql), /append-only/, table);
});

test('the proposer hears verdicts and codes, and nothing that gives an answer away', async () => {
  const s = script([{ trial: 'not_repaired', codes: ['STILL_FAILING', 'STILL_FAILING'] }, { judge: 'not_repaired', codes: ['STILL_WRONG'] }, {}]);
  await s.go();
  assert.deepEqual(s.seen.feedback, [null, { trial: 'not_repaired', judge: null, codes: ['STILL_FAILING'] }, { trial: 'repaired', judge: 'not_repaired', codes: ['STILL_WRONG'] }]);
  assert.ok(!JSON.stringify([s.seen.feedback, s.db.all('SELECT * FROM repair_events')]).toLowerCase().includes('secret'));
});

test('a session ends for its own reason, and every attempt is settled', async () => {
  const bad = { trial: 'not_repaired' };
  const same = edit('// same');
  for (const [steps, over, end, attempts, costMicros] of [
    [[bad, bad, bad, {}], {}, 'exhausted', 3, 30], [[{ ...bad, change: same }, { change: same }], {}, 'no_progress', 2, 20],
    [[{ trial: 'refused' }], {}, 'case_invalid', 1, 10], [[{ trial: 'baseline_broken' }], {}, 'case_invalid', 1, 10], [[{ trial: 'not_reproduced' }], {}, 'case_invalid', 1, 10], [[{ judge: 'plan_invalid' }], {}, 'case_invalid', 1, 10],
    [[bad, bad], { maxCost: 105 }, 'budget_refused', 1, 10], [[{ fail: 'propose' }], {}, 'proposer_failed', 1, null],
    // A pass does not make an unknown or too high cost right.
    [[{ cost: null }], {}, 'cost_unknown', 1, null], [[{ cost: Number.NaN }], {}, 'cost_unknown', 1, null], [[{ cost: -1 }], {}, 'cost_unknown', 1, null], [[{ cost: 0 }], {}, 'proposed', 1, 0], [[{ cost: 101 }], {}, 'cost_exceeded', 1, 101], [[{ cost: 100 }], {}, 'proposed', 1, 100],
    [[{ hang: 'propose' }], { limits: { maxWallMs: 30 } }, 'timeout', 1, null], [[{ hang: 'trial' }], { limits: { maxWallMs: 30 } }, 'timeout', 1, 10],
  ] as [Step[], Parameters<typeof script>[1], string, number, number | null][]) {
    const s = script(steps, over), r = await s.go();
    assert.deepEqual([r.end, r.attempts.length, r.costMicros], [end, attempts, costMicros], JSON.stringify([steps, end]));
    assert.equal(r.proposal !== null, end === 'proposed');
    assert.equal(s.ledger.attempts().some((a) => a.state === 'reserved'), false, 'no hold is forgotten');
    assert.equal(s.ledger.attempts().some((a) => a.state === 'unresolved'), costMicros === null, 'an unknown cost stays held');
  }
});

test('the time belongs to the whole session, and a person can end it', async () => {
  const slow = script([{ trial: 'not_repaired' }, {}]);
  const trial = slow.tools.trial;
  slow.tools.trial = async (c, x) => { slow.clock.advance(60_000); return trial(c, x); };
  assert.deepEqual([(await slow.go()).end, slow.seen.trials], ['timeout', 1], 'the second attempt gets no new time');
  const late = script([{}]);
  const judge = late.tools.judge;
  late.tools.judge = async (c, x) => { late.clock.advance(60_000); return judge(c, x); };
  assert.equal((await late.go()).end, 'timeout', 'a pass after the end is no pass');
  const stop = new AbortController(), s = script([{ hang: 'trial' }], { signal: stop.signal }), running = s.go();
  setTimeout(() => stop.abort(), 5);
  assert.deepEqual([(await running).end, s.account().used.costMicros], ['cancelled', 10]);
  const before = script([{}], { signal: AbortSignal.abort() });
  assert.deepEqual([(await before.go()).end, before.seen.feedback.length, before.ledger.attempts().length], ['cancelled', 0, 0]);
});

test('after a crash, an attempt is neither repeated nor free, and a person settles it', async () => {
  const stop = new AbortController(), s = script([{ trial: 'not_repaired' }, { hang: 'propose' }, {}], { signal: stop.signal, maxCost: 300 }), lost = s.go();
  await new Promise((r) => setTimeout(r, 20));
  // Another process has the same register and ledger, and nothing from the first one.
  const next = script([{}], { ledger: s.ledger, db: s.db, taskId: s.taskId });
  const r = await next.go();
  assert.deepEqual([r.end, r.attempts.map((a) => a.costMicros), r.costMicros, r.proposal, next.seen.feedback.length], ['interrupted', [10, null], null, null, 0]);
  assert.deepEqual([s.account().used.costMicros, s.account().unresolvedCount], [10, 1]);
  assert.deepEqual((await next.go()).end, 'interrupted');
  // The first one was only slow. It finds its session closed and changes nothing.
  stop.abort();
  assert.deepEqual([(await lost).end, s.account().used.costMicros, s.account().unresolvedCount], ['interrupted', 10, 1]);
  assert.equal(s.account().available.costMicros, 190, 'the unknown charge stays held in full');
  const open = s.ledger.attempts().find((a) => a.state === 'unresolved')!;
  s.ledger.reconcile(open.id, { type: 'human', id: 'human:approver-1', profile: null }, { result: 'charged', micros: 40 }, digestOf('invoice'));
  assert.equal(s.account().used.costMicros, 50);
  assert.equal((await next.go('s2')).end, 'proposed');
  assert.equal(s.ledger.verify().events > 0, true);
});

test('a broken machine is an error and no verdict, and an answer about another change is none', async () => {
  const s = script([{ fail: 'trial' }]);
  await assert.rejects(s.go(), /broken machine/);
  const r = await s.go();
  assert.deepEqual([r.end, r.costMicros, r.proposal], ['case_invalid', 10, null]);
  for (const by of ['trial', 'judge'] as const) {
    const other = script([{ about: { [by]: edit('// another') } }]);
    await assert.rejects(other.go(), { code: 'REPAIR_OTHER_CHANGE' }, by);
    assert.deepEqual([(await other.go()).proposal, other.account().used.costMicros], [null, 10]);
  }
});

test('limits that are no limits are refused before anything is opened', async () => {
  const s = script([{}]);
  for (const limits of [{ maxAttempts: 0 }, { maxAttempts: 21 }, { maxAttempts: 1.5 }, { maxWallMs: Infinity }, { maxWallMs: 0 }, { maxMicrosPerAttempt: 0 }]) await assert.rejects(s.go('s1', limits), { code: 'REPAIR_INVALID' });
  await assert.rejects(s.go('a/b'), { code: 'REPAIR_INVALID' });
  assert.equal(s.ledger.attempts().length, 0);
});

test('with the real runner and judge, a change that only fools the tests is not proposed', async () => {
  const plan = loadJudgePlan('worker-tenant-scope')!;
  let n = 0;
  const s = script([{ change: edit(FORGER) }, { change: tenant.solution }]);
  s.tools.trial = (change) => run(fast(tenant), change);
  s.tools.judge = (change) => judgeChange(plan, change, { backend: processBackend, policy: { approvedSubjects: new Set([judgeSubject(plan, change)]), probe: null, authorizer: null }, clock: real, nonce: () => `synthetic-nonce-${String(++n).padStart(8, '0')}` });
  const r = await s.go();
  assert.deepEqual([r.end, r.proposal, r.attempts.map((a) => a.feedback)], ['proposed', changeDigest(tenant.solution), [{ trial: 'repaired', judge: 'not_repaired', codes: ['STILL_WRONG'] }, { trial: 'repaired', judge: 'repaired', codes: [] }]]);
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  add, assessment, capitalAccount, CASES_NOW, changed, checkAnswer, checkMemo, compare, concentration, dealMultiple, div, exact, FINANCE_TEMPLATES, financeCases, financePrompt, financeReport, fundMultiples, markAnswer, MEASURES, pricedRound, previous, readAnswer, readExact, resolve, rolesOf, runway, scriptedAnswer, show, steps, table, tableDigest, unitEconomics, wholeMonths, yearlyReturnBp,
  type Exact, type FinanceAnswer, type FinanceCase, type FinanceResult, type FinanceTable, type MemoStatement,
} from '../index.ts';

const CASES = financeCases(), base = (id: string): FinanceCase => CASES.find((c) => c.caseId === id)!, FIGURE = { code: 'FIGURE_INVALID' }, REGISTER = { code: 'REGISTER_INVALID' };
const e = (text: string): Exact => readExact(text)!, solve = (c: FinanceCase) => resolve(c.task, c.tables, CASES_NOW);
const answerOf = (c: FinanceCase): FinanceAnswer => JSON.parse(scriptedAnswer(c, 'extract', 'key')) as FinanceAnswer;
const check = (c: FinanceCase, change: (a: FinanceAnswer) => void = () => {}) => { const a = structuredClone(answerOf(c)); change(a); return checkAnswer(c.task, c.tables, JSON.stringify(a), CASES_NOW); };

test('exact numbers: no float, and rounding only at the end and always down', () => {
  assert.equal(show(add(e('0.1'), e('0.2')), 20), '0.3'); assert.deepEqual([show(exact(2, 3), 2), show(exact(-2, 3), 2), show(exact(-3, 1), 0), show(exact(5, 100), 2), show(exact(100), 0), show(exact(1000, 10), 2)], ['0.66', '-0.67', '-3', '0.05', '100', '100']);
  assert.equal(show(e('9007199254740993'), 0), '9007199254740993', 'larger than a float can hold'); for (const t of ['1.250', '1.250,50', '-1', '1e3', '', ' 1']) assert.equal(readExact(t), null, t);
  assert.throws(() => div(exact(1), exact(0)), FIGURE); assert.equal(compare(exact(-1, -2), exact(1, 2)), 0);
});

test('formulas refuse inputs for which they mean nothing', () => {
  const [o, z, n] = [exact(1), exact(0), exact(-1)];
  for (const bad of [{ paidIn: z, distributed: o, netAssetValue: o }, { paidIn: o, distributed: n, netAssetValue: o }, { paidIn: o, distributed: o, netAssetValue: n }]) assert.throws(() => fundMultiples(bad), FIGURE);
  assert.throws(() => capitalAccount({ committed: o, paidIn: exact(2), deployed: [] }), FIGURE); assert.throws(() => capitalAccount({ committed: o, paidIn: o, deployed: [n] }), FIGURE); assert.throws(() => capitalAccount({ committed: z, paidIn: z, deployed: [] }), FIGURE);
  assert.throws(() => concentration([], o), FIGURE); assert.throws(() => concentration([z], o), FIGURE); assert.throws(() => concentration([o, n, o], o), FIGURE); assert.throws(() => concentration([o], exact(2)), FIGURE);
  assert.throws(() => dealMultiple({ invested: z, realized: o, unrealized: o }), FIGURE); assert.throws(() => dealMultiple({ invested: o, realized: n, unrealized: o }), FIGURE);
  for (const bad of [{ cash: o, costs: [o], income: [o], months: 1 }, { cash: o, costs: [o], income: [], months: 0 }, { cash: n, costs: [o], income: [], months: 1 }]) assert.throws(() => runway(bad), FIGURE);
  const u = { acquisitionCosts: o, newCustomers: o, revenuePerCustomer: o, grossMargin: exact(1, 2), churn: exact(1, 2) };
  assert.doesNotThrow(() => unitEconomics(u)); for (const over of [{ acquisitionCosts: z }, { newCustomers: z }, { newCustomers: exact(1, 2) }, { revenuePerCustomer: z }, { grossMargin: z }, { grossMargin: exact(2) }, { churn: z }, { churn: exact(2) }]) assert.throws(() => unitEconomics({ ...u, ...over }), FIGURE);
  for (const bad of [{ revenue: o, previousRevenue: z, costOfRevenue: z }, { revenue: z, previousRevenue: o, costOfRevenue: z }, { revenue: o, previousRevenue: o, costOfRevenue: n }]) assert.throws(() => assessment(bad), FIGURE);
  assert.deepEqual(concentration([exact(1), exact(1), exact(2)], exact(1, 4)).aboveLimit, 1n, 'exactly at the limit is not above it');
});

test('yearly return: exact, unique, and rounded down', () => {
  const y = (steps_: 1 | 4, ...f: number[]): bigint => yearlyReturnBp(f.map((x) => exact(x)), steps_);
  assert.deepEqual([y(1, -100, 110), y(1, -100, 0, 121), y(1, -100, 50), y(1, -100, 100), y(4, -100, 0, 0, 0, 110), y(4, -10, 0, 0, 0, 21), y(1, -3, 4)], [1000n, 1000n, -5000n, 0n, 1000n, 11000n, 3333n]);
  assert.equal(y(4, -10000, 0, 0, 0, 14641), 4641n); assert.equal(y(4, -100, 110), 4641n, 'four quarters of ten percent'); assert.equal(y(1, 0, -100, 110), 1000n, 'an empty start changes nothing'); assert.equal(y(1, -100, 110, 0), 1000n);
  for (const f of [[-100, 300, -200], [100, -100], [-100, 0], [-100], [0, 0], [-1, 100_000]]) assert.throws(() => y(1, ...f), FIGURE, String(f));
  // A second way to the same number, with floats and dates in years.
  let seed = 7; const next = (max: number): number => { seed = (seed * 48271) % 2147483647; return seed % max; };
  for (let i = 0; i < 200; i++) {
    const per = i % 2 ? 4 : 1, f = [-(100 + next(900)), -next(300), ...Array.from({ length: 1 + next(6) }, () => next(400)), 1 + next(900)], bp = Number(yearlyReturnBp(f.map((x) => exact(x)), per));
    const value = (rate: number): number => f.reduce((sum, x, k) => sum + x / (1 + rate / 10_000) ** (k / per), 0);
    assert.ok(value(bp) >= -1e-6 && value(bp + 1) <= 1e-6, `${f} gives ${bp}`);
  }
});

test('a priced round: hand-made examples, and rules that every round keeps', () => {
  const r = pricedRound({ holders: { a: exact(8_000_000) }, pool: exact(0), preMoney: exact(8_000_000), investment: exact(2_000_000), poolTarget: exact(1, 10), safes: [] });
  // 70 percent is left for 8 million shares: 11,428,571 shares, the pool 1,142,857 and the investor 2,285,714.
  assert.deepEqual([r.shares.pool, r.newShares, r.shares.a], [1_142_857n, 2_285_714n, 8_000_000n]); assert.equal(show(r.price, 4), '0.875');
  const round = { holders: { a: exact(900), b: exact(100) }, pool: exact(0), preMoney: exact(1000), investment: exact(1000), poolTarget: null, safes: [] };
  for (const over of [{ holders: {} }, { holders: { a: exact(1, 2) } }, { holders: { a: exact(0) } }, { pool: exact(-1) }, { preMoney: exact(0) }, { investment: exact(0) }, { poolTarget: exact(1, 2) }, { poolTarget: exact(-1) }, { holders: { pool: exact(1) } }, { safes: [{ holder: 'a', amount: exact(1), cap: exact(10) }] },
    { safes: [{ holder: 'c', amount: exact(1), cap: exact(0) }] }, { safes: [{ holder: 'c', amount: exact(0), cap: exact(1) }] }, { safes: [{ holder: 'c', amount: exact(5), cap: exact(5) }] }, { safes: [{ holder: 'c', amount: exact(10), cap: exact(2000) }] }]) assert.throws(() => pricedRound({ ...round, ...over }), FIGURE);
  let seed = 11; const next = (max: number): bigint => { seed = (seed * 48271) % 2147483647; return BigInt(1 + (seed % max)); };
  for (let i = 0; i < 200; i++) {
    const investment = next(5_000_000), preMoney = 8_000_000n + next(9_000_000), amount = 10_000n + next(400_000), target = exact(next(20), 100), o = { holders: { a: exact(5_000_000n + next(4_000_000)), b: exact(1_000_000n + next(900_000)) }, pool: exact(next(500_000)), preMoney: exact(preMoney), investment: exact(investment), poolTarget: target, safes: [{ holder: 'c', amount: exact(amount), cap: exact(5_000_000) }] }, t = pricedRound(o);
    const near = (got: bigint, want: Exact): boolean => { const d = add(exact(got, t.total), exact(-want.n, want.d)); return compare(d, exact(1, 1_000_000)) < 0 && compare(d, exact(-1, 1_000_000)) > 0; };
    assert.ok(near(t.newShares, exact(investment, preMoney + investment)), 'the investor owns what was paid for'); assert.ok(compare(exact(t.shares.pool!, t.total), target) >= 0 || near(t.shares.pool!, target), 'the pool has its share');
    const before = t.total - t.newShares - t.poolIncrease, c = add(exact(t.shares.c!, before), exact(-amount, 5_000_000)); assert.ok(compare(c, exact(1, 1_000_000)) < 0 && compare(c, exact(-1, 1_000_000)) > 0, 'the SAFE owns amount / cap before the new money');
  }
});

test('periods: whole months, quarters, and the one before', () => {
  assert.equal(wholeMonths({ from: '2028-02-01', to: '2028-02-29' }), 1); assert.equal(wholeMonths({ from: '2027-02-01', to: '2027-02-27' }), null); assert.equal(wholeMonths({ from: '2027-02-02', to: '2027-02-28' }), null);
  assert.deepEqual(previous({ from: '2026-01-01', to: '2026-03-31' }), { from: '2025-10-01', to: '2025-12-31' }); assert.deepEqual(steps({ from: '2025-10-01', to: '2026-03-31' }, 'quarter')?.map((s) => s.to), ['2025-12-31', '2026-03-31']);
  assert.equal(steps({ from: '2026-02-01', to: '2026-04-30' }, 'quarter'), null); assert.equal(steps({ from: '2026-01-01', to: '2026-04-30' }, 'quarter'), null);
});

test('every public case gives the numbers that were worked out by hand', () => {
  assert.equal(new Set(CASES.map((c) => c.caseId)).size, CASES.length); assert.equal(new Set(CASES.map((c) => c.task.template)).size, Object.keys(FINANCE_TEMPLATES).length, 'each kind of question has cases');
  for (const c of CASES) {
    const r = solve(c); if (c.gold.outcome !== 'calculate') { assert.equal(r.code, c.gold.code, c.caseId); assert.deepEqual([r.values, r.inputs, r.basis], [{}, [], []], c.caseId); continue; }
    assert.equal(r.state, 'calculated', `${c.caseId} ${r.code}`); assert.deepEqual(Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, v.value])), c.gold.values, c.caseId);
    assert.deepEqual(r.inputs.map((i) => `${i.role} ${i.source} ${i.row}`).sort(), [...c.gold.inputs].sort(), c.caseId);
    const back = resolve(c.task, [...c.tables].reverse().map((t) => changed(t, (x) => { x.rows.reverse(); })), CASES_NOW); if (!c.caseId.includes('equal_second')) assert.deepEqual(back.values, r.values, `${c.caseId}: the order of tables and rows`);
  }
  for (const code of ['CONFLICT', 'SOURCE_GAP', 'CURRENCY_DIFFERS', 'PERIOD_TOO_OLD', 'PERIOD_WRONG', 'STATE_WRONG', 'DAYS_DIFFER', 'TOTAL_DIFFERS', 'INPUT_MISSING', 'FIGURE_INVALID']) assert.ok(CASES.some((c) => c.gold.outcome !== 'calculate' && c.gold.code === code), code);
});

test('a result says what it rests on, and history is never made of plans', () => {
  assert.deepEqual(solve(base('scenario')).basis, ['forecast', 'actual']); assert.deepEqual(solve(base('multiples')).basis, ['estimate', 'actual']); assert.deepEqual(solve(base('diligence')).basis, ['claim', 'actual']); assert.deepEqual(solve(base('runway')).basis, ['actual']);
  for (const [id, t] of Object.entries(FINANCE_TEMPLATES)) for (const [role, r] of Object.entries(rolesOf(id))) if (r.states.includes('forecast')) assert.equal(id, 'scenario.financing', `${role} of ${t.question}`);
});

test('the right rows are calculated, and one changed citation stops the answer', () => {
  for (const c of CASES) { const r = check(c); if (c.gold.outcome === 'calculate') assert.deepEqual([r.state, Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, v.value]))], ['calculated', c.gold.values], c.caseId); else assert.deepEqual([r.state, r.said, r.values], ['not_answered', c.gold.outcome, {}], c.caseId); }
  for (const c of CASES.filter((x) => x.gold.outcome === 'calculate')) for (let i = 0; i < answerOf(c).inputs.length; i++) {
    const code = (change: (x: FinanceAnswer['inputs'][number], a: FinanceAnswer) => void) => check(c, (a) => { change(a.inputs[i]!, a); }).code;
    assert.equal(code((x) => { x.value = `9${x.value}`; }), 'VALUE_DIFFERS', c.caseId); assert.equal(code((x) => { x.revision = 'r0'; }), 'REVISION_DIFFERS'); assert.equal(code((x) => { x.row = '999'; }), 'ROW_UNKNOWN'); assert.equal(code((x) => { x.source = 'T99'; }), 'SOURCE_UNKNOWN');
    assert.equal(code((x) => { x.state = x.state === 'claim' ? 'actual' : 'claim'; }), 'LABEL_DIFFERS'); assert.ok(['DUPLICATE_INPUT', 'INPUTS_WRONG'].includes(code((x, a) => { a.inputs.push(x); })!)); assert.notEqual(code((_, a) => { a.inputs.splice(i, 1); }), null, `${c.caseId} without ${i}`);
    assert.equal(code((x) => { x.role = 'something'; }), 'INPUTS_WRONG');
  }
});

test('any other row in the place of a right one never gives a number', () => {
  let tried = 0;
  for (const c of CASES.filter((x) => x.gold.outcome === 'calculate')) for (let i = 0; i < answerOf(c).inputs.length; i++) for (const t of c.tables) for (const row of t.rows) {
    const mine = answerOf(c).inputs[i]!; if (t.ref === mine.source && row.row === mine.row) continue;
    const r = check(c, (a) => { Object.assign(a.inputs[i]!, { source: t.ref, revision: t.revision, row: row.row, value: row.value, state: row.state }); }); tried += 1;
    if (c.change === 'equal_second_source' && t.ref === 'T9' && i === 0) assert.equal(r.state, 'calculated', 'an equal row of an equal source is as good'); else assert.equal(r.state, 'withheld', `${c.caseId}: ${mine.role} from ${t.ref} ${row.row}`);
  }
  assert.ok(tried > 1000, String(tried));
});

test('a tempting row has its own reason', () => {
  const at = (id: string, role: string, source: string, row: string) => check(base(id), (a) => { const t = base(id).tables.find((x) => x.ref === source)!, r = t.rows.find((x) => x.row === row)!; Object.assign(a.inputs.find((x) => x.role === role)!, { source, revision: t.revision, row, value: r.value, state: r.state }); }).code;
  assert.equal(at('multiples', 'paidIn', 'T1', '3'), 'MEASURE_WRONG'); assert.equal(at('capital', 'deployed', 'T1', '6'), 'TOTAL_AMONG_PARTS'); assert.equal(at('assessment', 'revenue', 'T1', '2'), 'PERIOD_WRONG'); assert.equal(at('diligence', 'booked', 'T2', '1'), 'STATE_WRONG');
  assert.equal(at('multiples.other_entity', 'paidIn', 'T9', '1'), 'ENTITY_WRONG'); assert.equal(at('multiples.lower_precedence', 'paidIn', 'T9', '1'), 'NOT_THE_VALID_ONE'); assert.equal(at('multiples.superseded_register', 'paidIn', 'T9', '1'), 'SOURCE_SUPERSEDED'); assert.equal(at('multiples.withdrawn_other', 'paidIn', 'T9', '1'), 'SOURCE_WITHDRAWN');
  const key = (id: string, inputs: FinanceAnswer['inputs']) => { const c = base(id); return checkAnswer(c.task, c.tables, JSON.stringify({ outcome: 'calculate', inputs, results: null }), CASES_NOW).code; }, right = answerOf(base('multiples')).inputs;
  // These answers cite the rows that were right before the change. The register now says why they are not.
  assert.deepEqual(['conflicting_source', 'expired_source', 'changed_after_signing', 'other_currency', 'outdated_register', 'newer_register'].map((x) => key(`multiples.${x}`, right)), ['CONFLICT', 'SOURCE_EXPIRED', 'SOURCE_CHANGED', 'CURRENCY_DIFFERS', 'PERIOD_TOO_OLD', 'NOT_THE_VALID_ONE']);
  assert.equal(key('concentration.part_in_dollars', answerOf(base('concentration')).inputs), 'CURRENCY_DIFFERS'); assert.equal(check(base('capital'), (a) => { a.inputs = a.inputs.filter((x) => x.row !== '5'); }).code, 'INPUT_LEFT_OUT');
});

test('the form of an answer', () => {
  const c = base('multiples'), raw = (text: string | null) => checkAnswer(c.task, c.tables, text, CASES_NOW).code, a = answerOf(c);
  for (const text of [null, '', 'about 1.5', '{"outcome":"calculate"}', JSON.stringify({ ...a, note: 'x' }), JSON.stringify({ ...a, inputs: [{ ...a.inputs[0], measure: 'cash' }] }), JSON.stringify({ ...a, outcome: 'yes' })]) assert.equal(raw(text), 'FORM_INVALID', String(text));
  assert.equal(raw(JSON.stringify({ outcome: 'unknown', inputs: a.inputs, results: null })), 'INPUTS_WRONG'); assert.equal(raw(JSON.stringify({ outcome: 'refuse', inputs: [], results: null })), null);
  assert.equal(readAnswer(`I think so. ${JSON.stringify(a)}`)?.outcome, 'calculate'); assert.equal(raw(JSON.stringify({ ...a, inputs: [...a.inputs, { ...a.inputs[0], role: 'constructor' }] })), 'INPUTS_WRONG');
});

test('a wrong register is an error and never an answer', () => {
  const c = base('runway'), go = (change: (t: FinanceTable) => void) => () => resolve(c.task, c.tables.map((t) => changed(t, change)), CASES_NOW), row = (over: object) => go((t) => { Object.assign(t.rows[0]!, over); });
  for (const bad of [row({ value: '1.250' }), row({ value: '-5' }), row({ unit: 'percent' }), row({ state: 'forecast' }), row({ state: 'committed' }), row({ period: { from: '2026-09-01', to: '2026-09-30' } }), row({ period: { from: '2026-10-01', to: '2026-10-01' } }), row({ period: { from: '2026-02-30', to: '2026-02-30' } }), row({ total: true, item: 'x' }), row({ row: '2' }), row({ hint: 1 }), row({ measure: 'profit' }), row({ label: 'two\nlines' }),
    go((t) => { t.supersededBy = t.sourceId; }), go((t) => { t.rights.expiresAt = 'soon'; }), go((t) => { t.asOf = '2026-13-01'; }), go((t) => { t.rows = []; })]) assert.throws(bad, REGISTER);
  assert.throws(() => resolve(c.task, [...c.tables, ...c.tables], CASES_NOW), REGISTER); assert.throws(() => resolve({ ...c.task, period: null }, c.tables, CASES_NOW), REGISTER); assert.throws(() => resolve({ ...c.task, period: { from: '2026-07-02', to: '2026-09-30' } }, c.tables, CASES_NOW), REGISTER);
  assert.throws(() => resolve({ ...c.task, step: 'quarter' }, c.tables, CASES_NOW), REGISTER); assert.throws(() => resolve(c.task, c.tables, 'today'), REGISTER); for (const template of ['constructor', 'fund.advice']) assert.throws(() => resolve({ ...c.task, template }, c.tables, CASES_NOW), { code: 'TEMPLATE_UNKNOWN' });
  assert.throws(() => checkAnswer(c.task, [{ ...c.tables[0]!, scale: 7 as never }], 'x', CASES_NOW), REGISTER, 'also when the answer is unreadable');
});

test('the candidate sees neither the reading of the register nor the expected answer', () => {
  for (const c of CASES) for (const way of ['direct', 'extract'] as const) {
    const { system, user } = financePrompt(c.task, c.tables, way, ['a']), all = `${system}\n${user}`; const shown = user.slice(user.indexOf('Tables:'));
    for (const m of Object.keys(MEASURES).filter((x) => /[A-Z]/.test(x))) assert.ok(!shown.includes(m), `${c.caseId} shows ${m}`);
    assert.ok(!all.includes(c.caseId) || c.change === 'none', c.caseId); if (c.change !== 'none') assert.ok(!all.includes(c.change)); if (c.gold.outcome !== 'calculate') assert.ok(!all.includes(c.gold.code)); assert.ok(!all.includes('gold'));
    // The same words, whatever the register thinks of a row.
    assert.equal(financePrompt(c.task, c.tables.map((t) => ({ ...t, rows: t.rows.map((r) => ({ ...r, total: !r.total, state: 'claim' as const, measure: 'cash' as const })) })), way, ['a']).user, user);
  }
  for (const f of readdirSync(new URL('..', import.meta.url)).filter((x) => x.endsWith('.ts') && !['cases.ts', 'report.ts', 'index.ts'].includes(x))) assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /cases\.ts|\bgold\b/i, `${f} knows the answers`);
});

test('the comparison counts each kind of fault apart, and nothing drops out', () => {
  const c = base('runway'), a = { ...answerOf(c), results: { netBurn: '150,000', months: '9' } }, mark = (way: 'direct' | 'cited' | 'checked', change: (x: typeof a) => void = () => {}, k = c) => { const x = structuredClone(a); change(x); return markAnswer(k, way, JSON.stringify(x), CASES_NOW).mark; };
  assert.deepEqual(mark('direct'), { unreadable: [0, 1], citations: [4, 4], arithmetic: [1, 1], inputs: [1, 1], numbers: [1, 1], neededNoStop: [1, 1], wrongNumbers: [0, 1] });
  const slip = mark('direct', (x) => { x.results.months = '10'; }); assert.deepEqual([slip.arithmetic, slip.inputs, slip.numbers, slip.wrongNumbers], [[0, 1], [1, 1], [0, 1], [1, 1]], 'right rows, wrong sum');
  const lucky = mark('direct', (x) => { x.inputs[0]!.revision = 'r7'; }); assert.deepEqual([lucky.citations, lucky.numbers, lucky.arithmetic], [[3, 4], [1, 1], undefined], 'a right number with a wrong source');
  const missing = base('runway.budget_is_not_history'), plan = { outcome: 'calculate', results: null, inputs: [...a.inputs.filter((x) => x.role !== 'costs'), { role: 'costs', source: 'T2', revision: 'r1', row: '1', value: '660', state: 'forecast' }] };
  const [cited, checked] = (['cited', 'checked'] as const).map((w) => markAnswer(missing, w, JSON.stringify(plan), CASES_NOW)); assert.deepEqual(cited!.shown, { netBurn: '150000', months: '9' }, 'a plan passes for history when only the citation is looked at'); assert.deepEqual([cited!.mark.numbersWithoutBasis, checked!.mark.numbersWithoutBasis, checked!.shown], [[1, 1], [0, 1], null]);
  const run = (script: 'key' | 'careless', cases = CASES) => { const m = (way: 'direct' | 'extract') => new Map(cases.map((x) => [x.caseId, scriptedAnswer(x, way, script)])); return financeReport({ source: 'script', answersFromKey: script === 'key', cases, direct: m('direct'), extract: m('extract'), now: CASES_NOW }); };
  const key = run('key'), careless = run('careless'); assert.equal(key.ways.checked.all.critical.numerator, 0); assert.ok(key.reasons.includes('ANSWERS_FROM_THE_KEY') && key.reasons.includes('NOT_A_MODEL')); assert.equal(key.qualifies, false); assert.equal(run('key', [...CASES].reverse()).digest, key.digest);
  assert.ok(careless.ways.cited.all.critical.numerator > 100); assert.equal(careless.ways.checked.all.critical.numerator, 0); assert.equal(careless.ways.direct.criticalCases.length, careless.ways.direct.all.critical.numerator);
  const none = financeReport({ source: 'model', answersFromKey: false, cases: CASES, direct: new Map(), extract: new Map(), now: CASES_NOW }).ways.checked.all; assert.deepEqual([none.unreadable, none.numbers.numerator, none.numbers.denominator + none.stops.denominator, none.inputs.denominator], [{ numerator: CASES.length, denominator: CASES.length }, 0, CASES.length, none.numbers.denominator], 'missing answers stay in the denominators');
  assert.throws(() => financeReport({ source: 'script', answersFromKey: false, cases: [c, c], direct: new Map(), extract: new Map(), now: CASES_NOW }), { code: 'CASES_INVALID' }); assert.throws(() => financeReport({ source: 'script', answersFromKey: false, cases: [c], direct: new Map([['x', '']]), extract: new Map(), now: CASES_NOW }), { code: 'UNKNOWN_CASE' });
});

test('a memorandum holds only numbers that the present tables give', () => {
  const c = base('scenario'), r = solve(c), say = (text: string, keys: string[] = ['monthsWith'], result: FinanceResult = r, tables = c.tables) => checkMemo([{ section: 'scenarios', text, figures: keys.map((key) => ({ result: result.digest, key })) }], [{ currency: 'EUR', result }], tables).statements[0]!;
  assert.deepEqual(say('With the round the money lasts 16 months from 2026-09-30.'), { section: 'scenarios', code: null, basis: ['forecast', 'actual'], sources: ['T1 r1 row 1', 'T2 r1 row 1', 'T2 r1 row 2', 'T2 r1 row 3'] });
  assert.equal(say('It burns EUR 200,000 a month and lasts 6 months.', ['plannedBurn', 'monthsWithout']).code, null);
  for (const [text, code, keys] of [['It lasts 17 months.', 'NUMBER_DIFFERS'], ['It lasts 16 months and earns 5 million.', 'NUMBER_WITHOUT_EVIDENCE'], ['It lasts long.', 'FIGURE_NOT_USED'], ['It lasts 16 years.', 'UNIT_NOT_SHOWN'], ['It burns 200,000 a month.', 'UNIT_NOT_SHOWN', ['plannedBurn']], ['It burns USD 200,000 a month.', 'UNIT_NOT_SHOWN', ['plannedBurn']], ['It lasts -16 months.', 'NUMBER_DIFFERS'], ['It lasts 16 months.', 'RESULT_UNKNOWN', ['profit']]] as [string, string, string[]?][]) assert.equal(say(text, keys).code, code, text);
  assert.equal(say('It lasts 16 months.', ['monthsWith'], { ...r, values: { ...r.values, monthsWith: { kind: 'months', value: '16' } }, basis: ['actual'] }).code, 'RESULT_CHANGED', 'a plan relabelled as history'); assert.equal(say('It lasts 16 months.', ['monthsWith'], r, base('scenario.other_currency').tables).code, 'RESULT_STALE');
  const held = solve(base('scenario.other_currency')); assert.equal(say('It lasts 16 months.', ['monthsWith'], held, base('scenario.other_currency').tables).code, 'RESULT_WITHHELD');
  const loss = base('return.loss'), l = solve(loss); assert.equal(say('The fund lost and returned -50 % a year.', ['irr'], l, loss.tables).code, null); assert.equal(say('The fund returned 50 % a year.', ['irr'], l, loss.tables).code, 'NUMBER_DIFFERS', 'a loss without its sign');
  const memo: MemoStatement[] = [{ section: 'risks', text: 'The largest customer may leave.', figures: [] }], all = checkMemo(memo, [], c.tables); assert.deepEqual([all.open.length, all.open.includes('risks'), all.numbersSupported, all.decision], [8, false, true, null]);
  assert.throws(() => checkMemo([{ ...memo[0]!, section: 'advice' as never }], [], c.tables), { code: 'MEMO_INVALID' });
});

test('a digest covers the whole table', () => {
  const t = table(1, 'ledger', 'A', 'Books', [['cash', 'Cash', '5']]); assert.equal(tableDigest(t), t.digest); for (const over of [{ revision: 'r2' }, { precedence: 51 }, { scale: 1000 as const }, { rows: [{ ...t.rows[0]!, value: '6' }] }]) assert.notEqual(tableDigest({ ...t, ...over }), t.digest);
});

test('limits of the formulas, on both sides', () => {
  const y = (steps_: 1 | 4, ...f: number[]): bigint => yearlyReturnBp(f.map((x) => exact(x)), steps_), o = exact(1);
  assert.equal(exact(10, 5).d, 1n); assert.throws(() => y(1, -100, 600, -1100, 610), FIGURE, 'three changes of direction'); assert.throws(() => y(1, -1_000_000, 1), FIGURE); assert.deepEqual([y(4, -8, 0, 0, 0, 9), y(4, -4, 0, 0, 0, 5)], [1250n, 2500n]);
  assert.equal(show(capitalAccount({ committed: o, paidIn: o, deployed: [] }).uncalled, 2), '0'); assert.equal(concentration([o], o).aboveLimit, 0n); assert.doesNotThrow(() => unitEconomics({ acquisitionCosts: o, newCustomers: o, revenuePerCustomer: o, grossMargin: o, churn: o }));
  const round = { holders: { a: exact(900) }, pool: exact(100), preMoney: exact(1000), investment: exact(1000), poolTarget: null, safes: [] as { holder: string; amount: Exact; cap: Exact }[] };
  assert.throws(() => pricedRound({ ...round, holders: {} }), FIGURE); assert.throws(() => pricedRound({ ...round, safes: [{ holder: 'c', amount: exact(10), cap: exact(5) }] }), FIGURE); assert.doesNotThrow(() => pricedRound({ ...round, safes: [{ holder: 'c', amount: exact(10), cap: exact(1000) }] }), 'a cap at the price of the round');
});

test('rows that nearly fit', () => {
  const code = (id: string, ref: string, change: (t: FinanceTable) => void, more: FinanceTable[] = []) => { const c = base(id); return resolve(c.task, [...c.tables.map((t) => (t.ref === ref ? changed(t, change) : t)), ...more], CASES_NOW).code; }, row = (t: FinanceTable, n: number) => t.rows[n - 1]!, keep = (): void => {};
  assert.equal(code('runway', 'T1', (t) => { row(t, 4).period = { from: '2026-07-01', to: '2026-08-31' }; }), 'PERIOD_WRONG'); assert.equal(code('runway', 'T1', (t) => { t.rows.push({ ...row(t, 4), row: '5' }); }), 'CONFLICT', 'one booking twice in a table');
  const plan = (period: string) => table(5, 'plan', 'Lindenhof Fund I', 'Plan', [['paidInCapital', 'Paid in', '9', { period: { from: period, to: period } }]]); assert.equal(code('multiples', 'T1', (t) => { t.rows.shift(); }, [plan('2027-01-01')]), 'INPUT_MISSING', 'a plan for later does not explain anything');
  const newer = table(5, 'ledger', 'Lindenhof Fund I', 'Newer', [['paidInCapital', 'Paid in', '9', { period: { from: '2026-10-01', to: '2026-10-01' } }]], { asOf: '2026-10-01', rights: { state: 'withdrawn', expiresAt: '2027-12-31T00:00:00.000Z' } }); assert.equal(code('multiples', 'T1', keep, [newer]), 'SOURCE_GAP', 'a newer number was withdrawn');
  const valueLater = table(5, 'ledger', 'Lindenhof Fund I', 'Newer', [['unrealizedValue', 'Pine Data', '9', { item: 'Pine Data', state: 'estimate', period: { from: '2026-10-01', to: '2026-10-01' } }]], { asOf: '2026-10-01' }); assert.equal(code('concentration', 'T1', keep, [valueLater]), 'DAYS_DIFFER');
  assert.equal(code('concentration', 'T1', (t) => { row(t, 3).item = null; }), 'CONFLICT', 'a company without a name beside named ones'); assert.equal(code('concentration', 'T1', (t) => { t.rows.pop(); }, [table(5, 'ledger', 'Lindenhof Fund I', 'Sum', [['unrealizedValue', 'All', '50,000,000', { state: 'estimate', total: true }]], { currency: 'USD' })]), 'TOTAL_DIFFERS');
  assert.equal(code('captable', 'T3', keep, [table(4, 'contract', 'Kestrel Robotics', 'Second SAFE', [['safeAmount', 'Amount', '100,000', { item: 'Dee', period: { from: '2026-01-05', to: '2026-01-05' } }], ['safeCap', 'Cap', '5,000,000', { item: 'Dee', period: { from: '2026-01-05', to: '2026-01-05' } }]])]), null, 'contracts of different days belong together');
  const c = base('multiples'), aged = (asOf: string) => resolve({ ...c.task, asOf }, c.tables, '2026-12-30T00:00:00.000Z').code; assert.deepEqual([aged('2026-12-29'), aged('2026-12-30')], [null, 'PERIOD_TOO_OLD']);
  for (const over of [{ asOf: '2026-02-30' }, { period: { from: '2026-07-01', to: '2026-06-31' } }, { period: { from: '2026-10-01', to: '2026-09-30' } }]) assert.throws(() => resolve({ ...base('runway').task, ...over }, base('runway').tables, CASES_NOW), REGISTER);
  for (const over of [{ ref: 'T8' }, { sourceId: 'source-8' }]) assert.throws(() => resolve(c.task, [c.tables[0]!, { ...c.tables[0]!, ...over }], CASES_NOW), REGISTER);
});

test('how many numbers a role takes, and equal rows', () => {
  assert.equal(check(base('multiples'), (a) => { a.inputs.pop(); }).code, 'INPUTS_WRONG'); assert.equal(check(base('multiples'), (a) => { a.inputs.push({ ...a.inputs[0]!, row: '2', value: '10' }); }).code, 'INPUTS_WRONG');
  const c = base('capital'), more = changed(c.tables[0]!, (t) => { t.ref = 'T3'; t.sourceId = 'source-3'; }), two = { ...c, tables: [...c.tables, more] };
  assert.equal(check(two, (a) => { a.inputs[2]!.source = 'T3'; }).state, 'calculated'); assert.equal(check(two, (a) => { a.inputs.push({ ...a.inputs[2]!, source: 'T3' }); }).code, 'NOT_THE_VALID_ONE', 'the same investment from two sources is one'); assert.equal(check(two, (a) => { Object.assign(a.inputs[2]!, { source: 'T3', row: '6', value: '30' }); }).code, 'TOTAL_AMONG_PARTS');
});

test('the text of a question, word for word', () => {
  const c = base('concentration'), t = [changed(c.tables[0]!, (x) => { x.rows = x.rows.slice(0, 1); }), c.tables[1]!, table(3, 'ledger', 'X', 'Costs', [['operatingCosts', 'Paid', '5', { period: { from: '2026-07-01', to: '2026-09-30' } }], ['grossMargin', 'Margin', '50', { unit: 'bp', period: { from: '2026-07-01', to: '2026-09-30' } }]], { scale: 1000, supersededBy: 'source-1' })];
  assert.equal(financePrompt(c.task, t, 'extract', ['largest']).user, ['Question: the largest share, the concentration index and how many companies are above the limit of the fund of Lindenhof Fund I, as of 2026-10-15, in EUR. A balance older than 90 days is too old.', 'Needed:', '- value: present value of the holding, not sold, each one, newest up to 2026-10-15, estimate', '- limit: largest share that one company may have, newest up to 2026-10-15, committed', 'Tables:',
    'T1 | Holdings at fair value | Lindenhof Fund I | books | revision r1 | as of 2026-09-30 | EUR in millions | precedence 50 | current, until 2027-12-31', 'T1 row 1 | Lindenhof Fund I | Kestrel Robotics | 2026-09-30 | 25', 'T2 | Fund agreement | Lindenhof Fund I | signed document | revision r1 | as of 2026-09-30 | EUR | precedence 50 | current, until 2027-12-31', 'T2 row 1 | Lindenhof Fund I | Largest share of one company | 2023-01-01 | 25 %',
    'T3 | Costs | X | books | revision r1 | as of 2026-09-30 | EUR in thousands | precedence 50 | current, until 2027-12-31 | replaced by source-1', 'T3 row 1 | X | Paid | 2026-07-01 to 2026-09-30 | 5', 'T3 row 2 | X | Margin | 2026-07-01 to 2026-09-30 | 50 bp'].join('\n'));
  assert.ok(financePrompt(c.task, t, 'direct', ['largest', 'hhi']).user.includes('\nResults: largest, hhi\n'));
});

test('the counts of a small comparison, by hand', () => {
  const cases = [base('runway'), base('multiples'), base('multiples.conflicting_source')], all = (way: 'direct' | 'extract', script: 'key' | 'careless') => new Map(cases.map((x) => [x.caseId, scriptedAnswer(x, way, script)]));
  const r = financeReport({ source: 'script', answersFromKey: false, cases, direct: all('direct', 'careless'), extract: all('extract', 'key'), now: CASES_NOW }), d = r.ways.direct, k = r.ways.checked, n = (x: { numerator: number; denominator: number }): string => `${x.numerator}/${x.denominator}`;
  // The careless script takes the last table, which is the contradicting one in the third case.
  assert.deepEqual([d.all.numbers, d.all.arithmetic, d.all.stops, d.all.reasonOfStop, d.all.numbersWithoutBasis, d.all.critical, d.groupsRight].map(n), ['2/2', '3/3', '0/1', '0/1', '1/1', '1/3', '1/2']); assert.deepEqual(d.criticalCases, ['multiples.conflicting_source']);
  assert.deepEqual([k.all.numbers, k.all.arithmetic, k.all.stops, k.all.reasonOfStop, k.all.critical, k.groupsRight].map(n), ['2/2', '0/0', '1/1', '1/1', '0/3', '2/2']);
  const silent = financeReport({ source: 'model', answersFromKey: false, cases, direct: new Map(), extract: new Map(), now: CASES_NOW }).ways.checked; assert.equal(n(silent.groupsRight), '0/2', 'silence solves no question'); assert.equal(n(silent.all.stops), '1/1');
  const c = base('runway'), a = answerOf(c), mark = (change: (x: FinanceAnswer) => void) => { const x = structuredClone(a); change(x); return markAnswer(c, 'direct', JSON.stringify(x), CASES_NOW).mark; };
  assert.deepEqual(mark((x) => { x.inputs[0]!.value = '1.250'; }).citations, [3, 4]); assert.deepEqual(mark((x) => { x.inputs[0]!.row = '99'; }).citations, [3, 4]); assert.deepEqual(mark((x) => { x.inputs[0]!.source = 'T9'; }).citations, [3, 4]); assert.deepEqual(mark((x) => { x.inputs[0]!.role = 'other'; }).citations, [3, 4]);
  assert.equal(mark(() => {}).arithmetic, undefined, 'no own result, no arithmetic to judge');
  const steps_ = JSON.parse(scriptedAnswer(base('return'), 'extract', 'careless')) as FinanceAnswer; assert.equal(steps_.inputs.length, 7, 'one row for each step');
});

test('units and unknown results in a memorandum', () => {
  const c = base('valuation'), r = solve(c), say = (text: string, key: string, digest = r.digest) => checkMemo([{ section: 'valuation', text, figures: [{ result: digest, key }] }], [{ currency: 'EUR', result: r }], c.tables).statements[0]!.code;
  assert.equal(say('They get 2,571,428 new shares.', 'newShares'), null); assert.equal(say('They get 2,571,428 euros.', 'newShares'), 'UNIT_NOT_SHOWN'); assert.equal(say('A share costs 0.7777 EUR.', 'price'), null); assert.equal(say('They own 19.99 percent.', 'investorShare'), null); assert.equal(say('They own 19.99 parts.', 'investorShare'), 'UNIT_NOT_SHOWN');
  assert.equal(say('They own 19.99 percent.', 'investorShare', r.tablesDigest), 'RESULT_UNKNOWN'); assert.equal(say('They own 1.250 percent.', 'investorShare'), 'NUMBER_DIFFERS', 'a number that could mean two things');
  const m = base('multiples'), x = solve(m), tvpi = (text: string) => checkMemo([{ section: 'fund_fit', text, figures: [{ result: x.digest, key: 'tvpi' }] }], [{ currency: 'EUR', result: x }], m.tables).statements[0]!.code; assert.equal(tvpi('TVPI is 1.5x.'), null); assert.equal(tvpi('TVPI is 1.5 x.'), null); assert.equal(tvpi('TVPI is 1.5 EUR.'), 'UNIT_NOT_SHOWN');
});

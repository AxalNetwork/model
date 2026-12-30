import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocateBudget, cashBridge, add, sub, compare, exact, ZERO, ONE, legacyFinanceCases, financeCases, resolve, CASES_NOW, changed, table, pricedRound, settlementReceipt, yearlyReturnBp } from '../index.ts';
test('budget allocation conserves every cent under permutations and fractional weights', () => {
    for (let total = 0; total < 250; total++)
        for (const weights of [{
                a: exact(1, 3), b: exact(1, 3), c: exact(1, 3)
            }, {
                a: exact(1, 10), b: exact(9, 10), c: ZERO
            }]) {
            const budget = exact(total, 100), r = allocateBudget(budget, weights);
            assert.deepEqual(add(...Object.values(r.allocations)), budget);
            assert.deepEqual(r.residual, ZERO);
            assert.deepEqual(allocateBudget(budget, Object.fromEntries(Object.entries(weights).reverse())), r);
            assert.ok(Object.values(r.allocations).every(v => compare(v, ZERO) >= 0));
        }
    assert.deepEqual(allocateBudget(exact(1, 100), {
        a: exact(1, 2), b: exact(1, 2)
    }).allocations, {
        a: exact(1, 100), b: ZERO
    });
    for (const [budget, weights] of [[exact(1, 1000), {
                a: ONE
            }], [exact(-1), {
                a: ONE
            }], [ONE, {
                a: exact(1, 2)
            }]] as const)
        assert.throws(() => allocateBudget(budget, weights), {
            code: 'FIGURE_INVALID'
        });
});
test('cash flow conserves signed bridges and monotone operating relationships', () => {
    for (let opening = 0; opening < 40; opening++)
        for (let flow = 0; flow < 30; flow++) {
            const r = cashBridge({
                opening: exact(opening), income: [exact(flow)], costs: [exact(20)], funding: [exact(3)]
            });
            assert.deepEqual(add(r.opening, r.income, r.funding, sub(ZERO, r.costs)), r.closing);
            assert.deepEqual(add(r.closing, r.fundingGap), r.availableCash);
            const more = cashBridge({
                opening: exact(opening), income: [exact(flow + 1)], costs: [exact(20)], funding: [exact(3)]
            });
            assert.ok(compare(more.closing, r.closing) > 0);
        }
    assert.equal(cashBridge({
        opening: ONE, income: [exact(2)], costs: [ONE], funding: [ZERO]
    }).runwayMonths, null);
    assert.throws(() => cashBridge({
        opening: ONE, income: [exact(-1)], costs: [], funding: []
    }), {
        code: 'FIGURE_INVALID'
    });
});
test('monthly resolver controls preserve the 199-case archive and exact source gates', () => {
    assert.equal(legacyFinanceCases().length, 199);
    assert.equal(financeCases().length, 201);
    const c = financeCases().find(c => c.caseId === 'cash_actual')!;
    assert.equal(resolve(c.task, c.tables, CASES_NOW).values.closingCash!.value, '70');
    const missing = c.tables.map(t => changed(t, x => { x.rows = x.rows.filter(r => !(r.measure === 'fundingInflow' && r.period.from === '2026-08-01')); }));
    assert.equal(resolve(c.task, missing, CASES_NOW).code, 'INPUT_MISSING');
    const bad = c.tables.map(t => changed(t, x => { x.rows.find(r => r.label === 'Closing bank cash')!.value = '71'; }));
    assert.equal(resolve(c.task, bad, CASES_NOW).code, 'TOTAL_DIFFERS');
});
test('source authority precedes recency and explicit supersession still invalidates old inputs', () => {
    const c = financeCases().find(c => c.caseId === 'multiples')!;
    const weak = table(5, 'ledger', c.task.entity, 'Weak later figure', [['paidInCapital', 'Paid in', '99', {
                period: {
                    from: '2026-10-01', to: '2026-10-01'
                }
            }]], {
        asOf: '2026-10-01', precedence: 10, currency: 'USD'
    });
    const r = resolve(c.task, [...c.tables, weak], CASES_NOW);
    assert.equal(r.code, null);
    assert.ok(r.inputs.some(i => i.role === 'paidIn' && i.source === 'T1'));
    const stronger = changed(weak, t => { t.precedence = 60; t.currency = 'EUR'; });
    assert.equal(resolve(c.task, [...c.tables, stronger], CASES_NOW).code, 'DAYS_DIFFER');
    const superseded = c.tables.map(t => changed(t, x => { x.supersededBy = weak.sourceId; }));
    const sameDay = changed(weak, t => {
        t.rows[0]!.period = {
            from: '2026-09-30', to: '2026-09-30'
        };
    });
    assert.equal(resolve(c.task, [...superseded, sameDay], CASES_NOW).code, 'CURRENCY_DIFFERS');
});
test('monthly category totals reconcile by period and omissions cannot borrow another month total', () => {
    const c = financeCases().find(c => c.caseId === 'cash_actual')!;
    const books = c.tables.map(t => changed(t, x => {
        const costs = x.rows.filter(r => r.measure === 'operatingCosts');
        for (const r of costs) {
            r.total = true;
            x.rows.push({
                ...r, row: String(100 + Number(r.row)), total: false, item: 'people', value: '10'
            }, {
                ...r, row: String(200 + Number(r.row)), total: false, item: 'operations', value: '20'
            });
        }
    }));
    const r = resolve(c.task, books, CASES_NOW);
    assert.equal(r.code, null);
    assert.equal(r.values.costs!.value, '90');
    const missing = books.map(t => changed(t, x => { x.rows = x.rows.filter(r => !(r.item === 'operations' && r.period.from === '2026-08-01')); }));
    assert.equal(resolve(c.task, missing, CASES_NOW).code, 'TOTAL_DIFFERS');
});
test('rounded display percentages retain an explicit exact residual', () => {
    const r = pricedRound({
        holders: {
            founder: exact(2)
        }, pool: ZERO, preMoney: exact(10), investment: exact(5), poolTarget: null, safes: []
    });
    const receipt = settlementReceipt(r);
    const represented = add(...Object.values(r.parts).map(p => exact(p.n * 10000n / p.d, 100)));
    const residual = exact(BigInt(receipt.displayPercentResidual.numerator), BigInt(receipt.displayPercentResidual.denominator));
    assert.deepEqual(add(represented, residual), exact(100));
    assert.deepEqual(residual, exact(1, 100));
});
test('monthly cash support cannot silently change IRR annualization conventions', () => {
    const c = financeCases().find(c => c.caseId === 'return')!;
    assert.throws(() => resolve({
        ...c.task, step: 'month'
    }, c.tables, CASES_NOW), {
        code: 'REGISTER_INVALID'
    });
    assert.throws(() => yearlyReturnBp([exact(-100), exact(110)], 12 as 1), {
        code: 'FIGURE_INVALID'
    });
});

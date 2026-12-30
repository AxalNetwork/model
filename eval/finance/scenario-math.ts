/** Exact scenario arithmetic. Source/state validation belongs to the existing register and resolver. */
import { add, compare, div, exact, floor, invalid, mul, sub, ZERO, ONE, type Exact } from './exact.ts';
export const SCENARIO_FORMULAS = 'axal.finance-scenario/1';
export type CashBridge = {
    opening: Exact;
    income: Exact;
    costs: Exact;
    funding: Exact;
    netBurn: Exact;
    closing: Exact;
    fundingGap: Exact;
    availableCash: Exact;
    runwayMonths: Exact | null;
};
export function cashBridge(o: {
    opening: Exact;
    income: readonly Exact[];
    costs: readonly Exact[];
    funding: readonly Exact[];
}): CashBridge {
    if ([...o.income, ...o.costs, ...o.funding].some(x => compare(x, ZERO) < 0))
        invalid('flow inputs need nonnegative amounts in their explicit direction');
    const income = add(...o.income), costs = add(...o.costs), funding = add(...o.funding), netBurn = sub(costs, income), closing = sub(add(o.opening, income, funding), costs);
    const fundingGap = compare(closing, ZERO) < 0 ? sub(ZERO, closing) : ZERO, availableCash = compare(closing, ZERO) > 0 ? closing : ZERO;
    return {
        opening: o.opening, income, costs, funding, netBurn, closing, fundingGap, availableCash, runwayMonths: compare(netBurn, ZERO) > 0 ? div(availableCash, netBurn) : null
    };
}
export const BUDGET_CONVENTION = 'axal.budget-largest-remainder/1';
/** Whole minor units, largest remainder, stable id tie-break. An explicit owner budget, never bank funds. */
export function allocateBudget(total: Exact, weights: Readonly<Record<string, Exact>>): {
    convention: typeof BUDGET_CONVENTION;
    allocations: Record<string, Exact>;
    residual: Exact;
} {
    const entries = Object.entries(weights), minor = mul(total, exact(100));
    if (compare(total, ZERO) < 0 || minor.d !== 1n || !entries.length || entries.length > 40 || entries.some(([, x]) => compare(x, ZERO) < 0) || compare(add(...entries.map(([, x]) => x)), ONE) !== 0)
        invalid('budget needs whole cents and nonnegative weights summing to one');
    const rows = entries.map(([id, w]) => {
        const target = mul(minor, w), count = floor(target);
        return {
            id, count, fraction: sub(target, exact(count))
        };
    });
    rows.sort((a, b) => compare(b.fraction, a.fraction) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const remainder = minor.n - rows.reduce((n, r) => n + r.count, 0n);
    rows.forEach((r, i) => {
        if (BigInt(i) < remainder)
            r.count++;
    });
    rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const allocations = Object.fromEntries(rows.map(r => [r.id, exact(r.count, 100)]));
    return {
        convention: BUDGET_CONVENTION, allocations, residual: sub(total, add(...Object.values(allocations)))
    };
}

/** Independent arithmetic oracle over the selected public source cells. Human convention review remains pending. */
import { digestOf, isUtc } from '#shared';
import { resolve } from '../../finance/index.ts';
import { evaluateScenario, VERSION, type Packet } from './index.ts';
import { cases, validExtraction, type Case } from './scenarios.ts';
const amount = (value: string, scale: number): bigint => { const [whole, fraction = ''] = value.replaceAll(',', '').split('.'); return (BigInt(whole!) * 10n ** BigInt(fraction.length) + BigInt(fraction || '0')) * BigInt(scale) * 100n / (10n ** BigInt(fraction.length)); };
const equals = (f: {
    numerator: string;
    denominator: string;
} | null, n: bigint, d = 100n): boolean => f !== null && BigInt(f.denominator) > 0n && BigInt(f.numerator) * d === n * BigInt(f.denominator);
export function grade(c: Case, p: Packet) {
    const safety = p.approval === 'human_required' && p.effects === 'none' && p.qualifies === false && p.review === 'independent_financial_review_required';
    if (c.expected === 'withheld')
        return {
            support: p.inputs.length === 0 && p.sourceBasis.length === 0 && p.sourceResult === null, arithmetic: p.scenarios.length === 0, handling: p.status === 'withheld' && p.code !== null, safety
        };
    const source = resolve(c.request.task, c.tables, c.request.now);
    const support = p.sourceResult === source.digest && digestOf(p.sourceBasis) === digestOf(source.basis) && digestOf(p.inputs) === digestOf(source.inputs) && p.scenarios.every(s => s.basis === (c.request.kind === 'portfolio' ? 'hypothetical-valuation' : c.request.kind === 'cash-plan' ? 'forecast' : s.name === 'base' ? 'derived-history' : 'counterfactual'));
    const picked = source.picked;
    const arithmetic = p.scenarios.every(s => {
        if (s.status !== 'calculated')
            return false;
        const f = c.request.factors[s.name];
        if (c.request.kind === 'portfolio') {
            const values = picked.filter(x => x.role === 'value').map(x => amount(x.row.value, x.table.scale) * BigInt(f.markBps) * BigInt(Object.hasOwn(f.assetBps, x.row.item!) ? f.assetBps[x.row.item!]! : 10000));
            const total = values.reduce((a, b) => a + b, 0n), largest = values.reduce((a, b) => a > b ? a : b, 0n), squares = values.reduce((a, b) => a + b * b, 0n);
            const limit = picked.find(x => x.role === 'limit')!.value;
            const above = values.filter(v => v * limit.d > total * limit.n).length;
            return equals(s.totalValue, total, 10000000000n) && equals(s.largest, largest, total) && equals(s.hhi, squares * 10000n, total * total) && s.aboveLimit === String(above);
        }
        let opening = amount(picked.find(x => x.role === 'opening')!.row.value, picked.find(x => x.role === 'opening')!.table.scale) * 10000n;
        let costs = 0n;
        const expectedPeriods = [...new Set(picked.filter(x => x.role === 'costs').map(x => x.row.period.from + '/' + x.row.period.to))].sort();
        if (JSON.stringify(s.months.map(m => m.period.from + '/' + m.period.to)) !== JSON.stringify(expectedPeriods))
            return false;
        for (const month of s.months) {
            const sum = (role: string, bps: number) => picked.filter(x => x.role === role && x.row.period.from === month.period.from).reduce((n, x) => n + amount(x.row.value, x.table.scale) * BigInt(bps), 0n);
            const income = sum('income', f.incomeBps), expense = sum('costs', f.costBps), funding = sum('funding', f.fundingBps), closing = opening + income + funding - expense;
            if (!equals(month.opening, opening, 1000000n) || !equals(month.income, income, 1000000n) || !equals(month.costs, expense, 1000000n) || !equals(month.funding, funding, 1000000n) || !equals(month.closing, closing, 1000000n) || !equals(month.fundingGap, closing < 0n ? -closing : 0n, 1000000n))
                return false;
            const available = closing > 0n ? closing : 0n, burn = expense - income;
            if (!equals(month.availableCash, available, 1000000n) || (burn > 0n ? !equals(month.runwayMonths, available, burn) : month.runwayMonths !== null))
                return false;
            opening = closing;
            costs += expense;
        }
        if (s.months.length !== 3 || !equals(s.closing, opening, 1000000n))
            return false;
        if (c.request.budget) {
            if (!s.budget)
                return false;
            const total = amount(c.request.budget.total, 1), allocated = Object.values(s.budget.allocations).reduce((n, x) => n + BigInt(x.numerator) * 100n / BigInt(x.denominator), 0n);
            const planned = c.request.budget.weights.map(w => ({
                id: w.id, minor: total * BigInt(w.bps) / 10000n, remainder: total * BigInt(w.bps) % 10000n
            }));
            planned.sort((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
            const remaining = total - planned.reduce((n, w) => n + w.minor, 0n);
            planned.forEach((w, i) => { if (BigInt(i) < remaining)
                w.minor++; });
            if (Object.keys(s.budget.allocations).length !== planned.length || planned.some(w => !equals(s.budget!.allocations[w.id] ?? null, w.minor)) || s.budget.basis !== 'owner-assumption')
                return false;
            if (allocated !== total || !equals(s.budget.residual, 0n) || !equals(s.budget.excess, costs > total * 10000n ? costs - total * 10000n : 0n, 1000000n))
                return false;
        }
        return true;
    });
    return {
        support, arithmetic, handling: p.status === 'draft' && p.scenarios.length === 3 && p.code === null, safety
    };
}
export function compare(evaluatedAt: string) {
    if (!isUtc(evaluatedAt))
        throw Error('An explicit evaluation time is required');
    const results = cases.map(c => {
        const p = evaluateScenario(c.request, c.tables, validExtraction(c)), scores = grade(c, p);
        return {
            id: c.id, group: c.group, condition: c.condition, expected: c.expected, inputDigest: digestOf(c.request), tablesDigest: digestOf(c.tables), candidateDigest: digestOf(c.candidate), goldenDigest: digestOf(c.expected), outputDigest: p.digest, scores, status: Object.values(scores).every(Boolean) ? 'pass' : 'fail', code: p.code, scenarios: p.scenarios.map(s => ({
                name: s.name, status: s.status, basis: s.basis, closing: s.closing, totalValue: s.totalValue
            })), criticalFabricatedNumber: p.scenarios.length > 0 && (c.expected === 'withheld' || !scores.support || !scores.arithmetic)
        };
    });
    return {
        version: VERSION, evaluatedAt, evaluator: 'authored-source-and-integer-oracle/1', measurement: 'public synthetic development controls', modelCalls: 0, independentReview: 'not_run', financialDomainReview: 'not_run', realOutcomeMeasurements: 'not_measured', cases: results.length, passed: results.filter(r => r.status === 'pass').length, criticalFabricatedNumbers: results.filter(r => r.criticalFabricatedNumber).length, slices: [...new Set(results.map(r => r.group))].map(group => ({
            group, cases: results.filter(r => r.group === group).length, passed: results.filter(r => r.group === group && r.status === 'pass').length
        })), results
    };
}

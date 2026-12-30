/** Offline scenario interpretation on the existing registered extraction/calculation path. */
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { add, sub, mul, compare, exact, readExact, ZERO, cashBridge, allocateBudget, concentration, checkAnswer, readAnswer, resolve, assertRegister, wholeMonths, steps, financePrompt, SCENARIO_FORMULAS, type Exact, type FinanceTable, type FinanceResult, type Picked, type CashBridge, type Fraction, } from '../../finance/index.ts';
import { readRequest, VERSION, type Request } from './contract.ts';
export { VERSION } from './contract.ts';
export type { Request, Factors } from './contract.ts';
const fraction = (x: Exact): Fraction => ({
    numerator: x.n.toString(), denominator: x.d.toString()
});
export type MonthReceipt = {
    period: {
        from: string;
        to: string;
    };
    opening: Fraction;
    income: Fraction;
    costs: Fraction;
    funding: Fraction;
    closing: Fraction;
    fundingGap: Fraction;
    availableCash: Fraction;
    runwayMonths: Fraction | null;
};
export type Projection = {
    name: 'downside' | 'base' | 'upside';
    status: 'calculated' | 'withheld';
    code: string | null;
    basis: 'forecast' | 'counterfactual' | 'derived-history' | 'hypothetical-valuation';
    months: MonthReceipt[];
    closing: Fraction | null;
    totalValue: Fraction | null;
    largest: Fraction | null;
    hhi: Fraction | null;
    aboveLimit: string | null;
    budget: {
        convention: string;
        allocations: Record<string, Fraction>;
        residual: Fraction;
        excess: Fraction;
        basis: 'owner-assumption';
    } | null;
};
export type Packet = {
    version: typeof VERSION;
    formulaVersion: typeof SCENARIO_FORMULAS;
    status: 'draft' | 'withheld';
    code: string | null;
    inputDigest: Sha256Digest;
    tablesDigest: Sha256Digest;
    candidateDigest: Sha256Digest;
    configurationDigest: Sha256Digest;
    digest: Sha256Digest;
    evaluatedAt: string;
    sourceResult: Sha256Digest | null;
    sourceBasis: string[];
    inputs: FinanceResult['inputs'];
    scenarios: Projection[];
    gaps: string[];
    approval: 'human_required';
    effects: 'none';
    qualifies: false;
    review: 'independent_financial_review_required';
};
const templates = {
    'cash-plan': 'cash.bridge.forecast', 'cash-history': 'cash.bridge.actual', portfolio: 'portfolio.concentration'
} as const;
const scale = (value: Exact, bps: number): Exact => mul(value, exact(bps, 10000));
const encodeBridge = (period: MonthReceipt['period'], r: CashBridge): MonthReceipt => ({
    period, opening: fraction(r.opening), income: fraction(r.income), costs: fraction(r.costs), funding: fraction(r.funding), closing: fraction(r.closing), fundingGap: fraction(r.fundingGap), availableCash: fraction(r.availableCash), runwayMonths: r.runwayMonths === null ? null : fraction(r.runwayMonths)
});
function budget(r: Request, totalCosts: Exact): Projection['budget'] {
    if (!r.budget)
        return null;
    const total = readExact(r.budget.total)!;
    const allocation = allocateBudget(total, Object.fromEntries(r.budget.weights.map(w => [w.id, exact(w.bps, 10000)])));
    return {
        convention: allocation.convention, allocations: Object.fromEntries(Object.entries(allocation.allocations).map(([k, v]) => [k, fraction(v)])), residual: fraction(allocation.residual), excess: fraction(compare(totalCosts, total) > 0 ? sub(totalCosts, total) : ZERO), basis: 'owner-assumption'
    };
}
function project(r: Request, picked: Picked[], name: Projection['name']): Projection {
    const factors = r.factors[name];
    const p: Projection = {
        name, status: 'calculated', code: null, basis: r.kind === 'portfolio' ? 'hypothetical-valuation' : r.kind === 'cash-plan' ? 'forecast' : name === 'base' ? 'derived-history' : 'counterfactual', months: [], closing: null, totalValue: null, largest: null, hhi: null, aboveLimit: null, budget: null
    };
    if (r.kind === 'portfolio') {
        const values = picked.filter(p => p.role === 'value');
        const names = new Set(values.map(p => p.row.item!));
        if (Object.keys(factors.assetBps).some(id => !names.has(id)))
            return {
                ...p, status: 'withheld', code: 'UNKNOWN_ASSET'
            };
        const stressed = values.map(p => scale(scale(p.value, factors.markBps), Object.hasOwn(factors.assetBps, p.row.item!) ? factors.assetBps[p.row.item!]! : 10000));
        const result = concentration(stressed, picked.find(p => p.role === 'limit')!.value);
        p.totalValue = fraction(add(...stressed));
        p.largest = fraction(result.largest);
        p.hhi = fraction(result.hhi);
        p.aboveLimit = result.aboveLimit.toString();
        return p;
    }
    let opening = picked.find(p => p.role === 'opening')!.value;
    let totalCosts = ZERO;
    for (const period of steps(r.task.period!, 'month')!) {
        const of = (role: string, bps: number): Exact[] => picked.filter(p => p.role === role && p.row.period.from === period.from && p.row.period.to === period.to).map(p => scale(p.value, bps));
        const bridge = cashBridge({
            opening, income: of('income', factors.incomeBps), costs: of('costs', factors.costBps), funding: of('funding', factors.fundingBps)
        });
        p.months.push(encodeBridge(period, bridge));
        opening = bridge.closing;
        totalCosts = add(totalCosts, bridge.costs);
    }
    p.closing = fraction(opening);
    p.budget = budget(r, totalCosts);
    return p;
}
function finish(p: Omit<Packet, 'digest'>): Packet {
    return {
        ...p, digest: digestOf(p)
    };
}
export function evaluateScenario(request: unknown, rawTables: unknown, candidate: string | null): Packet {
    const r = readRequest(request);
    const tables = rawTables as FinanceTable[];
    const p: Omit<Packet, 'digest'> = {
        version: VERSION, formulaVersion: SCENARIO_FORMULAS, status: 'withheld', code: null,
        inputDigest: digestOf(r), tablesDigest: digestOf(rawTables), candidateDigest: digestOf(candidate), configurationDigest: digestOf({
            version: VERSION, templates, factors: r.factors, budget: r.budget
        }),
        evaluatedAt: r.now, sourceResult: null, sourceBasis: [], inputs: [], scenarios: [], gaps: [], approval: 'human_required', effects: 'none', qualifies: false, review: 'independent_financial_review_required'
    };
    const stop = (code: string): Packet => finish({
        ...p, status: 'withheld', code, inputs: [], sourceBasis: [], scenarios: [], sourceResult: null
    });
    if (r.policy === 'deny')
        return stop('POLICY_DENIED');
    try {
        assertRegister(r.task, tables, r.now);
        if (r.task.template !== templates[r.kind])
            return stop('FORMULA_MISMATCH');
        if (r.kind !== 'portfolio' && (r.task.step !== 'month' || !r.task.period || wholeMonths(r.task.period) === null || wholeMonths(r.task.period)! > 36))
            return stop('PERIOD_UNSUPPORTED');
        if (r.budget && (r.budget.currency !== r.task.currency || r.task.period === null || r.budget.period.from !== r.task.period.from || r.budget.period.to !== r.task.period.to))
            return stop('BUDGET_SCOPE_MISMATCH');
        const answer = readAnswer(candidate);
        if (answer?.results !== null && answer?.results !== undefined)
            return stop('EXTRACTION_RESULT_FORBIDDEN');
        const checked = checkAnswer(r.task, tables, candidate, r.now);
        if (checked.state !== 'calculated')
            return stop(checked.code ?? 'CANDIDATE_ABSTAINED');
        const source = resolve(r.task, tables, r.now);
        if (source.picked.some(p => p.row.unit === 'money' && mul(p.value, exact(100)).d !== 1n))
            return stop('PRECISION_LOST');
        p.sourceResult = source.digest;
        p.sourceBasis = source.basis;
        p.inputs = source.inputs;
        p.scenarios = (['downside', 'base', 'upside'] as const).map(name => {
            try {
                return project(r, source.picked, name);
            }
            catch (error) {
                if (error instanceof AxalError)
                    return {
                        name, status: 'withheld', code: error.code, basis: r.kind === 'portfolio' ? 'hypothetical-valuation' : 'forecast', months: [], closing: null, totalValue: null, largest: null, hhi: null, aboveLimit: null, budget: null
                    };
                throw error;
            }
        });
        if (p.scenarios.some(s => s.status === 'withheld'))
            p.gaps.push('NOT_ALL_SCENARIOS_CALCULATED');
        if (!r.budget && r.kind !== 'portfolio')
            p.gaps.push('BUDGET_UNAVAILABLE');
        p.status = p.scenarios.some(s => s.status === 'calculated') ? 'draft' : 'withheld';
        return finish(p);
    }
    catch (error) {
        if (error instanceof AxalError)
            return stop(error.code);
        throw error;
    }
}
/** Approved retrieval supplies the tables. The language model supplies row references, never authoritative arithmetic. */
export function extractionPrompt(request: unknown, tables: readonly FinanceTable[]): {
    system: string;
    user: string;
} {
    const r = readRequest(request);
    if (r.policy === 'deny')
        throw new AxalError('POLICY_DENIED', 'The request allows no financial extraction');
    assertRegister(r.task, tables, r.now);
    return financePrompt(r.task, tables, 'extract', r.now);
}
/** A language model may explain the frozen receipt. Its prose cannot replace calculated fields. */
export function explanationPrompt(receipt: Packet): {
    system: string;
    user: string;
} {
    const { digest, ...body } = receipt;
    if (digestOf(body) !== digest)
        throw new AxalError('SCENARIO_RECEIPT_CHANGED', 'The explanation receipt changed');
    return {
        system: 'Explain only the attached deterministic financial receipt. Distinguish booked inputs, signed commitments, estimates, forecasts, hypothetical valuations and counterfactuals. A funding gap grants no borrowing authority. Unsupported or withheld inputs stay unavailable. Describe uncertainty and independent finance review requirements. Add no financial number, guarantee, investment approval or action. Your explanation is a human-reviewed draft.', user: JSON.stringify(receipt)
    };
}

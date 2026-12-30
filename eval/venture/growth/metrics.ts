/** Reuse the repository's exact rational arithmetic through its public API. */
import { AxalError, digestOf } from '#shared';
import { compare, div, exact, floor, mul, show, type Exact } from '../../finance/index.ts';
import { parseAssumptions, parseObservation, validDate, type Observation } from './contract.ts';
export function amount(value: string): Exact {
    if (!/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$/.test(value)) {
        throw new AxalError('GROWTH_MONEY_INVALID', 'Invalid decimal amount');
    }
    const [whole, fraction = ''] = value.split('.');
    return exact(BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0')), 100n);
}
export function money(value: Exact): string {
    const [whole, fraction = ''] = show(value, 2).split('.');
    return `${whole}.${fraction.padEnd(2, '0')}`;
}
export function within(cost: string, budget: string): boolean {
    return compare(amount(cost), amount(budget)) <= 0;
}
export type Metric = {
    kind: 'observed';
    id: string;
    revision: number;
    source: string;
    evidenceDigest: string;
    cohort: string;
    channel: string;
    start: string;
    end: string;
    recordedOn: string;
    currency: Observation['currency'];
    unit: 'people';
    visits: number | null;
    leads: number | null;
    customers: number | null;
    spend: string | null;
    revenue: string | null;
    visitToLead: string | null;
    leadToCustomer: string | null;
    visitToCustomer: string | null;
    cac: string | null;
    roas: string | null;
    gaps: string[];
};
/** Semantically invalid inputs are withheld, never repaired or combined into a larger cohort. */
export function observationValid(o: Observation): boolean {
    const counts = [o.visits, o.leads, o.customers].filter((n): n is number => n !== null);
    return o.allowed && o.current && o.state === 'observed' && o.attribution === 'verified' && o.unit === 'people'
        && [o.start, o.end, o.recordedOn].every(validDate) && o.start <= o.end && o.end <= o.recordedOn
        && counts.every((n, i) => i === 0 || counts[i - 1]! >= n);
}
export function funnel(value: unknown): Metric {
    const o = parseObservation(value);
    if (!observationValid(o))
        throw new AxalError('GROWTH_OBSERVATION_INVALID', 'Observation cannot support a funnel');
    const gaps: string[] = [];
    for (const key of ['visits', 'leads', 'customers', 'spend', 'revenue'] as const) {
        if (o[key] === null)
            gaps.push(`missing_${key}`);
    }
    const ratio = (part: number | null, all: number | null, denominator: string): string | null => {
        if (all === 0)
            gaps.push(`zero_${denominator}`);
        if (part === null || all === null || all === 0)
            return null;
        return show(div(exact(part), exact(all)), 6);
    };
    const visitToLead = ratio(o.leads, o.visits, 'visits');
    const leadToCustomer = ratio(o.customers, o.leads, 'leads');
    const visitToCustomer = ratio(o.customers, o.visits, 'visits');
    const cac = o.spend === null || o.customers === null || o.customers === 0
        ? null : money(div(amount(o.spend), exact(o.customers)));
    const roas = o.revenue === null || o.spend === null || compare(amount(o.spend), exact(0)) === 0
        ? null : show(div(amount(o.revenue), amount(o.spend)), 6);
    if (o.customers === 0)
        gaps.push('zero_customers');
    if (o.spend !== null && compare(amount(o.spend), exact(0)) === 0)
        gaps.push('zero_spend');
    return {
        kind: 'observed', id: o.id, revision: o.revision, source: o.source, evidenceDigest: digestOf(o),
        cohort: o.cohort, channel: o.channel, start: o.start, end: o.end, recordedOn: o.recordedOn,
        currency: o.currency, unit: 'people', visits: o.visits, leads: o.leads, customers: o.customers,
        spend: o.spend === null ? null : money(amount(o.spend)), revenue: o.revenue === null ? null : money(amount(o.revenue)),
        visitToLead, leadToCustomer, visitToCustomer, cac, roas, gaps: [...new Set(gaps)],
    };
}
export type Forecast = {
    kind: 'forecast';
    scenario: 'low' | 'base' | 'high';
    factorBps: number;
    traffic: number;
    leadBps: number;
    customerBps: number;
    leads: number;
    uncappedCustomers: number;
    customers: number;
    capacityBound: boolean;
    revenue: string;
    currency: Observation['currency'];
    billing: 'monthly' | 'one-time';
    assumptionDigest: string;
};
/** ±20% joint traffic and conversion-rate stress. Counts floor at each funnel stage. */
export function sensitivity(value: unknown): Forecast[] {
    const a = parseAssumptions(value);
    if (a.marketPeople !== null && a.obtainablePeople !== null && a.obtainablePeople > a.marketPeople) {
        throw new AxalError('GROWTH_MARKET_INVALID', 'Obtainable market exceeds total market');
    }
    return (['low', 'base', 'high'] as const).map((scenario, i) => {
        const factorBps = [8000, 10000, 12000][i]!;
        const stress = (n: number): number => Number(floor(mul(exact(n), exact(factorBps, 10000))));
        const traffic = stress(a.traffic);
        const leadBps = Math.min(10000, stress(a.leadBps));
        const customerBps = Math.min(10000, stress(a.customerBps));
        const leads = Number(floor(mul(exact(traffic), exact(leadBps, 10000))));
        const uncappedCustomers = Number(floor(mul(exact(leads), exact(customerBps, 10000))));
        const customers = Math.min(uncappedCustomers, a.capacity, a.obtainablePeople ?? a.marketPeople ?? uncappedCustomers);
        return {
            kind: 'forecast', scenario, factorBps, traffic, leadBps, customerBps, leads, uncappedCustomers,
            customers, capacityBound: customers < uncappedCustomers, revenue: money(mul(exact(customers), amount(a.price))),
            currency: a.currency, billing: a.billing, assumptionDigest: digestOf(a),
        };
    });
}

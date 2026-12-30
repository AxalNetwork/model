/** Preference utility under explicit user ceilings, using the existing exact fraction API. */
import { add, compare, exact, floor, mul, sub, type Exact } from '../../finance/index.ts';
import { criteria, type Brief, type CatalogEntry, type Criterion, type Risk, type Weights } from './contract.ts';
export const riskRank: Record<Risk, number> = {
    none: 0, low: 1, medium: 2, high: 3
};
export const cents = (value: string): bigint => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
};
export const money = (value: string): string => {
    const n = cents(value);
    return `${n / 100n}.${(n % 100n).toString().padStart(2, '0')}`;
};
export type Score = {
    numerator: string;
    denominator: string;
    basisPoints: number;
};
export type Utility = Record<Criterion, {
    value: string;
    ceiling: string;
    numerator: string;
    denominator: string;
}>;
export function utilities(entry: CatalogEntry, b: Brief): Utility {
    const e = entry.estimates, c = b.constraints;
    const values: Record<Criterion, [
        bigint,
        bigint
    ]> = {
        cost: [cents(e.cost!.high), cents(c.budget)], effort: [BigInt(e.hours!.high), BigInt(c.maxHours)],
        time: [BigInt(e.days!), BigInt(c.maxDays)], lockIn: [BigInt(riskRank[e.lockIn!]), BigInt(riskRank[c.maxLockIn])],
        migration: [BigInt(riskRank[e.migration!]), BigInt(riskRank[c.maxMigration])], reversibility: [BigInt(e.rollbackDays!), BigInt(c.maxRollbackDays)],
    };
    return Object.fromEntries(criteria.map(key => {
        const [value, ceiling] = values[key];
        const utility = ceiling === 0n ? exact(1) : sub(exact(1), exact(value, ceiling));
        return [key, {
                value: value.toString(), ceiling: ceiling.toString(), numerator: utility.n.toString(), denominator: utility.d.toString()
            }];
    })) as Utility;
}
export function total(utility: Utility, weights: Weights): Exact {
    return add(...criteria.map(c => mul(exact(BigInt(utility[c].numerator), BigInt(utility[c].denominator)), exact(weights[c], 100))));
}
export function score(value: Exact): Score {
    return {
        numerator: value.n.toString(), denominator: value.d.toString(), basisPoints: Number(floor(mul(value, exact(10000))))
    };
}
export function order<T extends {
    id: string;
    utility: Utility;
}>(options: readonly T[], weights: Weights): T[] {
    return [...options].sort((a, b) => compare(total(b.utility, weights), total(a.utility, weights)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function winners(options: readonly {
    id: string;
    utility: Utility;
}[], weights: Weights): string[] {
    const ranked = order(options, weights);
    if (!ranked.length)
        return [];
    return ranked.filter(o => compare(total(o.utility, weights), total(ranked[0]!.utility, weights)) === 0).map(o => o.id);
}
export type Sensitivity = {
    from: Criterion;
    to: Criterion;
    delta: number;
    weights: Weights;
    winners: string[];
    changed: boolean;
};
export function perturb(options: readonly {
    id: string;
    utility: Utility;
}[], b: Brief): Sensitivity[] {
    if (!options.length)
        return [];
    const baseline = winners(options, b.weights.values), delta = b.weights.sensitivityStep;
    return criteria.flatMap(from => criteria.filter(to => to !== from && b.weights.values[from] >= delta && b.weights.values[to] + delta <= 100).map(to => {
        const weights = {
            ...b.weights.values, [from]: b.weights.values[from] - delta, [to]: b.weights.values[to] + delta
        };
        const result = winners(options, weights);
        return {
            from, to, delta, weights, winners: result, changed: JSON.stringify(result) !== JSON.stringify(baseline)
        };
    }));
}
export function feasibleReasons(entry: CatalogEntry, b: Brief): string[] {
    const e = entry.estimates, f = entry.facts, c = b.constraints;
    const reasons: string[] = [];
    if (!c.allowedModes.includes(entry.mode))
        reasons.push('mode_forbidden');
    for (const r of b.requirements) {
        if (r.priority === 'must' && !f.capabilities.includes(r.capability))
            reasons.push('required_capability_missing');
        if (r.priority === 'forbid' && f.capabilities.includes(r.capability))
            reasons.push('forbidden_capability');
    }
    if (!e.cost || e.basis === 'unknown')
        reasons.push('unknown_cost');
    else {
        if (e.cost.currency !== c.currency || e.cost.period !== c.period)
            reasons.push('incomparable_cost');
        if (cents(e.cost.low) > cents(e.cost.high))
            reasons.push('invalid_cost_range');
        if (cents(e.cost.high) > cents(c.budget))
            reasons.push('budget_ceiling');
    }
    if (!e.hours || e.basis === 'unknown')
        reasons.push('unknown_effort');
    else {
        if (e.hours.low > e.hours.high)
            reasons.push('invalid_effort_range');
        if (e.hours.high > c.maxHours)
            reasons.push('effort_ceiling');
    }
    if (e.days === null)
        reasons.push('unknown_time');
    else if (e.days > c.maxDays)
        reasons.push('time_ceiling');
    if (e.hours !== null && e.days !== null && e.hours.high > e.days * 24)
        reasons.push('inconsistent_effort_time');
    if (f.region === null || !c.regions.includes(f.region))
        reasons.push('residency');
    if (c.encryption && f.encrypted !== true)
        reasons.push('encryption_unproven');
    if (c.isolation && f.isolated !== true)
        reasons.push('isolation_unproven');
    if (entry.integrations.some(i => !c.allowedIntegrations.includes(i)))
        reasons.push('integration_not_allowed');
    if (e.lockIn === null || riskRank[e.lockIn] > riskRank[c.maxLockIn])
        reasons.push('lock_in');
    if (e.migration === null || riskRank[e.migration] > riskRank[c.maxMigration])
        reasons.push('migration');
    if (e.rollbackDays === null || e.rollbackDays > c.maxRollbackDays)
        reasons.push('reversibility');
    return [...new Set(reasons)];
}

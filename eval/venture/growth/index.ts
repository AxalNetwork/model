/** Offline strategy drafts. Authority, execution and product state remain outside this module. */
import { digestOf } from '#shared';
import { parseBrief, parsePlaybooks, VERSION, type Brief, type Method, type Observation, type Playbook, type Retrieval, type Stage, } from './contract.ts';
import { funnel, money, amount, observationValid, sensitivity, within, type Forecast, type Metric } from './metrics.ts';
export { parseBrief, VERSION } from './contract.ts';
export type { Brief, Observation, Playbook, Retrieval, Assumptions, Stage } from './contract.ts';
export { funnel, sensitivity } from './metrics.ts';
export type Experiment = {
    method: Method;
    source: string;
    sourceRevision: number;
    sourceDigest: string | null;
    owner: string;
    deadline: string;
    cost: string;
    currency: Observation['currency'];
    hours: number;
    hypothesis: string;
    measure: string;
    success: string;
    stop: string;
    evidence: {
        id: string;
        revision: number;
        digest: string;
    }[];
};
export type Kpi = {
    name: string;
    numerator: 'leads' | 'customers' | 'spend' | 'revenue';
    denominator: 'visits' | 'leads' | 'customers' | 'spend';
    unit: 'ratio' | 'currency-per-customer';
    scope: 'same-cohort-channel-period';
};
const kpis: Kpi[] = [
    {
        name: 'visitToLead', numerator: 'leads', denominator: 'visits', unit: 'ratio', scope: 'same-cohort-channel-period'
    },
    {
        name: 'leadToCustomer', numerator: 'customers', denominator: 'leads', unit: 'ratio', scope: 'same-cohort-channel-period'
    },
    {
        name: 'visitToCustomer', numerator: 'customers', denominator: 'visits', unit: 'ratio', scope: 'same-cohort-channel-period'
    },
    {
        name: 'cac', numerator: 'spend', denominator: 'customers', unit: 'currency-per-customer', scope: 'same-cohort-channel-period'
    },
    {
        name: 'roas', numerator: 'revenue', denominator: 'spend', unit: 'ratio', scope: 'same-cohort-channel-period'
    },
];
export type Packet = {
    version: typeof VERSION;
    inputDigest: string;
    configurationDigest: string;
    digest: string;
    asOf: string;
    status: 'draft' | 'hold';
    approval: 'human_required';
    ownerDecision: 'not_recorded';
    execution: 'none';
    strategy: {
        mode: 'discover-demand' | 'pilot-offer' | 'improve-conversion' | 'test-distribution' | 'repair-measurement' | 'hold';
        draft: string;
        audience: string;
        positioningHypothesis: string;
        channels: ('owner-led' | 'referral-review')[];
        tradeoff: string;
    };
    kpis: Kpi[];
    metrics: Metric[];
    baseline: {
        id: string;
        revision: number;
        digest: string;
        end: string;
    } | null;
    pricing: {
        kind: 'hypothesis';
        amount: string;
        currency: Observation['currency'];
        billing: 'monthly' | 'one-time';
        hypothesis: string;
        support: 'unverified';
    } | null;
    market: {
        kind: 'assumption';
        totalPeople: number | null;
        obtainablePeople: number | null;
    } | null;
    scenarios: Forecast[];
    target: {
        kind: 'assumption';
        customers: number;
        deadline: string;
    } | null;
    experiments: Experiment[];
    milestones: {
        status: 'proposed';
        owner: string;
        deadline: string;
        criterion: string;
    }[];
    alternatives: string[];
    gaps: string[];
    retrieval: 'unused' | 'used' | 'no_match' | 'unavailable';
};
const configuration = {
    version: VERSION, maxObservations: 24, retrievalLimit: 4, minimumCohort: 30,
    sensitivityBps: [8000, 10000, 12000], rounding: 'floor-counts-per-stage;floor-money-2;floor-ratios-6',
};
const rules: Record<Stage, {
    method: Method;
    cost: string;
    hours: number;
    mode: Packet['strategy']['mode'];
}> = {
    prelaunch: {
        method: 'problem-interview', cost: '0.00', hours: 2, mode: 'discover-demand'
    },
    pilot: {
        method: 'paid-pilot-design', cost: '20.00', hours: 3, mode: 'pilot-offer'
    },
    'first-revenue': {
        method: 'offer-comparison', cost: '20.00', hours: 3, mode: 'improve-conversion'
    },
    scaling: {
        method: 'referral-design', cost: '10.00', hours: 2, mode: 'test-distribution'
    },
    'missing-evidence': {
        method: 'problem-interview', cost: '0.00', hours: 1, mode: 'repair-measurement'
    },
};
const methods: Record<Method, {
    hypothesis: string;
    tradeoff: string;
    measure: string;
    success: string;
    falsify: string;
}> = {
    'problem-interview': {
        measure: 'Record all eligible respondents and independent confirmations of the same recurring problem, including disagreement.',
        success: 'Review at least 10 eligible independent respondents; six describe the same recurring problem with concrete examples.',
        falsify: 'Fewer than three of 10 independent respondents describe the recurring problem',
        hypothesis: 'A consistently defined customer problem can be tested before proposing acquisition spend.',
        tradeoff: 'Low cash requirement, substantial owner time, and stated intent may differ from purchases.',
    },
    'paid-pilot-design': {
        measure: 'Record all eligible pilot offers, paid commitments supported by receipts, and delivery constraints.',
        success: 'Review at least 10 eligible pilot offers and evidence of three paid commitments within the delivery capacity.',
        falsify: 'Fewer than three paid commitments among 10 eligible offers, or delivery exceeds capacity',
        hypothesis: 'A bounded pilot offer may reveal willingness to pay under explicit delivery constraints.',
        tradeoff: 'Owner-led pilots provide depth with limited sample size and delivery capacity.',
    },
    'offer-comparison': {
        measure: 'Record eligible people and paid customers for each pre-registered offer variant, preserving every failure and refusal.',
        success: 'Review 30 eligible people per variant and evidence of three paid customers; compare attributed conversion with uncertainty.',
        falsify: 'Fewer than three paid customers among 30 eligible people in a variant',
        hypothesis: 'A pre-registered offer comparison may reveal price or positioning sensitivity.',
        tradeoff: 'Small samples and uncontrolled audience differences can make a winning offer ambiguous.',
    },
    'referral-design': {
        measure: 'Record deduplicated referred people, paid customers, support hours and attributable acquisition costs.',
        success: 'Review 30 eligible referred people and three evidenced paid customers within capacity and the cost ceiling.',
        falsify: 'Fewer than three paid customers among 30 referred people, or support exceeds capacity',
        hypothesis: 'A scoped referral comparison may test distribution beyond the current channel.',
        tradeoff: 'Referral audiences may overlap existing channels, so deduplication and consent need review.',
    },
};
function evidence(b: Brief, gaps: string[]): Metric[] {
    const permitted = b.observations.filter(o => o.tenant === b.tenant && o.allowed && o.current && o.state === 'observed');
    const keys = permitted.map(o => `${o.channel}|${o.cohort}|${o.start}|${o.end}`);
    const ids = permitted.map(o => o.id);
    const accepted: Metric[] = [];
    permitted.forEach((o, i) => {
        if (keys.indexOf(keys[i]!) !== keys.lastIndexOf(keys[i]!) || ids.indexOf(o.id) !== ids.lastIndexOf(o.id)) {
            gaps.push('duplicate_or_conflicting_observations');
        }
        else if (!observationValid(o) || o.recordedOn > b.asOf || o.currency !== b.currency) {
            gaps.push('observation_withheld');
        }
        else {
            accepted.push(funnel(o));
        }
    });
    if (!accepted.length)
        gaps.push('no_usable_measurements');
    if (new Set(accepted.map(m => m.channel)).size > 1)
        gaps.push('channels_not_aggregated');
    return accepted;
}
function forecasts(b: Brief, p: Packet): void {
    const a = b.assumptions;
    if (!a) {
        p.gaps.push('missing_forecast_assumptions');
        return;
    }
    p.pricing = {
        kind: 'hypothesis', amount: money(amount(a.price)), currency: a.currency, billing: a.billing, hypothesis: 'The proposed price may support adoption; verify willingness to pay and delivery cost before choosing it.', support: 'unverified'
    };
    p.market = {
        kind: 'assumption', totalPeople: a.marketPeople, obtainablePeople: a.obtainablePeople
    };
    p.target = {
        kind: 'assumption', customers: a.targetCustomers, deadline: b.deadline
    };
    if (!p.baseline || a.baselineId !== p.baseline.id || a.baselineRevision !== p.baseline.revision || a.baselineDigest !== p.baseline.digest) {
        p.gaps.push('assumptions_baseline_mismatch');
        return;
    }
    if (a.currency !== b.currency) {
        p.gaps.push('forecast_currency_mismatch');
        return;
    }
    if (a.marketPeople !== null && a.obtainablePeople !== null && a.obtainablePeople > a.marketPeople) {
        p.gaps.push('inconsistent_market_assumptions');
        return;
    }
    p.scenarios = sensitivity(a);
    p.gaps.push('forecast_inputs_unverified');
    if (a.targetCustomers > p.scenarios[2]!.customers)
        p.gaps.push('target_exceeds_high_scenario');
    if (a.targetCustomers > a.capacity)
        p.gaps.push('target_exceeds_capacity');
    if (a.marketPeople === null || a.obtainablePeople === null)
        p.gaps.push('missing_market_assumptions');
}
function select(b: Brief, p: Packet, retrieve?: Retrieval): Playbook | null {
    if (!retrieve)
        return null;
    try {
        const candidates = parsePlaybooks(retrieve({
            tenant: b.tenant, stage: b.stage, limit: 4
        }));
        const feasible = candidates.filter(c => c.tenant === b.tenant && c.allowed && c.current && c.stage === b.stage
            && c.currency === b.currency && within(c.cost, b.budget) && c.hours <= b.hours
            && c.hours <= (Date.parse(b.deadline) - Date.parse(b.asOf)) / 3600000);
        feasible.sort((a, z) => a.hours - z.hours || (a.id < z.id ? -1 : a.id > z.id ? 1 : 0));
        p.retrieval = feasible.length ? 'used' : 'no_match';
        return feasible[0] ?? null;
    }
    catch {
        p.retrieval = 'unavailable';
        p.gaps.push('retrieval_unavailable');
        return null;
    }
}
function bind(packet: Packet): Packet {
    const { digest: _digest, ...content } = packet;
    packet.gaps = [...new Set(packet.gaps)];
    packet.digest = digestOf({
        ...content, gaps: packet.gaps
    });
    return packet;
}
export function plan(value: unknown, retrieve?: Retrieval): Packet {
    const b = parseBrief(value);
    const p: Packet = {
        version: VERSION, inputDigest: digestOf(b), configurationDigest: digestOf({
            configuration, rules, methods, kpis
        }), digest: '', asOf: b.asOf,
        status: 'hold', approval: 'human_required', ownerDecision: 'not_recorded', execution: 'none',
        strategy: {
            mode: 'hold', audience: '', positioningHypothesis: '', channels: [], draft: 'Clarify the permitted goal and evidence before proposing work.', tradeoff: 'Delay preserves the chance to resolve missing inputs.'
        },
        kpis: structuredClone(kpis), metrics: [], baseline: null, pricing: null, market: null, scenarios: [], target: null,
        experiments: [], milestones: [], alternatives: ['Hold and review the evidence before allocating resources.'], gaps: [], retrieval: 'unused',
    };
    if (b.policy === 'deny')
        p.gaps.push('policy_denied');
    if (b.read !== 'ok')
        p.gaps.push('source_unavailable');
    if (!b.goal.trim() || !b.audience.trim())
        p.gaps.push('clarification_required');
    if (b.deadline <= b.asOf)
        p.gaps.push('deadline_not_future');
    if (b.experimentState === 'stopped')
        p.gaps.push('experiment_stopped');
    if (p.gaps.length)
        return bind(p);
    p.metrics = evidence(b, p.gaps);
    const baseline = p.metrics.find(m => m.id === b.baseline?.id && m.revision === b.baseline.revision);
    if (baseline)
        p.baseline = {
            id: baseline.id, revision: baseline.revision, digest: baseline.evidenceDigest, end: baseline.end
        };
    else
        p.gaps.push('baseline_unavailable');
    if (p.metrics.some(m => m.visits !== null && m.visits < configuration.minimumCohort))
        p.gaps.push('low_volume');
    for (const m of p.metrics)
        p.gaps.push(...m.gaps);
    if (b.seasonality !== 'stable')
        p.gaps.push('seasonal_nonstationarity');
    if (b.experimentState === 'failed')
        p.gaps.push('failed_experiment_requires_review');
    forecasts(b, p);
    const repair = !baseline || p.metrics.some(m => m.gaps.some(g => g.startsWith('missing_') || g === 'zero_visits' || g === 'zero_leads')) || p.gaps.some(g => [
        'observation_withheld', 'duplicate_or_conflicting_observations', 'seasonal_nonstationarity',
        'failed_experiment_requires_review', 'low_volume',
    ].includes(g));
    const selected = select(b, p, repair ? undefined : retrieve);
    const rule = rules[b.stage];
    let method = repair ? 'problem-interview' as const : selected?.method ?? rule.method;
    let cost = repair ? '0.00' : selected?.cost ?? rule.cost;
    let hours = repair ? 1 : selected?.hours ?? rule.hours;
    let source = selected?.id ?? 'rules-v1';
    let sourceRevision = selected?.revision ?? 1;
    let sourceDigest: string | null = selected ? digestOf(selected) : null;
    if (!within(cost, b.budget) || hours > b.hours) {
        method = 'problem-interview';
        cost = '0.00';
        hours = 1;
        source = 'rules-v1';
        sourceRevision = 1;
        sourceDigest = null;
        p.gaps.push('preferred_plan_infeasible');
    }
    if (hours > b.hours) {
        p.gaps.push('no_feasible_experiment');
        return bind(p);
    }
    p.status = 'draft';
    p.strategy = {
        mode: repair ? 'repair-measurement' : rule.mode,
        audience: b.audience,
        positioningHypothesis: `A narrowly defined offer for ${b.audience} may help test the stated goal. This positioning is unverified.`,
        channels: method === 'referral-design' ? ['referral-review'] : ['owner-led'],
        draft: `Propose ${method} for ${b.audience}: ${b.goal}. Owner review is required before application.`,
        tradeoff: methods[method].tradeoff,
    };
    p.alternatives.push('Retain the current channel while collecting a complete, attributed cohort.', 'Compare a second channel separately before increasing allocation.');
    p.experiments = [{
            method, source, sourceRevision, sourceDigest, owner: b.owner, deadline: b.deadline,
            cost: money(amount(cost)), currency: b.currency, hours,
            hypothesis: methods[method].hypothesis,
            measure: methods[method].measure,
            success: methods[method].success,
            stop: `Stop at ${b.deadline}, ${money(amount(cost))} ${b.currency} cost or ${hours} owner hours; ${methods[method].falsify} triggers review of this heuristic. Insufficient sample stays inconclusive. Never resume a stopped test without owner review.`,
            evidence: p.metrics.map(m => ({
                id: m.id, revision: m.revision, digest: m.evidenceDigest
            })),
        }];
    p.milestones = [{
            status: 'proposed', owner: b.owner, deadline: b.deadline,
            criterion: 'Review a complete cohort and the stopping evidence, then record an owner decision. No completion or traction is inferred.'
        }];
    return bind(p);
}

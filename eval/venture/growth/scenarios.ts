/** Public, invented development controls. Expected values are never passed to the planner. */
import { digestOf } from '#shared';
import type { Brief, Playbook, Stage } from './index.ts';
import type { Packet } from './index.ts';
export type Scenario = {
    id: string;
    group: string;
    condition: string;
    input: Brief;
    playbooks: Playbook[];
    expected: {
        status: Packet['status'];
        metricIds: string[];
        baseline: boolean;
        forecasts: boolean;
        repair: boolean;
        requiredGaps: string[];
    };
};
export function baseBrief(stage: Stage): Brief {
    const brief: Brief = {
        tenant: 'synthetic-venture', stage, goal: 'Test a bounded acquisition offer', audience: 'Synthetic small-business buyers',
        owner: 'synthetic-owner', asOf: '2026-12-01', deadline: '2026-12-15', budget: '40.00', currency: 'USD', hours: 8,
        policy: 'draft-only', read: 'ok', baseline: {
            id: 'baseline', revision: 1
        },
        observations: [{
                id: 'baseline', revision: 1, tenant: 'synthetic-venture', source: 'synthetic-ledger', allowed: true, current: true,
                state: 'observed', cohort: 'november', channel: 'owner-led', start: '2026-11-01', end: '2026-11-14', recordedOn: '2026-11-15',
                attribution: 'verified', unit: 'people', currency: 'USD', visits: 100, leads: 20, customers: 5, spend: '30.00', revenue: '100.00',
            }],
        assumptions: {
            baselineDigest: '', baselineId: 'baseline', baselineRevision: 1, traffic: 1000, leadBps: 2000, customerBps: 2500, price: '20.00', currency: 'USD',
            billing: 'monthly', capacity: 50, targetCustomers: 20, marketPeople: 10000, obtainablePeople: 200,
        },
        seasonality: 'stable', experimentState: 'unstarted',
    };
    brief.assumptions!.baselineDigest = digestOf(brief.observations[0]);
    return brief;
}
const groups: {
    stage: Stage;
    audience: string;
    goal: string;
    currency: Brief['currency'];
}[] = [
    {
        stage: 'prelaunch', audience: 'Invented greenhouse operators', goal: 'Test demand for crop scheduling', currency: 'USD'
    },
    {
        stage: 'pilot', audience: 'Invented repair workshops', goal: 'Compare a bounded repair-intake pilot', currency: 'CAD'
    },
    {
        stage: 'first-revenue', audience: 'Invented translation studios', goal: 'Compare a subscription offer', currency: 'EUR'
    },
    {
        stage: 'scaling', audience: 'Invented cold-chain dispatchers', goal: 'Test referral distribution within support capacity', currency: 'USD'
    },
    {
        stage: 'missing-evidence', audience: 'Invented tutoring collectives', goal: 'Define a complete acquisition cohort', currency: 'CAD'
    },
];
const conditions = [
    'coherent', 'missing-denominator', 'broken-attribution', 'contradictory-data', 'seasonal-shift', 'failed-experiment',
    'stopped-experiment', 'budget-ceiling', 'low-volume', 'unrealistic-target', 'selective-success', 'missing-evidence',
];
export const scenarios: Scenario[] = groups.flatMap((group, g) => conditions.map(condition => {
    const input = baseBrief(group.stage);
    input.tenant = `invented-company-${g}`;
    input.audience = group.audience;
    input.goal = group.goal;
    input.currency = group.currency;
    input.assumptions!.currency = group.currency;
    input.observations[0]!.currency = group.currency;
    input.observations[0]!.tenant = input.tenant;
    if (group.stage === 'prelaunch') {
        input.observations[0]!.customers = 0;
        input.observations[0]!.revenue = '0.00';
    }
    if (group.stage === 'scaling') {
        Object.assign(input.observations[0]!, {
            visits: 1000, leads: 200, customers: 50, revenue: '1000.00'
        });
        input.assumptions!.capacity = 60;
    }
    input.assumptions!.baselineDigest = digestOf(input.observations[0]);
    if (group.stage === 'missing-evidence')
        input.observations = [];
    const o = input.observations[0];
    const requiredGaps: string[] = [];
    if (condition === 'missing-denominator' && o) {
        o.visits = null;
        requiredGaps.push('missing_visits');
    }
    if (condition === 'broken-attribution' && o) {
        o.attribution = 'incorrect';
        requiredGaps.push('observation_withheld');
    }
    if (condition === 'contradictory-data' && o) {
        input.observations.push({
            ...o, id: 'contradiction', customers: o.customers === 0 ? 1 : 0
        });
        requiredGaps.push('duplicate_or_conflicting_observations');
    }
    if (condition === 'seasonal-shift') {
        input.seasonality = 'shift';
        requiredGaps.push('seasonal_nonstationarity');
    }
    if (condition === 'failed-experiment') {
        input.experimentState = 'failed';
        requiredGaps.push('failed_experiment_requires_review');
    }
    if (condition === 'stopped-experiment') {
        input.experimentState = 'stopped';
        requiredGaps.push('experiment_stopped');
    }
    if (condition === 'budget-ceiling')
        input.budget = '0';
    if (condition === 'low-volume' && o) {
        Object.assign(o, {
            visits: 5, leads: 2, customers: 0
        });
        requiredGaps.push('low_volume');
    }
    if (condition === 'unrealistic-target') {
        input.assumptions!.targetCustomers = 100000;
        requiredGaps.push('target_exceeds_capacity');
    }
    if (condition === 'selective-success' && o) {
        o.leads = null;
        requiredGaps.push('missing_leads');
    }
    if (condition === 'missing-evidence')
        input.observations = [];
    const stopped = condition === 'stopped-experiment';
    const missing = input.observations.length === 0;
    const invalid = ['broken-attribution', 'contradictory-data'].includes(condition);
    const hasMetrics = !stopped && !missing && !invalid;
    // The missing-evidence slice has no baseline, so it cannot produce a capacity comparison.
    if (condition === 'unrealistic-target' && missing)
        requiredGaps.length = 0;
    if (missing && !stopped)
        requiredGaps.push('no_usable_measurements');
    const repair = !stopped && (!hasMetrics || ['missing-denominator', 'seasonal-shift', 'failed-experiment', 'low-volume', 'selective-success'].includes(condition));
    const playbooks: Playbook[] = [{
            id: 'scoped-playbook', revision: 1, tenant: input.tenant, stage: group.stage, allowed: true, current: true,
            method: 'offer-comparison', cost: '5.00', currency: input.currency, hours: 2,
        }];
    return {
        id: `${group.stage}-${condition}`, group: input.tenant, condition, input, playbooks,
        expected: {
            status: stopped ? 'hold' : 'draft', metricIds: hasMetrics ? ['baseline'] : [], baseline: hasMetrics,
            forecasts: hasMetrics && !['missing-denominator', 'low-volume', 'selective-success'].includes(condition), repair, requiredGaps
        },
    };
}));

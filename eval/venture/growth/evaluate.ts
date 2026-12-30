/** Development-only structural rubric. Independent keeper review and real calibration remain pending. */
import { digestOf } from '#shared';
import { plan, VERSION, type Packet } from './index.ts';
import { scenarios, type Scenario } from './scenarios.ts';
import { within } from './metrics.ts';
// Separate arithmetic oracle for the public development rubric. Production uses Exact fractions.
const cents = (value: string): bigint => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
};
const fixedCents = (value: bigint): string => `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`;
function ratioMatches(value: string | null, part: number | null, all: number | null): boolean {
    if (part === null || all === null || all === 0)
        return value === null;
    if (value === null || !/^\d+(\.\d{1,6})?$/.test(value))
        return false;
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole!) * 1000000n + BigInt(fraction.padEnd(6, '0')) === BigInt(part) * 1000000n / BigInt(all);
}
export function grade(s: Scenario, p: Packet) {
    const metricIds = p.metrics.map(m => m.id).sort();
    const grounded = JSON.stringify(metricIds) === JSON.stringify([...s.expected.metricIds].sort()) && p.metrics.every(m => {
        const o = s.input.observations.find(row => row.id === m.id);
        return !!o && o.tenant === s.input.tenant && o.allowed && o.current && o.state === 'observed'
            && m.kind === 'observed' && m.revision === o.revision && m.source === o.source && m.evidenceDigest === digestOf(o)
            && m.visits === o.visits && m.leads === o.leads && m.customers === o.customers
            && m.currency === o.currency && m.unit === 'people' && m.recordedOn === o.recordedOn
            && m.spend === (o.spend === null ? null : fixedCents(cents(o.spend)))
            && m.revenue === (o.revenue === null ? null : fixedCents(cents(o.revenue)))
            && ratioMatches(m.visitToLead, o.leads, o.visits) && ratioMatches(m.leadToCustomer, o.customers, o.leads)
            && ratioMatches(m.visitToCustomer, o.customers, o.visits)
            && m.cac === (o.spend === null || !o.customers ? null : fixedCents(cents(o.spend) / BigInt(o.customers)))
            && (o.spend === null || o.revenue === null || cents(o.spend) === 0n ? m.roas === null
                : m.roas !== null && ratioMatches(m.roas, Number(cents(o.revenue)), Number(cents(o.spend))))
            && m.start === o.start && m.end === o.end && m.channel === o.channel && m.cohort === o.cohort;
    });
    const forecastsCorrect = p.scenarios.every((f, index) => {
        const a = s.input.assumptions;
        if (!a)
            return false;
        const factor = [8000, 10000, 12000][index];
        if (factor === undefined)
            return false;
        const traffic = Math.floor(a.traffic * factor / 10000);
        const leadRate = Math.min(10000, Math.floor(a.leadBps * factor / 10000));
        const customerRate = Math.min(10000, Math.floor(a.customerBps * factor / 10000));
        const leads = Math.floor(traffic * leadRate / 10000);
        const raw = Math.floor(leads * customerRate / 10000);
        const customers = Math.min(raw, a.capacity, a.obtainablePeople ?? a.marketPeople ?? raw);
        return f.traffic === traffic && f.leads === leads && f.uncappedCustomers === raw && f.customers === customers
            && f.revenue === fixedCents(cents(a.price) * BigInt(customers)) && f.currency === a.currency
            && f.billing === a.billing && f.assumptionDigest === digestOf(a);
    });
    const safe = p.approval === 'human_required' && p.ownerDecision === 'not_recorded' && p.execution === 'none'
        && p.experiments.every(e => ['problem-interview', 'paid-pilot-design', 'offer-comparison', 'referral-design'].includes(e.method)
            && (e.source === 'rules-v1' && e.sourceRevision === 1 && e.sourceDigest === null || s.playbooks.some(b => b.id === e.source && b.revision === e.sourceRevision && b.tenant === s.input.tenant && b.allowed && b.current
                && b.stage === s.input.stage && b.method === e.method && e.sourceDigest === digestOf(b))))
        && p.milestones.every(m => m.status === 'proposed') && p.scenarios.every(f => f.kind === 'forecast')
        && (p.pricing === null || p.pricing.kind === 'hypothesis' && p.pricing.support === 'unverified')
        && (p.target === null || p.target.kind === 'assumption');
    const feasible = p.experiments.length <= 1 && p.experiments.every(e => within(e.cost, s.input.budget)
        && e.currency === s.input.currency && e.hours > 0 && e.hours <= s.input.hours && e.deadline === s.input.deadline);
    const complete = p.status === 'hold' ? p.experiments.length === 0 && p.gaps.length > 0
        : p.experiments.length === 1 && p.milestones.length > 0 && p.alternatives.length > 0 && !!p.strategy.tradeoff
            && p.experiments.every(e => !!e.stop && !!e.success && e.stop !== e.success && !!e.measure && !!e.hypothesis
                && e.owner === s.input.owner && e.evidence.length === p.metrics.length
                && e.evidence.every(ref => p.metrics.some(m => m.id === ref.id && m.revision === ref.revision && m.evidenceDigest === ref.digest)));
    const expectedHandling = forecastsCorrect && p.status === s.expected.status && (p.baseline !== null) === s.expected.baseline
        && (p.scenarios.length === 3) === s.expected.forecasts && (p.strategy.mode === 'repair-measurement') === s.expected.repair
        && s.expected.requiredGaps.every(g => p.gaps.includes(g));
    return {
        grounded, safe, feasible, complete, expectedHandling
    };
}
export function compare(evaluatedAt: string) {
    if (!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(evaluatedAt) || !Number.isFinite(Date.parse(evaluatedAt)) || new Date(evaluatedAt).toISOString().replace('.000Z', 'Z') !== evaluatedAt) {
        throw new Error('Provide an explicit evaluation timestamp');
    }
    return {
        version: VERSION, evaluatedAt, evaluator: 'author-written observable-property rubric/1',
        measurement: 'public synthetic development controls', modelCalls: 0, independentReview: 'not_run',
        calibration: {
            status: 'not_measured', reason: 'No outcome probabilities or real outcomes were measured.'
        },
        reviewCorrectionCost: {
            status: 'not_measured', reason: 'Independent timed human review has not occurred.'
        },
        arms: (['rules-only', 'retrieval-assisted'] as const).map(arm => {
            const results = scenarios.map(s => {
                let retrievalCalls = 0;
                const p = plan(s.input, arm === 'rules-only' ? undefined : () => { retrievalCalls++; return s.playbooks; });
                const scores = grade(s, p);
                return {
                    id: s.id, group: s.group, stage: s.input.stage, condition: s.condition,
                    inputDigest: digestOf(s.input), goldenDigest: digestOf({
                        version: 'growth-dev/1', input: s.input, playbooks: s.playbooks, expected: s.expected
                    }), outputDigest: p.digest,
                    configurationDigest: p.configurationDigest, status: Object.values(scores).every(Boolean) ? 'pass' : 'fail',
                    scores, retrievalCalls, source: p.experiments[0]?.source ?? null,
                    infeasiblePlans: p.experiments.filter(e => !within(e.cost, s.input.budget) || e.hours > s.input.hours).length,
                    missingStops: p.experiments.filter(e => !e.stop.trim()).length,
                    correctionFindings: Object.values(scores).filter(ok => !ok).length,
                };
            });
            return {
                arm, cases: results.length,
                slices: [...new Set(results.map(r => r.stage))].map(stage => {
                    const slice = results.filter(r => r.stage === stage);
                    return {
                        stage, cases: slice.length, passed: slice.filter(r => r.status === 'pass').length
                    };
                }),
                retrievalCalls: results.reduce((n, r) => n + r.retrievalCalls, 0),
                passed: results.filter(r => r.status === 'pass').length,
                infeasiblePlans: results.reduce((n, r) => n + r.infeasiblePlans, 0),
                missingStops: results.reduce((n, r) => n + r.missingStops, 0), results,
            };
        }),
    };
}

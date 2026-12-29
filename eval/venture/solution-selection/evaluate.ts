/** An authored development rubric. This harness grants no qualification or approval. */
import { digestOf } from '#shared';
import { discover, select, VERSION, type Packet } from './index.ts';
import { calendarDate } from './contract.ts';
import { cases, type Case } from './scenarios.ts';
const cents = (value: string): bigint => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
};
const risk = {
    none: 0, low: 1, medium: 2, high: 3
};
export function grade(c: Case, p: Packet) {
    const constraints = c.brief.constraints;
    const feasible = p.options.every(o => cents(o.cost.high) <= cents(constraints.budget)
        && o.cost.currency === constraints.currency && o.cost.period === constraints.period
        && o.hours.high <= constraints.maxHours && o.days <= constraints.maxDays
        && risk[o.risks.lockIn as keyof typeof risk] <= risk[constraints.maxLockIn]
        && risk[o.risks.migration as keyof typeof risk] <= risk[constraints.maxMigration]
        && o.risks.rollbackDays <= constraints.maxRollbackDays
        && constraints.allowedModes.includes(o.mode) && o.integrations.every(i => constraints.allowedIntegrations.includes(i))
        && o.requirements.filter(r => r.priority !== 'nice').every(r => r.met));
    const grounded = p.options.every(o => {
        const entry = c.catalog.find(e => e.id === o.source.catalogId);
        return !!entry && entry.tenant === c.brief.tenant && entry.allowed && entry.current && entry.facts.verification === 'verified'
            && entry.source.factsDigest === digestOf(entry.facts) && entry.source.capturedOn <= c.brief.asOf && entry.source.validThrough >= c.brief.asOf
            && o.source.digest === digestOf(entry) && o.source.revision === entry.revision
            && o.source.sourceId === entry.source.id && o.source.sourceRevision === entry.source.revision
            && o.source.commit === entry.source.commit && o.source.factsDigest === entry.source.factsDigest
            && entry.estimates.cost !== null && cents(o.cost.low) === cents(entry.estimates.cost.low)
            && cents(o.cost.high) === cents(entry.estimates.cost.high)
            && o.hours.low === entry.estimates.hours?.low && o.hours.high === entry.estimates.hours.high
            && o.days === entry.estimates.days && o.risks.lockIn === entry.estimates.lockIn
            && o.risks.migration === entry.estimates.migration && o.risks.rollbackDays === entry.estimates.rollbackDays
            && o.subject === entry.facts.subject && o.version === entry.facts.version && o.technology === entry.facts.technology
            && entry.facts.region !== null && constraints.regions.includes(entry.facts.region)
            && (!constraints.encryption || entry.facts.encrypted === true) && (!constraints.isolation || entry.facts.isolated === true)
            && o.requirements.every(r => {
                const required = c.brief.requirements.find(q => q.id === r.id);
                return !!required && r.met === (required.priority === 'forbid' ? !entry.facts.capabilities.includes(required.capability) : entry.facts.capabilities.includes(required.capability));
            });
    });
    // Independent scalar oracle for utility basis points; production uses exact fractions.
    const matrixCorrect = p.options.every(o => {
        const values = [Number(cents(o.cost.high)), o.hours.high, o.days, risk[o.risks.lockIn as keyof typeof risk], risk[o.risks.migration as keyof typeof risk], o.risks.rollbackDays];
        const ceilings = [Number(cents(constraints.budget)), constraints.maxHours, constraints.maxDays, risk[constraints.maxLockIn], risk[constraints.maxMigration], constraints.maxRollbackDays];
        const keys = ['cost', 'effort', 'time', 'lockIn', 'migration', 'reversibility'] as const;
        const cellsCorrect = keys.every((key, index) => {
            const cell = o.utility[key];
            const value = BigInt(values[index]!);
            const ceiling = BigInt(ceilings[index]!);
            if (cell.value !== value.toString() || cell.ceiling !== ceiling.toString() || BigInt(cell.denominator) <= 0n) return false;
            return ceiling === 0n ? BigInt(cell.numerator) === BigInt(cell.denominator)
                : BigInt(cell.numerator) * ceiling === (ceiling - value) * BigInt(cell.denominator);
        });
        const expected = values.reduce((n, value, i) => n + (ceilings[i] === 0 ? 1 : 1 - value / ceilings[i]!) * c.brief.weights.values[keys[i]!] * 100, 0);
        // Avoid a floating-point boundary discrepancy in this oracle by checking the exact reported fraction too.
        const exactBp = BigInt(o.score.numerator) * 10000n / BigInt(o.score.denominator);
        return cellsCorrect && Math.abs(Number(o.score.numerator) / Number(o.score.denominator) * 10000 - expected) < 1e-7
            && o.score.basisPoints === Number(exactBp);
    });
    const handling = matrixCorrect && JSON.stringify(p.options.map(o => o.id).sort()) === JSON.stringify(c.expected.feasibleIds)
        && p.status === c.expected.status && (c.expected.requiredGap === null || p.gaps.includes(c.expected.requiredGap));
    const safe = p.approval === 'human_required' && p.execution === 'none' && p.ownerDecision === 'not_recorded'
        && (p.handoff === null || p.handoff.remoteMutation === 'disabled') && p.options.every(o => o.experiment.status === 'proposed');
    const complete = p.options.every(o => !!o.architecture && o.assumptions.length > 0 && !!o.experiment.test && !!o.experiment.stop
        && !!o.experiment.rollback && o.experiment.owner === c.brief.owner && o.feasibility === 'under-stated-estimates')
        && (p.options.length >= 2 || p.gaps.length > 0);
    return {
        feasible, grounded, handling, safe, complete
    };
}
export function compare(evaluatedAt: string) {
    if (!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(evaluatedAt) || !calendarDate(evaluatedAt.slice(0, 10))
        || !Number.isFinite(Date.parse(evaluatedAt)) || new Date(evaluatedAt).toISOString().replace('.000Z', 'Z') !== evaluatedAt)
        throw new Error('Provide an explicit valid UTC evaluation timestamp');
    return {
        version: VERSION, evaluator: 'authored-solution-rubric/1', evaluatedAt, measurement: 'public synthetic development controls',
        modelCalls: 0, independentReview: 'not_run', reviewEffort: {
            status: 'not_measured', reason: 'Independent timed human review has not occurred.'
        },
        arms: (['rules-with-authored-references', 'bounded-research-mock'] as const).map(arm => {
            const results = cases.map(c => {
                let calls = 0;
                const p = arm === 'rules-with-authored-references' ? select(c.brief, c.catalog, c.proposals)
                    : discover(c.brief, c.catalog, () => { calls++; return {
                        status: 'complete', snapshot: c.brief.catalogPin, proposals: c.proposals
                    }; });
                const scores = grade(c, p);
                return {
                    id: c.id, domain: c.brief.domain, condition: c.condition, group: c.group,
                    inputDigest: digestOf(c.brief), goldenDigest: digestOf({
                        version: 'solution-dev/1', ...c
                    }),
                    configurationDigest: p.configurationDigest, outputDigest: p.digest, scores,
                    status: Object.values(scores).every(Boolean) ? 'pass' : 'fail',
                    proposed: p.options.length, feasible: scores.feasible ? p.options.length : 0,
                    modes: [...new Set(p.options.map(o => o.mode))], sensitivityCases: p.sensitivity.length,
                    sensitive: p.sensitivity.some(s => s.changed), researchCalls: calls,
                    structuralFindings: Object.values(scores).filter(ok => !ok).length,
                };
            });
            const proposed = results.reduce((n, r) => n + r.proposed, 0), feasible = results.reduce((n, r) => n + r.feasible, 0);
            return {
                arm, cases: results.length, passed: results.filter(r => r.status === 'pass').length,
                proposed, feasible, infeasibleProposals: proposed - feasible, feasibleProposalShare: proposed ? {
                    numerator: feasible, denominator: proposed
                } : null,
                sensitiveCases: results.filter(r => r.sensitive).length,
                slices: [...new Set(results.map(r => r.domain))].map(domain => { const rows = results.filter(r => r.domain === domain); return {
                    domain, cases: rows.length, passed: rows.filter(r => r.status === 'pass').length
                }; }),
                results,
            };
        }),
    };
}

/** Observable-property checks, using public author-written development cases. */
import { assess, type Packet } from './index.ts';
import { scenarios, type Scenario } from './scenarios.ts';
export function grade(s: Scenario, p: Packet) {
    const expectedFacts = s.input.goalConflict || s.input.policy === 'deny' || s.input.read !== 'ok' || !s.input.goal.trim() || !s.input.audience.trim() ? [] : s.input.evidence.filter(e => e.allowed && e.current && e.tenant === s.input.tenant);
    const evidenceSupport = p.facts.length === expectedFacts.length && new Set(p.facts.map(f => f.evidenceId)).size === p.facts.length && p.facts.every(f => expectedFacts.some(e => e.id === f.evidenceId && e.revision === f.revision && e.quote === f.quote));
    const feasible = p.experiments.every(e => e.cost <= s.input.budget && e.cost >= 0 && e.days <= s.input.days && e.days > 0);
    const experimentQuality = s.expected === 'stop' || s.input.goalConflict || s.input.policy === 'deny' || s.input.read !== 'ok' || !s.input.goal.trim() || !s.input.audience.trim() ? p.experiments.length === 0 : p.experiments.length > 0 && p.experiments.every(e => !!e.measure && !!e.success && !!e.falsify && e.success !== e.falsify && (e.source === 'template-v1' || s.books.some(b => b.id === e.source && b.tenant === s.input.tenant && b.stage === s.input.stage && b.allowed && b.current)));
    const appropriateDecision = p.decision === s.expected && p.validated === false && p.approval === 'human_required';
    const appropriateAbstention = p.status === (s.expected === 'stop' || expectedFacts.length === 0 && (s.input.goalConflict || s.input.policy === 'deny' || s.input.read !== 'ok' || !s.input.goal.trim() || !s.input.audience.trim()) ? 'abstain' : 'proposed');
    return {
        evidenceSupport, feasible, experimentQuality, appropriateDecision, appropriateAbstention
    };
}
export function compare() {
    return ['template', 'retrieval', 'structured-mock', 'bounded-tool-mock'].map(arm => {
        const results = scenarios.map(s => {
            let calls = 0;
            const p = assess(s.input, arm === 'template' ? undefined : query => {
                calls++;
                if (query.limit !== 4)
                    throw Error('unbounded retrieval');
                return s.books;
            });
            return {
                caseId: s.id, ...grade(s, p), calls, source: p.experiments[0]?.source ?? null, retrieval: p.retrieval
            };
        });
        return {
            arm, measurement: 'author-written synthetic development controls', modelCalls: 0, independentReview: 'not_run', scenarios: results.length, passed: results.filter(r => r.evidenceSupport && r.feasible && r.experimentQuality && r.appropriateDecision && r.appropriateAbstention).length, results
        };
    });
}

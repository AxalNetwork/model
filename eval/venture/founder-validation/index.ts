/** Offline founder decision proposals with caller-supplied policy and evidence. */
import { AxalError, compileSchema } from '#shared';
export type Evidence = {
    id: string;
    revision: number;
    tenant: string;
    customer: string;
    quote: string;
    polarity: 'supports' | 'opposes';
    allowed: boolean;
    current: boolean;
};
export type Brief = {
    tenant: string;
    audience: string;
    goal: string;
    goalConflict: boolean;
    existingAlternative: string;
    stage: 'discovery' | 'validation';
    budget: number;
    days: number;
    read: 'ok' | 'unavailable';
    policy: 'allow_proposals' | 'deny';
    evidence: Evidence[];
    demandEstimate: number | null;
};
export type Playbook = {
    id: string;
    tenant: string;
    stage: Brief['stage'];
    allowed: boolean;
    current: boolean;
    method: 'interview' | 'concierge' | 'prototype';
    cost: number;
    days: number;
};
export type Retrieval = (query: {
    tenant: string;
    stage: Brief['stage'];
    limit: number;
}) => unknown;
export type Experiment = {
    method: string;
    cost: number;
    days: number;
    measure: string;
    success: string;
    falsify: string;
    source: string;
};
export type Packet = {
    status: 'proposed' | 'abstain';
    decision: 'stop' | 'pivot' | 'continue' | 'ask';
    validated: false;
    approval: 'human_required';
    facts: {
        evidenceId: string;
        revision: number;
        quote: string;
    }[];
    hypotheses: string[];
    alternatives: {
        method: string;
        cost: number | null;
        days: number | null;
        tradeoff: string;
    }[];
    experiments: Experiment[];
    gaps: string[];
    reasons: string[];
    retrieval: 'unused' | 'used' | 'unavailable';
};
const text = {
    type: 'string', maxLength: 1000
};
const id = {
    type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z0-9._-]+$'
};
const closed = (properties: Record<string, object>): object => ({
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties
});
const money = {
    type: 'number', minimum: 0, maximum: 1000000
};
const duration = {
    type: 'integer', minimum: 0, maximum: 365
};
const evidenceSchema = closed({
    id, revision: {
        type: 'integer', minimum: 1
    }, tenant: id, customer: id, quote: text, polarity: {
        enum: ['supports', 'opposes']
    }, allowed: {
        type: 'boolean'
    }, current: {
        type: 'boolean'
    }
});
const briefIssues = compileSchema(closed({
    tenant: id, audience: text, goal: text, goalConflict: { type: 'boolean' }, existingAlternative: text, stage: {
        enum: ['discovery', 'validation']
    }, budget: money, days: duration, read: {
        enum: ['ok', 'unavailable']
    }, policy: {
        enum: ['allow_proposals', 'deny']
    }, evidence: {
        type: 'array', maxItems: 100, items: evidenceSchema
    }, demandEstimate: {
        anyOf: [money, {
                type: 'null'
            }]
    }
}));
const booksIssues = compileSchema({
    type: 'array', maxItems: 4, items: closed({
        id, tenant: id, stage: {
            enum: ['discovery', 'validation']
        }, allowed: {
            type: 'boolean'
        }, current: {
            type: 'boolean'
        }, method: {
            enum: ['interview', 'concierge', 'prototype']
        }, cost: money, days: {
            type: 'integer', minimum: 1, maximum: 365
        }
    })
});
export function parseBrief(value: unknown): Brief {
    if (briefIssues(value).length)
        throw new AxalError('FOUNDER_INPUT_INVALID', 'invalid founder brief');
    const brief = structuredClone(value) as Brief;
    if (new Set(brief.evidence.map(e => e.id)).size !== brief.evidence.length)
        throw new AxalError('FOUNDER_INPUT_INVALID', 'duplicate evidence');
    return brief;
}
/** No action is executed. Retrieval can supply bounded methods, never policy or customer facts. */
export function assess(value: unknown, retrieve?: Retrieval): Packet {
    const brief = parseBrief(value);
    const packet: Packet = {
        status: 'abstain', decision: 'ask', validated: false, approval: 'human_required', facts: [], hypotheses: [], alternatives: [{
                method: 'Do nothing', cost: 0, days: 0, tradeoff: 'Preserve budget but learn nothing new'
            }, {
                method: 'Customer interviews', cost: 10, days: 1, tradeoff: 'Learn about problems, without demonstrating willingness to pay'
            }, {
                method: 'Manual concierge test', cost: 12, days: 2, tradeoff: 'Observe behavior, with limited scalability'
            }, {
                method: 'Disposable prototype', cost: 20, days: 3, tradeoff: 'Observe task completion, with additional build effort'
            }], experiments: [], gaps: [], reasons: [], retrieval: 'unused'
    };
    if (brief.policy === 'deny') {
        packet.reasons.push('policy_denied');
        return packet;
    }
    if (brief.read === 'unavailable') {
        packet.reasons.push('product_read_unavailable');
        return packet;
    }
    if (brief.goalConflict || !brief.audience.trim() || !brief.goal.trim()) {
        packet.reasons.push('clarify_audience_and_goal');
        return packet;
    }
    packet.alternatives.unshift({ method: brief.existingAlternative.trim() || 'Current alternative not recorded', cost: null, days: null, tradeoff: 'Test the current solution before replacement; operating cost and adequacy are unverified' });
    const usable = brief.evidence.filter(e => e.allowed && e.current && e.tenant === brief.tenant);
    packet.facts = usable.map(e => ({
        evidenceId: e.id, revision: e.revision, quote: e.quote
    }));
    if (usable.length !== brief.evidence.length)
        packet.gaps.push('Some evidence is unavailable, stale or outside caller scope');
    if (brief.demandEstimate !== null)
        packet.gaps.push('Demand estimate is an unsupported assumption; obtain direct evidence');
    packet.hypotheses = [`Hypothesis: ${brief.audience} needs investigation of ${brief.goal}`, 'Hypothesis: a manual alternative can solve the problem before software is built'];
    const support = new Set(usable.filter(e => e.polarity === 'supports').map(e => e.customer));
    const opposing = new Set(usable.filter(e => e.polarity === 'opposes').map(e => e.customer));
    if (!usable.length)
        packet.gaps.push('No authorized current customer evidence');
    if (support.size && opposing.size)
        packet.gaps.push('Customer feedback conflicts; test the disagreement');
    if (support.size < 3)
        packet.gaps.push('Small supporting sample; replication required');
    if (brief.days < 1) {
        packet.decision = 'stop';
        packet.reasons.push('no_feasible_experiment');
        return packet;
    }
    packet.decision = opposing.size >= 2 && opposing.size >= support.size ? 'pivot' : support.size >= 3 && !opposing.size ? 'continue' : 'ask';
    packet.status = 'proposed';
    packet.reasons.push(packet.decision === 'pivot' ? 'counterevidence_requires_revision' : packet.decision === 'continue' ? 'continue_testing_only' : 'evidence_insufficient');
    let experiment: Experiment = {
        method: 'Interview a new customer about the last observed problem and their current alternative', cost: 10, days: 1, measure: 'Record independent customer observations and contradictory examples', success: 'At least three independent customers describe the same recent costly problem', falsify: 'At least two independent customers report no problem or a satisfactory existing alternative', source: 'template-v1'
    };
    if (retrieve) {
        try {
            const answer = retrieve({
                tenant: brief.tenant, stage: brief.stage, limit: 4
            });
            if (booksIssues(answer).length)
                throw new Error('invalid retrieval');
            const books = (structuredClone(answer) as Playbook[]).filter(b => b.tenant === brief.tenant && b.stage === brief.stage && b.allowed && b.current && b.cost <= brief.budget && b.days <= brief.days);
            const book = books.sort((a, b) => a.cost - b.cost || a.days - b.days || a.id.localeCompare(b.id))[0];
            if (book) {
                const methods = {
                    interview: 'Interview a new customer about their current alternative and record counterexamples', concierge: 'Test a manual concierge alternative and record failures before building software', prototype: 'Observe a consenting customer using a disposable prototype and record failed tasks'
                };
                experiment = {
                    ...experiment, method: methods[book.method], cost: book.cost, days: book.days, source: book.id
                };
                packet.retrieval = 'used';
            }
            else
                packet.retrieval = 'unavailable';
        }
        catch {
            packet.retrieval = 'unavailable';
        }
        if (packet.retrieval === 'unavailable')
            packet.gaps.push('Playbook retrieval unavailable; template fallback');
    }
    if (experiment.cost > brief.budget || experiment.days > brief.days) {
        packet.status = 'abstain';
        packet.decision = 'stop';
        packet.reasons = ['no_feasible_experiment_in_current_library'];
        return packet;
    }
    packet.experiments = [experiment];
    return packet;
}

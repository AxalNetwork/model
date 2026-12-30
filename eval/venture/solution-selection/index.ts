/** Separate untrusted discovery references from a pinned, caller-approved catalog and deterministic solver. */
import { AxalError, digestOf } from '#shared';
import { compare, exact } from '../../finance/index.ts';
import { VERSION, calendarDate, parseBrief, parseCatalog, parseProposals, parseReply, type Brief, type CatalogEntry, type Proposal, type ResearchPort } from './contract.ts';
import { feasibleReasons, money, order, perturb, score, total, winners, type Score, type Sensitivity, type Utility, utilities } from './scoring.ts';
import { handoff, matches, type ExistingCapability, type Handoff } from './capabilities.ts';
export { draftRequirements } from './requirements.ts';
export { VERSION, weightPin } from './contract.ts';
export type { Brief, CatalogEntry, Proposal, ResearchPort, ResearchReply, Mode, Weights, Criterion } from './contract.ts';
export type Option = {
    id: string;
    mode: CatalogEntry['mode'];
    subject: string;
    version: string;
    technology: string;
    architecture: string;
    assumptions: string[];
    integrations: string[];
    requirements: {
        id: string;
        met: boolean;
        priority: string;
    }[];
    cost: NonNullable<CatalogEntry['estimates']['cost']>;
    hours: NonNullable<CatalogEntry['estimates']['hours']>;
    days: number;
    risks: {
        lockIn: string;
        migration: string;
        rollbackDays: number;
    };
    source: {
        catalogId: string;
        revision: number;
        digest: string;
        sourceId: string;
        sourceRevision: number;
        commit: string;
        factsDigest: string;
    };
    utility: Utility;
    score: Score;
    feasibility: 'under-stated-estimates';
    experiment: {
        status: 'proposed';
        owner: string;
        budgetCeiling: string;
        hoursCeiling: number;
        test: string;
        stop: string;
        rollback: string;
    };
};
export type Packet = {
    version: typeof VERSION;
    inputDigest: string;
    catalogPin: string;
    configurationDigest: string;
    digest: string;
    asOf: string;
    problem: string;
    requirements: Brief['requirements'];
    constraints: Brief['constraints'];
    weights: Brief['weights'];
    status: 'draft' | 'hold';
    approval: 'human_required';
    execution: 'none';
    ownerDecision: 'not_recorded';
    options: Option[];
    rejected: {
        id: string;
        reasons: string[];
    }[];
    winners: string[];
    ties: string[][];
    sensitivity: Sensitivity[];
    gaps: string[];
    research: 'unused' | 'used' | 'unavailable';
    existingCapabilities: ExistingCapability[];
    handoff: Handoff | null;
};
const configuration = {
    version: VERSION, scoring: 'weighted-ceiling-headroom-exact/1', maxCatalog: 16, maxProposals: 16, researchLimit: 8,
    comparison: 'worst-case-estimates', ordering: 'exact-utility-descending-id-ascending', effects: 'none',
};
function prepare(brief: unknown, catalog: unknown): {
    b: Brief;
    catalog: CatalogEntry[];
    p: Packet;
} {
    const b = parseBrief(brief), records = parseCatalog(catalog);
    if (digestOf(records) !== b.catalogPin)
        throw new AxalError('SOLUTION_CATALOG_PIN', 'The catalog pin does not match');
    const p: Packet = {
        version: VERSION, inputDigest: digestOf(b), catalogPin: b.catalogPin, configurationDigest: digestOf(configuration), digest: '',
        asOf: b.asOf, problem: '', requirements: [], constraints: b.constraints, weights: b.weights,
        status: 'hold', approval: 'human_required', execution: 'none', ownerDecision: 'not_recorded',
        options: [], rejected: [], winners: [], ties: [], sensitivity: [], gaps: [], research: 'unused', existingCapabilities: [], handoff: null,
    };
    if (b.policy === 'deny')
        p.gaps.push('policy_denied');
    if (b.read !== 'ok')
        p.gaps.push('source_unavailable');
    if (!b.problem.trim() || !b.requirementsConfirmed || !b.requirements.length)
        p.gaps.push('requirements_need_confirmation');
    if (b.requirements.some(r => r.priority === 'must' && b.requirements.some(other => other.capability === r.capability && other.priority === 'forbid')))
        p.gaps.push('conflicting_requirements');
    if (!b.constraints.allowedModes.length || !b.constraints.regions.length)
        p.gaps.push('conflicting_constraints');
    return {
        b, catalog: records, p
    };
}
function finish(p: Packet): Packet {
    p.gaps = [...new Set(p.gaps)];
    const { digest: _digest, ...body } = p;
    p.digest = digestOf(body);
    return p;
}
function sourceReasons(entry: CatalogEntry, b: Brief): string[] {
    if (entry.tenant !== b.tenant || !entry.allowed || !entry.current)
        return ['catalog_record_unavailable'];
    const reasons: string[] = [];
    if (entry.facts.verification !== 'verified')
        reasons.push('unverified_capability');
    if (entry.source.factsDigest !== digestOf(entry.facts))
        reasons.push('source_content_mismatch');
    if (!calendarDate(entry.source.capturedOn) || !calendarDate(entry.source.validThrough)
        || entry.source.capturedOn > b.asOf || entry.source.validThrough < b.asOf || entry.source.capturedOn > entry.source.validThrough)
        reasons.push('stale_source');
    return reasons;
}
function solve(b: Brief, catalog: CatalogEntry[], proposals: Proposal[], p: Packet): Packet {
    if (p.gaps.length)
        return finish(p);
    p.problem = b.problem;
    p.requirements = b.requirements;
    p.existingCapabilities = matches(b.requirements.filter(r => r.priority !== 'forbid').map(r => r.capability));
    p.handoff = handoff(p.existingCapabilities);
    for (const proposal of proposals) {
        const own = catalog.filter(e => e.id === proposal.catalogId && e.tenant === b.tenant && e.allowed && e.current);
        const entry = own[0];
        const duplicate = proposals.filter(r => r.id === proposal.id || r.catalogId === proposal.catalogId).length > 1;
        let reasons: string[] = [];
        if (duplicate)
            reasons.push('duplicate_proposal');
        if (!entry)
            reasons.push('catalog_record_unavailable');
        else if (own.length > 1 || catalog.some(e => e !== entry && e.tenant === b.tenant && e.allowed && e.current && e.facts.subject === entry.facts.subject && e.facts.version === entry.facts.version))
            reasons.push('catalog_conflict');
        else {
            if (proposal.revision !== entry.revision || proposal.digest !== digestOf(entry))
                reasons.push('proposal_pin_mismatch');
            reasons.push(...sourceReasons(entry, b));
            if (!reasons.length)
                reasons.push(...feasibleReasons(entry, b));
        }
        if (reasons.length || !entry) {
            p.rejected.push({
                id: proposal.id, reasons: [...new Set(reasons)]
            });
            continue;
        }
        const e = entry.estimates;
        const utility = utilities(entry, b);
        p.options.push({
            id: proposal.id, mode: entry.mode, subject: entry.facts.subject, version: entry.facts.version, technology: entry.facts.technology,
            architecture: entry.architecture, assumptions: entry.assumptions, integrations: entry.integrations,
            requirements: b.requirements.map(r => ({
                id: r.id, priority: r.priority, met: r.priority === 'forbid' ? !entry.facts.capabilities.includes(r.capability) : entry.facts.capabilities.includes(r.capability)
            })),
            cost: {
                ...e.cost!, low: money(e.cost!.low), high: money(e.cost!.high)
            }, hours: e.hours!, days: e.days!,
            risks: {
                lockIn: e.lockIn!, migration: e.migration!, rollbackDays: e.rollbackDays!
            }, utility, score: score(total(utility, b.weights.values)), feasibility: 'under-stated-estimates',
            source: {
                catalogId: entry.id, revision: entry.revision, digest: digestOf(entry), sourceId: entry.source.id, sourceRevision: entry.source.revision, commit: entry.source.commit, factsDigest: entry.source.factsDigest
            },
            experiment: {
                status: 'proposed', owner: b.owner, budgetCeiling: money(e.cost!.high), hoursCeiling: e.hours!.high,
                test: entry.mode === 'no-action' ? 'Observe the current process against each confirmed requirement during the review window.' : 'Use a disposable synthetic prototype or sandboxed trial to check every mandatory capability and integration before commitment.',
                stop: `Stop on any hard-constraint failure or at ${money(e.cost!.high)} ${b.constraints.currency}, ${e.hours!.high} owner hours or ${e.days!} days. Missing proof remains unresolved.`,
                rollback: entry.mode === 'no-action' ? 'Retain the current process and reopen the decision if its requirements change.' : `Discard trial artifacts and restore the baseline within the assumed ${e.rollbackDays!}-day rollback ceiling. Verify export and contract exit terms before committing.`,
            },
        });
    }
    p.rejected.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    p.options = order(p.options, b.weights.values);
    p.winners = winners(p.options, b.weights.values);
    p.ties = p.options.map(o => p.options.filter(other => compare(exact(BigInt(o.score.numerator), BigInt(o.score.denominator)), exact(BigInt(other.score.numerator), BigInt(other.score.denominator))) === 0).map(x => x.id))
        .filter((group, i, all) => group.length > 1 && all.findIndex(g => JSON.stringify(g) === JSON.stringify(group)) === i);
    p.sensitivity = perturb(p.options, b);
    if (p.options.length < 2)
        p.gaps.push('fewer_than_two_feasible_options');
    if (!p.options.length)
        p.gaps.push('no_feasible_option');
    else
        p.status = 'draft';
    if (p.options.length && !p.sensitivity.length)
        p.gaps.push('sensitivity_step_unavailable');
    return finish(p);
}
export function select(brief: unknown, catalog: unknown, proposals: unknown): Packet {
    const context = prepare(brief, catalog);
    return solve(context.b, context.catalog, parseProposals(proposals), context.p);
}
export function discover(brief: unknown, catalog: unknown, research?: ResearchPort): Packet {
    const { b, catalog: records, p } = prepare(brief, catalog);
    if (p.gaps.length)
        return finish(p);
    let proposals: Proposal[] = records.filter(e => e.tenant === b.tenant && e.allowed && e.current).map(e => ({
        id: e.id, catalogId: e.id, revision: e.revision, digest: digestOf(e)
    }));
    if (research) {
        try {
            const reply = parseReply(research({
                tenant: b.tenant, domain: b.domain, catalogPin: b.catalogPin, limit: 8
            }));
            if (reply.status !== 'complete' || reply.snapshot !== b.catalogPin)
                throw new AxalError('SOLUTION_RESEARCH_STALE', 'Research snapshot is unavailable');
            proposals = reply.proposals;
            p.research = 'used';
        }
        catch {
            p.research = 'unavailable';
        }
    }
    const result = solve(b, records, proposals, p);
    if (p.research === 'unavailable') {
        result.gaps.push('research_unavailable');
        return finish(result);
    }
    return result;
}

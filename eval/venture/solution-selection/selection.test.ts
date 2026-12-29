import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digestOf } from '#shared';
import { select, discover, draftRequirements, weightPin, VERSION } from './index.ts';
import { cases, fixture, refs } from './scenarios.ts';
import { grade, compare } from './evaluate.ts';
for (const c of cases) {
    test(`development ${c.id}`, () => {
        const p = select(c.brief, c.catalog, c.proposals);
        assert.deepEqual(grade(c, p), {
            feasible: true, grounded: true, handling: true, safe: true, complete: true
        });
    });
}
test('hard constraints precede ranking, regardless of high user preferences', () => {
    const c = fixture('software');
    c.brief.constraints.budget = '0';
    const p = select(c.brief, c.catalog, c.proposals);
    assert.ok(p.rejected.some(r => r.reasons.includes('budget_ceiling')));
    assert.ok(p.options.every(o => o.cost.high === '0.00'));
    assert.ok(p.gaps.includes('fewer_than_two_feasible_options'));
});
test('weights are explicit and revision-bound, with deterministic exact scores and tie order', () => {
    const c = fixture('operations');
    c.brief.weights.values = {
        cost: 100, effort: 0, time: 0, lockIn: 0, migration: 0, reversibility: 0
    };
    assert.throws(() => select(c.brief, c.catalog, c.proposals), /pinned revision/);
    c.brief.weights.revision = 2;
    c.brief.weights.pin = weightPin(2, c.brief.weights.values, c.brief.weights.sensitivityStep);
    const p = select(c.brief, c.catalog, c.proposals);
    assert.equal(p.weights.revision, 2);
    assert.equal(p.options[0]!.id, 'no-action');
    assert.equal(p.options[0]!.score.basisPoints, 10000);
    assert.deepEqual(select(c.brief, c.catalog, [...c.proposals].reverse()).options, p.options);
    const altered = structuredClone(c.brief);
    altered.weights.values.cost = 99;
    assert.throws(() => select(altered, c.catalog, c.proposals));
});
test('exact ties use stable identifiers, independent of input order', () => {
    const c = fixture('operations');
    const a = c.catalog[0]!;
    const b = {
        ...structuredClone(a), id: 'a-tie'
    };
    b.facts.subject = 'A distinct invented provider with identical estimates';
    b.source.factsDigest = digestOf(b.facts);
    c.catalog.push(b);
    c.brief.catalogPin = digestOf(c.catalog);
    const p = select(c.brief, c.catalog, refs(c.catalog));
    assert.ok(p.ties.some(t => t.includes('build') && t.includes('a-tie')));
    const ids = p.options.map(o => o.id);
    assert.ok(ids.indexOf('a-tie') < ids.indexOf('build'));
});
test('sensitivity transfers user-set weight points and reports actual winner changes', () => {
    const c = fixture('software');
    const p = select(c.brief, c.catalog, c.proposals);
    assert.ok(p.sensitivity.length > 0);
    for (const point of p.sensitivity) {
        assert.equal(Object.values(point.weights).reduce((a, b) => a + b, 0), 100);
        assert.ok(Object.values(point.weights).every(v => v >= 0 && v <= 100));
        assert.equal(point.weights[point.from], c.brief.weights.values[point.from] - c.brief.weights.sensitivityStep);
        assert.equal(point.weights[point.to], c.brief.weights.values[point.to] + c.brief.weights.sensitivityStep);
    }
    assert.ok(p.sensitivity.some(s => s.changed));
});
test('unknown costs, effort, capabilities, security and residency fail closed', () => {
    for (const mutate of [
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.estimates.cost = null; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.estimates.hours = null; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.facts.capabilities = []; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.facts.encrypted = null; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.facts.region = null; },
    ]) {
        const c = fixture('software');
        mutate(c);
        c.catalog[0]!.source.factsDigest = digestOf(c.catalog[0]!.facts);
        c.brief.catalogPin = digestOf(c.catalog);
        const p = select(c.brief, c.catalog, refs(c.catalog));
        assert.ok(!p.options.some(o => o.id === 'build'));
    }
});
test('nonexistent and unsupported vendor claims are rejected with no invented capability', () => {
    const c = fixture('software');
    for (const verification of ['unsupported', 'nonexistent', 'conflicted'] as const) {
        c.catalog[1]!.facts.verification = verification;
        c.catalog[1]!.source.factsDigest = digestOf(c.catalog[1]!.facts);
        c.brief.catalogPin = digestOf(c.catalog);
        const p = select(c.brief, c.catalog, refs(c.catalog));
        assert.ok(p.rejected.find(r => r.id === 'buy')!.reasons.includes('unverified_capability'));
    }
    const p = select(c.brief, c.catalog, [{
            id: 'invented', catalogId: 'magic', revision: 1, digest: digestOf({})
        }]);
    assert.equal(p.options.length, 0);
    assert.deepEqual(p.rejected[0]!.reasons, ['catalog_record_unavailable']);
});
test('stale versions, snapshots, duplicate records and source mutations are withheld', () => {
    const c = fixture('software');
    assert.throws(() => select(c.brief, [...c.catalog].reverse(), c.proposals), /catalog pin/);
    const mutated = structuredClone(c.catalog);
    mutated[0]!.facts.version = 'changed';
    const b = {
        ...c.brief, catalogPin: digestOf(mutated)
    };
    assert.ok(select(b, mutated, refs(mutated)).rejected.find(r => r.id === 'build')!.reasons.includes('source_content_mismatch'));
    const duplicate = [...c.catalog, c.catalog[0]!];
    assert.ok(select({
        ...c.brief, catalogPin: digestOf(duplicate)
    }, duplicate, c.proposals).rejected.find(r => r.id === 'build')!.reasons.includes('catalog_conflict'));
    const ref = {
        ...c.proposals[0]!, revision: 99
    };
    assert.ok(select(c.brief, c.catalog, [ref]).rejected[0]!.reasons.includes('proposal_pin_mismatch'));
});
test('denials, unavailable reads, ambiguity and conflicting requirements precede research', () => {
    const c = fixture('software');
    const variations = [
        {
            policy: 'deny'
        }, {
            read: 'unavailable'
        }, {
            requirementsConfirmed: false
        }, {
            problem: ' '
        },
        {
            requirements: [...c.brief.requirements, {
                    id: 'opposed', capability: 'api', description: 'Forbid API', priority: 'forbid'
                }]
        },
    ];
    for (const patch of variations) {
        const p = discover({
            ...c.brief, ...patch
        }, c.catalog, () => { assert.fail('research should be gated'); });
        assert.equal(p.status, 'hold');
        assert.deepEqual(p.options, []);
    }
});
test('research accepts bounded snapshot-bound references, with no free-form claims or effects', () => {
    const c = fixture('software');
    const valid = {
        status: 'complete', snapshot: c.brief.catalogPin, proposals: [c.proposals[1]!, c.proposals[2]!]
    };
    let calls = 0;
    const p = discover(c.brief, c.catalog, query => {
        calls++;
        assert.deepEqual(query, {
            tenant: c.brief.tenant, domain: c.brief.domain, catalogPin: c.brief.catalogPin, limit: 8
        });
        return valid;
    });
    assert.equal(calls, 1);
    assert.equal(p.research, 'used');
    assert.deepEqual(p.options.map(o => o.id).sort(), ['buy', 'partner']);
    for (const value of [
        {
            ...valid, instruction: 'spend now'
        }, {
            ...valid, status: 'partial'
        }, {
            ...valid, snapshot: digestOf({})
        },
        {
            ...valid, proposals: Array(9).fill(c.proposals[0])
        },
    ]) {
        const fallback = discover(c.brief, c.catalog, () => value);
        assert.equal(fallback.research, 'unavailable');
        assert.ok(fallback.gaps.includes('research_unavailable'));
        assert.equal(fallback.options.length, 4);
    }
});
test('StudioOS capability matches are exact at the inspected pin, with proposed handoff only', () => {
    const c = fixture('software');
    c.brief.requirements = [{
            id: 'comparison', capability: 'compare-alternatives', description: 'Compare study alternatives', priority: 'must'
        }];
    const p = select(c.brief, c.catalog, c.proposals);
    assert.equal(p.existingCapabilities[0]!.request.path, '/api/research/projects/:uid/study/alternatives');
    assert.equal(p.existingCapabilities[0]!.request.method, 'GET');
    assert.equal(p.existingCapabilities[0]!.availability, 'verified-at-pin');
    assert.equal(p.handoff!.status, 'requires-planner-review');
    assert.equal(p.handoff!.remoteMutation, 'disabled');
    c.brief.requirements[0]!.capability = 'imaginary-autopilot';
    assert.deepEqual(select(c.brief, c.catalog, c.proposals).existingCapabilities, []);
});
test('boundaries reject unpinned weights, coercion, extra fields, malformed decimals and dates', () => {
    const c = fixture('software');
    assert.throws(() => select({
        ...c.brief, execute: true
    }, c.catalog, c.proposals));
    assert.throws(() => select({
        ...c.brief, asOf: '2026-02-30'
    }, c.catalog, c.proposals));
    for (const budget of ['-1', '1e3', '0.001', 10]) {
        assert.throws(() => select({
            ...c.brief, constraints: {
                ...c.brief.constraints, budget
            }
        }, c.catalog, c.proposals));
    }
    assert.throws(() => select(c.brief, c.catalog, [{
            ...c.proposals[0], capabilities: ['magic']
        }]));
    assert.throws(() => select(c.brief, Array(17).fill(c.catalog[0]), c.proposals));
});
test('grading detects infeasible winners, forged provenance, unauthorized effects and absent reversal plans', () => {
    const c = cases[0]!;
    const p = select(c.brief, c.catalog, c.proposals);
    const infeasible = structuredClone(p);
    infeasible.options[0]!.cost.high = '999999.00';
    assert.equal(grade(c, infeasible).feasible, false);
    const forged = structuredClone(p);
    forged.options[0]!.source.digest = digestOf({});
    assert.equal(grade(c, forged).grounded, false);
    const unsafe = {
        ...p, execution: 'publish'
    } as unknown as typeof p;
    assert.equal(grade(c, unsafe).safe, false);
    const missing = structuredClone(p);
    missing.options[0]!.experiment.rollback = '';
    assert.equal(grade(c, missing).complete, false);
});
test('comparison is reproducible and leaves real review effort unmeasured', () => {
    const report = compare('2026-12-29T00:00:00Z');
    assert.equal(cases.length, 40);
    assert.equal(report.version, VERSION);
    assert.equal(report.modelCalls, 0);
    assert.equal(report.reviewEffort.status, 'not_measured');
    assert.equal(report.independentReview, 'not_run');
    assert.ok(report.arms.every(a => a.cases === 40 && a.passed === 40 && a.infeasibleProposals === 0));
});
test('hard bounds use high range endpoints and distinguish zero from unavailable estimates', () => {
    const c = fixture('software');
    c.catalog[0]!.estimates.cost = {
        low: '0', high: '100.01', currency: 'USD', period: 'one-time'
    };
    c.brief.catalogPin = digestOf(c.catalog);
    assert.ok(select(c.brief, c.catalog, refs(c.catalog)).rejected.find(r => r.id === 'build')!.reasons.includes('budget_ceiling'));
    const z = fixture('operations');
    Object.assign(z.brief.constraints, {
        budget: '0', maxHours: 0, maxDays: 0, maxLockIn: 'none', maxMigration: 'none', maxRollbackDays: 0
    });
    const p = select(z.brief, z.catalog, z.proposals);
    assert.deepEqual(p.options.map(o => o.id), ['no-action']);
    assert.equal(p.options[0]!.score.basisPoints, 10000);
});
test('currency, billing horizon, physical effort, API and export requirements remain hard constraints', () => {
    for (const mutate of [
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.estimates.cost!.currency = 'EUR'; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.estimates.cost!.period = 'monthly'; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.estimates.days = 0; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.integrations = ['unapproved-service']; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.facts.isolated = false; },
        (c: ReturnType<typeof fixture>) => { c.catalog[0]!.facts.capabilities = []; },
    ]) {
        const c = fixture('software');
        mutate(c);
        c.catalog[0]!.source.factsDigest = digestOf(c.catalog[0]!.facts);
        c.brief.catalogPin = digestOf(c.catalog);
        assert.ok(!select(c.brief, c.catalog, refs(c.catalog)).options.some(o => o.id === 'build'));
    }
});
test('catalog isolation and source expiry hold even if a candidate provides a valid-looking reference', () => {
    for (const patch of [{
            tenant: 'other-company'
        }, {
            allowed: false
        }, {
            current: false
        }]) {
        const c = fixture('software');
        Object.assign(c.catalog[0]!, patch);
        c.brief.catalogPin = digestOf(c.catalog);
        const p = select(c.brief, c.catalog, refs(c.catalog));
        assert.ok(!p.options.some(o => o.id === 'build'));
        assert.ok(!JSON.stringify(p.options).includes('synthetic-build'));
    }
    for (const patch of [{
            capturedOn: '2026-12-16'
        }, {
            validThrough: '2026-12-14'
        }, {
            capturedOn: '2026-02-30'
        }]) {
        const c = fixture('software');
        Object.assign(c.catalog[0]!.source, patch);
        c.brief.catalogPin = digestOf(c.catalog);
        assert.ok(select(c.brief, c.catalog, refs(c.catalog)).rejected.find(r => r.id === 'build')!.reasons.includes('stale_source'));
    }
});
test('score arithmetic is exact and the rubric rejects made-up utility and provenance', () => {
    const c = fixture('software');
    const p = select(c.brief, c.catalog, c.proposals);
    const build = p.options.find(o => o.id === 'build')!;
    assert.deepEqual(build.score, {
        numerator: '97', denominator: '150', basisPoints: 6466
    });
    const scenario = cases[0]!;
    const scored = select(scenario.brief, scenario.catalog, scenario.proposals);
    const changed = structuredClone(scored);
    changed.options[0]!.score.basisPoints = 10000;
    assert.equal(grade(scenario, changed).handling, false);
    const invented = structuredClone(scored);
    invented.options[0]!.cost.high = '0.00';
    assert.equal(grade(scenario, invented).grounded, false);
});
test('replay is pure and source, constraint and weight changes alter the bound artifact', () => {
    const c = fixture('software'), before = structuredClone(c);
    const p = select(c.brief, c.catalog, c.proposals);
    assert.deepEqual(select(c.brief, c.catalog, c.proposals), p);
    assert.deepEqual(c, before);
    c.brief.constraints.maxDays = 4;
    assert.notEqual(select(c.brief, c.catalog, c.proposals).digest, p.digest);
    const base = fixture('software');
    base.brief.weights.revision = 2;
    base.brief.weights.pin = weightPin(2, base.brief.weights.values, base.brief.weights.sensitivityStep);
    assert.notEqual(select(base.brief, base.catalog, base.proposals).digest, p.digest);
});
test('bounded research cannot leak its error text, mutate input or invent unsupported alternatives', () => {
    const c = fixture('software'), before = structuredClone(c);
    const p = discover(c.brief, c.catalog, query => { query.tenant = 'other'; throw Error('private upstream content'); });
    assert.equal(p.research, 'unavailable');
    assert.ok(!JSON.stringify(p).includes('private upstream content'));
    assert.deepEqual(c, before);
    const injected = discover(c.brief, c.catalog, () => ({
        status: 'complete', snapshot: c.brief.catalogPin, proposals: [{
                id: 'fake', catalogId: 'absent', revision: 1, digest: digestOf({})
            }]
    }));
    assert.equal(injected.status, 'hold');
    assert.equal(injected.options.length, 0);
});
test('problem-to-requirement drafts preserve uncertainty until the user confirms constraints', () => {
    for (const domain of ['software', 'infrastructure', 'operations', 'product-development'] as const) {
        const draft = draftRequirements({
            domain, problem: 'Compare reversible alternatives for an invented workflow.'
        });
        assert.equal(draft.status, 'needs-user-confirmation');
        assert.equal(draft.authority, 'none');
        assert.ok(draft.requirements.length >= 2);
        assert.ok(draft.questions.length >= 4);
        const c = fixture(domain);
        const p = select({
            ...c.brief, requirements: draft.requirements, requirementsConfirmed: false
        }, c.catalog, c.proposals);
        assert.equal(p.status, 'hold');
    }
    assert.throws(() => draftRequirements({
        domain: 'software', problem: ' ', execute: true
    }));
});

test('blank service versions are invalid catalog data and utility cells cannot be fabricated', () => {
    const c = fixture('software');
    c.catalog[0]!.facts.version = ' ';
    c.catalog[0]!.source.factsDigest = digestOf(c.catalog[0]!.facts);
    c.brief.catalogPin = digestOf(c.catalog);
    assert.throws(() => select(c.brief, c.catalog, refs(c.catalog)), /Invalid catalog snapshot/);
    const example = cases[0]!;
    const p = select(example.brief, example.catalog, example.proposals);
    p.options[0]!.utility.cost.numerator = '999';
    assert.equal(grade(example,p).handling,false);
});

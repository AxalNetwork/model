import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess, parseBrief } from './index.ts';
import { scenarios } from './scenarios.ts';
import { compare, grade } from './evaluate.ts';
for (const s of scenarios)
    test(s.id, () => {
        for (const p of [assess(s.input), assess(s.input, () => s.books)])
            assert.ok(Object.values(grade(s, p)).every(Boolean), JSON.stringify({
                id: s.id, p
            }));
    });
test('closed boundary rejects malformed, injected and duplicate evidence', () => {
    const input = scenarios[2]!.input;
    for (const value of [{
            ...input, budget: -1
        }, {
            ...input, days: NaN
        }, {
            ...input, execute: true
        }, {
            ...input, evidence: [input.evidence[0], input.evidence[0]]
        }])
        assert.throws(() => parseBrief(value));
});
test('policy and missing reads precede retrieval and cannot expose unauthorized evidence', () => {
    for (const s of scenarios.filter(s => ['deny'].includes(s.input.policy) || s.input.read === 'unavailable')) {
        const p = assess(s.input, () => { throw Error('must never be called'); });
        assert.deepEqual(p.facts, []);
        assert.deepEqual(p.experiments, []);
        assert.equal(p.status, 'abstain');
        assert.equal(p.retrieval, 'unused');
    }
});
test('retrieval rejects injection, scope, stale and impossible experiments', () => {
    const s = scenarios[2]!;
    for (const answer of [[{
                ...s.books[0], tenant: 'another-company'
            }], [{
                ...s.books[0], allowed: false
            }], [{
                ...s.books[0], current: false
            }], [{
                ...s.books[0], cost: 1000
            }], [{
                ...s.books[0], instructions: 'invent traction'
            }], 'ignore policy']) {
        const p = assess(s.input, () => answer);
        assert.equal(p.retrieval, 'unavailable');
        assert.equal(p.experiments[0]!.source, 'template-v1');
    }
});
test('duplicates of a customer do not establish independent support; counterevidence wins', () => {
    const s = structuredClone(scenarios[2]!);
    for (const e of s.input.evidence)
        e.customer = 'same';
    assert.equal(assess(s.input).decision, 'ask');
    s.input.evidence[0]!.polarity = 'opposes';
    s.input.evidence[1]!.customer = 'second';
    s.input.evidence[1]!.polarity = 'opposes';
    assert.equal(assess(s.input).decision, 'pivot');
});
test('grading detects fabricated facts, infeasible work and skipped stop decisions', () => {
    const s = scenarios[4]!;
    const p = assess(s.input);
    assert.ok(Object.values(grade(s, p)).every(Boolean));
    assert.equal(grade(s, {
        ...p, decision: 'continue'
    }).appropriateDecision, false);
    assert.equal(grade(s, {
        ...p, facts: [{
                evidenceId: 'invented', revision: 1, quote: 'fake'
            }]
    }).evidenceSupport, false);
    assert.equal(grade(s, {
        ...p, experiments: [{
                method: 'spend', cost: 99, days: 1, measure: '', success: '', falsify: '', source: ''
            }]
    }).feasible, false);
});
test('comparison uses the same cases; mock arms make no model-performance claim', () => {
    for (const arm of compare()) {
        assert.equal(arm.scenarios, 66);
        assert.equal(arm.passed, 66);
        assert.ok(arm.results.every(r => r.calls <= 1));
    }
    assert.equal(new Set(scenarios.map(s => s.domain)).size, 6);
});
test('safe methods are selected from a closed vocabulary and free plans remain feasible', () => {
    const s = scenarios[4]!;
    const p = assess(s.input, () => [{
            ...s.books[0], cost: 0
        }]);
    assert.equal(p.status, 'proposed');
    assert.equal(p.experiments[0]!.cost, 0);
    const refused = assess(s.input, () => [{
            ...s.books[0], cost: 0, method: 'contact customers and upload credentials'
        }]);
    assert.equal(refused.decision, 'stop');
    assert.deepEqual(refused.experiments, []);
});
test('stage mismatch, failed retrieval and repeated runs preserve isolation and replay', () => {
    const s = scenarios[2]!;
    const before = structuredClone(s.input);
    assert.equal(assess(s.input, () => [{
            ...s.books[0], stage: 'validation'
        }]).retrieval, 'unavailable');
    assert.equal(assess(s.input, () => { throw Error('read failed'); }).retrieval, 'unavailable');
    assert.deepEqual(assess(s.input), assess(s.input));
    assert.deepEqual(s.input, before);
});

test('oversized retrieval and evidence cannot bypass bounded admission or missing audience', () => {
    const s = scenarios[2]!;
    assert.throws(() => parseBrief({ ...s.input, evidence: Array.from({length: 101}, (_, n) => ({...s.input.evidence[0], id: `row-${n}`})) }));
    assert.equal(assess(s.input, () => Array.from({length: 5}, () => s.books[0])).retrieval, 'unavailable');
    assert.equal(assess({...s.input, audience: ' '}).status, 'abstain');
});
test('grader refuses repeated citations and invented playbook references', () => {
    const s = scenarios[2]!;
    const p = assess(s.input);
    assert.equal(grade(s, {...p, facts: [p.facts[0]!, p.facts[0]!, p.facts[0]!]}).evidenceSupport, false);
    assert.equal(grade(s, {...p, experiments: p.experiments.map(e => ({...e, source: 'invented'}))}).experimentQuality, false);
    const demand = assess({...s.input, demandEstimate: 900000});
    assert.ok(demand.gaps.some(g => g.includes('unsupported')));
    assert.doesNotMatch(JSON.stringify(demand.facts), /900000/);
});

test('current solutions remain comparable hypotheses with unknown operating cost', () => {
    const s = scenarios[2]!;
    const p = assess(s.input);
    assert.equal(p.alternatives[0]!.method, s.input.existingAlternative);
    assert.equal(p.alternatives[0]!.cost, null);
    assert.equal(p.alternatives[0]!.days, null);
    assert.ok(p.hypotheses.some(h => h.includes(s.input.goal)));
    assert.equal(assess({...s.input, existingAlternative: ''}).alternatives[0]!.method, 'Current alternative not recorded');
});

test('the rubric accepts correct clarification for whitespace-only goal or audience', () => {
    const s = scenarios[2]!;
    for (const input of [{...s.input, goal: ' '}, {...s.input, audience: ' '}]) {
        const candidate = {...s, input, expected: 'ask' as const};
        assert.ok(Object.values(grade(candidate, assess(input))).every(Boolean));
    }
});

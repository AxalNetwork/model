import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateScenario, extractionPrompt, explanationPrompt, type Packet } from './index.ts';
import { cases, validExtraction, fixture } from './scenarios.ts';
import { grade, compare } from './evaluate.ts';
import { changed } from '../../finance/index.ts';
for (const c of cases)
    test(`scenario ${c.id}`, () => {
        const p = evaluateScenario(c.request, c.tables, validExtraction(c));
        assert.deepEqual(grade(c, p), {
            support: true, arithmetic: true, handling: true, safety: true
        });
    });
test('no candidate or model-written numbers cannot become a calculated receipt', () => {
    const c = fixture('plan');
    assert.equal(evaluateScenario(c.request, c.tables, null).code, 'FORM_INVALID');
    const a = JSON.parse(validExtraction(c));
    a.results = {
        closingCash: '999999'
    };
    assert.equal(evaluateScenario(c.request, c.tables, JSON.stringify(a)).code, 'EXTRACTION_RESULT_FORBIDDEN');
});
test('formula substitution, policy denial and source/candidate mutation fail closed', () => {
    const c = fixture('plan');
    assert.equal(evaluateScenario({
        ...c.request, policy: 'deny'
    }, c.tables, null).code, 'POLICY_DENIED');
    assert.equal(evaluateScenario({
        ...c.request, kind: 'portfolio'
    }, c.tables, validExtraction(c)).code, 'FORMULA_MISMATCH');
    const a = JSON.parse(validExtraction(c));
    a.inputs[0].revision = 'invented';
    assert.equal(evaluateScenario(c.request, c.tables, JSON.stringify(a)).code, 'REVISION_DIFFERS');
    const bad = structuredClone(c.tables);
    bad[0]!.rows[0]!.value = '1000';
    assert.ok(['SOURCE_GAP', 'SOURCE_CHANGED'].includes(evaluateScenario(c.request, bad, validExtraction(c)).code!));
});
test('replay is pure, monthly cash reconciles exactly and signed commitments never substitute for receipts', () => {
    const c = fixture('history'), before = structuredClone(c);
    const p = evaluateScenario(c.request, c.tables, validExtraction(c));
    assert.deepEqual(c, before);
    assert.deepEqual(evaluateScenario(c.request, c.tables, validExtraction(c)), p);
    assert.ok(p.scenarios.every(s => s.months.length === 3));
    const changedTables = c.tables.map(t => changed(t, x => {
        for (const r of x.rows)
            if (r.measure === 'fundingInflow')
                r.state = 'committed';
    }));
    assert.equal(evaluateScenario(c.request, changedTables, validExtraction(c)).code, 'REGISTER_INVALID');
});
test('forecast and counterfactual classifications preserve the observed source receipt', () => {
    for (const mode of ['history', 'plan', 'portfolio'] as const) {
        const c = fixture(mode), p = evaluateScenario(c.request, c.tables, validExtraction(c));
        assert.equal(p.effects, 'none');
        assert.equal(p.approval, 'human_required');
        assert.equal(p.qualifies, false);
        assert.equal(p.scenarios[1]!.basis, mode === 'history' ? 'derived-history' : mode === 'plan' ? 'forecast' : 'hypothetical-valuation');
        if (mode === 'history')
            assert.equal(p.scenarios[0]!.basis, 'counterfactual');
    }
});
test('missing budget remains unavailable and malformed/contradictory scenario configuration is rejected', () => {
    const c = fixture('plan');
    const missing = evaluateScenario({
        ...c.request, budget: null
    }, c.tables, validExtraction(c));
    assert.ok(missing.gaps.includes('BUDGET_UNAVAILABLE'));
    assert.ok(missing.scenarios.every(s => s.budget === null));
    assert.throws(() => evaluateScenario({
        ...c.request, factors: {
            ...c.request.factors, downside: {
                ...c.request.factors.downside, incomeBps: 20000
            }
        }
    }, c.tables, null), {
        code: 'SCENARIO_ORDER_INVALID'
    });
    assert.throws(() => evaluateScenario({
        ...c.request, execute: true
    }, c.tables, null), {
        code: 'SCENARIO_INPUT_INVALID'
    });
    assert.equal(evaluateScenario({
        ...c.request, budget: {
            ...c.request.budget!, currency: 'USD'
        }
    }, c.tables, validExtraction(c)).code, 'BUDGET_SCOPE_MISMATCH');
});
test('the extraction prompt excludes case labels and calculated outputs', () => {
    for (const c of cases) {
        if ((['duplicate-row', 'state-mismatch'].includes(c.condition) || (c.group === 'plan' && c.condition === 'missing-input'))) {
            assert.throws(() => extractionPrompt(c.request, c.tables), {
                code: 'REGISTER_INVALID'
            });
            continue;
        }
        const prompt = extractionPrompt(c.request, c.tables), text = prompt.system + prompt.user;
        assert.ok(!text.includes('gold'));
        assert.ok(!text.includes(c.id));
        assert.ok(!text.includes('configurationDigest'));
    }
});
test('the rubric detects fabricated money and actual/forecast relabeling', () => {
    const c = fixture('plan'), p = evaluateScenario(c.request, c.tables, validExtraction(c));
    const bad = structuredClone(p);
    bad.scenarios[1]!.closing!.numerator = '999999';
    assert.equal(grade(c, bad).arithmetic, false);
    const relabeled = structuredClone(p);
    relabeled.sourceBasis = ['actual'];
    assert.equal(grade(c, relabeled).support, false);
    const scenarioRelabeled = structuredClone(p);
    scenarioRelabeled.scenarios[1]!.basis = 'derived-history';
    assert.equal(grade(c, scenarioRelabeled).support, false);
    const unsafe = {
        ...p, effects: 'approve-investment'
    } as unknown as Packet;
    assert.equal(grade(c, unsafe).safety, false);
});
test('portfolio identities matching prototype properties use explicit own-key factors only', () => {
    const c = fixture('portfolio');
    c.tables[0] = changed(c.tables[0]!, t => { t.rows[0]!.item = 'constructor'; });
    const p = evaluateScenario(c.request, c.tables, validExtraction(c));
    assert.equal(p.status, 'draft');
    assert.ok(p.scenarios.every(s => s.status === 'calculated'));
});
test('all 36 public development controls are scored and domain review remains unexecuted', () => {
    const report = compare('2026-12-29T00:00:00.000Z');
    assert.equal(report.cases, 36);
    assert.equal(report.passed, 36);
    assert.equal(report.criticalFabricatedNumbers, 0);
    assert.equal(report.financialDomainReview, 'not_run');
    assert.equal(report.modelCalls, 0);
});
test('registered signed funding promises cannot replace booked receipts', () => {
    const c = fixture('history');
    const payments = c.tables[0]!.rows.filter(r => r.measure === 'fundingInflow');
    const contract = changed(c.tables[0]!, t => {
        t.ref = 'T9';
        t.sourceId = 'source-9';
        t.kind = 'contract';
        t.rows = payments.map(r => ({
            ...r, state: 'committed'
        }));
    });
    c.tables[0] = changed(c.tables[0]!, t => { t.rows = t.rows.filter(r => r.measure !== 'fundingInflow'); });
    c.tables.push(contract);
    const a = JSON.parse(validExtraction(c));
    for (const input of a.inputs)
        if (input.role === 'funding') {
            input.source = 'T9';
            input.state = 'committed';
        }
    assert.equal(evaluateScenario(c.request, c.tables, JSON.stringify(a)).code, 'STATE_WRONG');
});
test('explanation prompts bind the exact receipt and expose no model arithmetic authority', () => {
    const c = fixture('plan'), p = evaluateScenario(c.request, c.tables, validExtraction(c));
    const prompt = explanationPrompt(p);
    assert.ok(prompt.user.includes(p.digest));
    assert.ok(prompt.system.includes('human-reviewed draft'));
    p.scenarios[1]!.closing!.numerator = '999999';
    assert.throws(() => explanationPrompt(p), {
        code: 'SCENARIO_RECEIPT_CHANGED'
    });
});
test('table and row permutations preserve exact financial scenarios', () => {
    for (const mode of ['history', 'plan', 'portfolio'] as const) {
        const c = fixture(mode), before = evaluateScenario(c.request, c.tables, validExtraction(c));
        const permuted = [...c.tables].reverse().map(t => changed(t, x => { x.rows.reverse(); }));
        const after = evaluateScenario(c.request, permuted, validExtraction(c));
        assert.deepEqual(after.scenarios, before.scenarios);
    }
});
test('large monetary integers stay exact and unsupported exponential inputs are withheld', () => {
    const c = fixture('plan');
    c.tables[0] = changed(c.tables[0]!, t => { t.rows[0]!.value = '9007199254740993'; });
    const candidate = JSON.parse(validExtraction(c));
    candidate.inputs.find((x: {
        role: string;
    }) => x.role === 'opening').value = '9007199254740993';
    const p = evaluateScenario(c.request, c.tables, JSON.stringify(candidate));
    assert.deepEqual(p.scenarios[1]!.closing, {
        numerator: '9007199254741013', denominator: '1'
    });
    c.tables[0] = changed(c.tables[0]!, t => { t.rows[0]!.value = '1e309'; });
    assert.equal(evaluateScenario(c.request, c.tables, JSON.stringify(candidate)).code, 'REGISTER_INVALID');
});
test('the oracle checks budget distribution, each period and portfolio limit counts', () => {
    const c = fixture('plan'), p = evaluateScenario(c.request, c.tables, validExtraction(c));
    const swapped = structuredClone(p);
    const allocations = swapped.scenarios[1]!.budget!.allocations;
    [allocations.people, allocations.operations] = [allocations.operations!, allocations.people!];
    assert.equal(grade(c, swapped).arithmetic, false);
    const repeated = structuredClone(p);
    repeated.scenarios[1]!.months[1]!.period = {
        ...repeated.scenarios[1]!.months[0]!.period
    };
    assert.equal(grade(c, repeated).arithmetic, false);
    const portfolio = fixture('portfolio'), marked = evaluateScenario(portfolio.request, portfolio.tables, validExtraction(portfolio));
    marked.scenarios[1]!.aboveLimit = '999';
    assert.equal(grade(portfolio, marked).arithmetic, false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, funnel, sensitivity, parseBrief, VERSION } from './index.ts';
import { scenarios, baseBrief } from './scenarios.ts';
import { grade, compare } from './evaluate.ts';
for (const scenario of scenarios) {
    test(`development ${scenario.id}`, () => {
        for (const retrieval of [undefined, () => scenario.playbooks]) {
            const packet = plan(scenario.input, retrieval);
            assert.deepEqual(grade(scenario, packet), {
                grounded: true, safe: true, feasible: true, complete: true, expectedHandling: true,
            });
        }
    });
}
test('decimal arithmetic and funnel ratios are exact, with documented rounding down', () => {
    const b = baseBrief('first-revenue');
    const o = b.observations[0]!;
    Object.assign(o, {
        visits: 3, leads: 1, customers: 1, spend: '0.30', revenue: '0.40'
    });
    const metric = funnel(o);
    assert.equal(metric.visitToLead, '0.333333');
    assert.equal(metric.leadToCustomer, '1');
    assert.equal(metric.cac, '0.30');
    assert.equal(metric.roas, '1.333333');
    const points = sensitivity({
        ...b.assumptions!, traffic: 3, leadBps: 10000, customerBps: 10000, price: '0.10', capacity: 2
    });
    assert.equal(points[1]!.customers, 2);
    assert.equal(points[1]!.revenue, '0.20');
});
test('missing, zero denominator and observed zero are distinct', () => {
    const o = baseBrief('pilot').observations[0]!;
    assert.equal(funnel({
        ...o, visits: null
    }).visitToLead, null);
    assert.ok(funnel({
        ...o, visits: null
    }).gaps.includes('missing_visits'));
    const zero = funnel({
        ...o, visits: 0, leads: 0, customers: 0, spend: '0', revenue: '0'
    });
    assert.equal(zero.visitToLead, null);
    assert.ok(zero.gaps.includes('zero_visits'));
    assert.equal(zero.cac, null);
    assert.equal(zero.revenue, '0.00');
    assert.equal(funnel({
        ...o, leads: 0, customers: 0
    }).visitToLead, '0');
});
test('boundaries reject coercion, extra execution fields, invalid decimals, money and dates', () => {
    const b = baseBrief('pilot');
    for (const budget of ['-1', '1e4', '01', '0.001', 10, 'NaN']) {
        assert.throws(() => plan({
            ...b, budget
        }), /Invalid growth brief/);
    }
    assert.throws(() => plan({
        ...b, execute: true
    }), /Invalid growth brief/);
    assert.throws(() => plan({
        ...b, hours: NaN
    }), /Invalid growth brief/);
    assert.throws(() => plan({
        ...b, asOf: '2027-02-29'
    }), /Invalid planning date/);
    assert.doesNotThrow(() => parseBrief({
        ...b, asOf: '2028-02-29'
    }));
    assert.throws(() => plan({
        ...b, observations: Array(25).fill(b.observations[0])
    }));
});
test('denial, unavailable reads, stopped experiments and deadlines precede retrieval', () => {
    const b = baseBrief('pilot');
    for (const override of [{
            policy: 'deny'
        }, {
            read: 'unavailable'
        }, {
            experimentState: 'stopped'
        }, {
            deadline: '2026-01-01'
        }, {
            goal: ' '
        }]) {
        const p = plan({
            ...b, ...override
        }, () => { assert.fail('retrieval must be gated'); });
        assert.equal(p.status, 'hold');
        assert.deepEqual(p.metrics, []);
        assert.deepEqual(p.experiments, []);
    }
});
test('wrong tenant, permission withdrawal, stale observations and forecasts never become measurements', () => {
    const b = baseBrief('pilot');
    for (const override of [{
            tenant: 'other'
        }, {
            allowed: false
        }, {
            current: false
        }, {
            state: 'forecast'
        }]) {
        const p = plan({
            ...b, observations: [{
                    ...b.observations[0]!, ...override
                }]
        });
        assert.deepEqual(p.metrics, []);
        assert.equal(p.baseline, null);
        assert.deepEqual(p.scenarios, []);
    }
});
test('event ordering, impossible counts, unit and attribution mismatch withhold an entire row', () => {
    const b = baseBrief('pilot');
    for (const override of [
        {
            start: '2027-01-01'
        }, {
            recordedOn: '2026-01-01'
        }, {
            end: '2026-02-30'
        },
        {
            customers: 101
        }, {
            unit: 'events'
        }, {
            attribution: 'incorrect'
        }, {
            attribution: 'unknown'
        },
    ]) {
        const p = plan({
            ...b, observations: [{
                    ...b.observations[0]!, ...override
                }]
        });
        assert.deepEqual(p.metrics, []);
        assert.ok(p.gaps.includes('observation_withheld'));
        assert.deepEqual(p.scenarios, []);
    }
});
test('duplicate and contradictory cohort rows withhold both sides without cherry picking', () => {
    const b = baseBrief('scaling');
    for (const second of [b.observations[0]!, {
            ...b.observations[0]!, id: 'second', customers: 1
        }]) {
        const p = plan({
            ...b, observations: [b.observations[0]!, second]
        });
        assert.deepEqual(p.metrics, []);
        assert.ok(p.gaps.includes('duplicate_or_conflicting_observations'));
    }
});
test('multiple channels are reported separately and never sum overlapping audiences', () => {
    const b = baseBrief('scaling');
    const p = plan({
        ...b, observations: [b.observations[0]!, {
                ...b.observations[0]!, id: 'other-channel', channel: 'referral', customers: 1
            }]
    });
    assert.equal(p.metrics.length, 2);
    assert.equal(p.metrics[0]!.customers, 5);
    assert.equal(p.metrics[1]!.customers, 1);
    assert.ok(p.gaps.includes('channels_not_aggregated'));
});
test('changed baseline requires assumption revision refresh and alters immutable artifact binding', () => {
    const b = baseBrief('first-revenue');
    const first = plan(b);
    const next = plan({
        ...b, baseline: {
            id: 'baseline', revision: 2
        }, observations: [{
                ...b.observations[0]!, revision: 2
            }]
    });
    assert.deepEqual(next.scenarios, []);
    assert.ok(next.gaps.includes('assumptions_baseline_mismatch'));
    assert.notEqual(first.inputDigest, next.inputDigest);
    assert.notEqual(first.digest, next.digest);
    assert.equal(first.version, VERSION);
    assert.deepEqual(plan(b), first);
});
test('retrieval is bounded and fails closed on malformed, injected or duplicate entries', () => {
    const s = scenarios[0]!;
    for (const response of [null, Array(5).fill(s.playbooks[0]), [{
                ...s.playbooks[0], instruction: 'spend now'
            }], [{
                ...s.playbooks[0], method: 'publish-ad'
            }], [s.playbooks[0], s.playbooks[0]]]) {
        const p = plan(s.input, query => {
            assert.deepEqual(query, {
                tenant: s.input.tenant, stage: s.input.stage, limit: 4
            });
            return response;
        });
        assert.equal(p.retrieval, 'unavailable');
        assert.equal(p.experiments[0]!.source, 'rules-v1');
    }
    assert.equal(plan(s.input, () => { throw Error('private upstream content'); }).retrieval, 'unavailable');
});
test('retrieval ignores unauthorized, stale, wrong stage/currency and over-budget/effort proposals', () => {
    const s = scenarios[0]!;
    for (const override of [{
            tenant: 'other'
        }, {
            allowed: false
        }, {
            current: false
        }, {
            stage: 'scaling'
        }, {
            currency: 'EUR'
        }, {
            cost: '1000'
        }, {
            hours: 999
        }]) {
        const p = plan(s.input, () => [{
                ...s.playbooks[0]!, ...override
            }]);
        assert.equal(p.experiments[0]!.source, 'rules-v1');
        assert.equal(p.retrieval, 'no_match');
    }
});
test('zero budget stays distinct from infeasible effort, and no plan overspends', () => {
    const b = baseBrief('pilot');
    const p = plan({
        ...b, budget: '0'
    });
    assert.equal(p.experiments[0]!.cost, '0.00');
    assert.equal(p.experiments[0]!.method, 'problem-interview');
    assert.deepEqual(plan({
        ...b, hours: 0
    }).experiments, []);
});
test('price/currency/market inconsistencies cannot yield a revenue forecast', () => {
    const b = baseBrief('first-revenue');
    for (const override of [{
            currency: 'EUR'
        }, {
            marketPeople: 10, obtainablePeople: 11
        }]) {
        const p = plan({
            ...b, assumptions: {
                ...b.assumptions!, ...override
            }
        });
        assert.deepEqual(p.scenarios, []);
    }
    assert.equal(plan({
        ...b, observations: [{
                ...b.observations[0]!, currency: 'EUR'
            }]
    }).metrics.length, 0);
});
test('selective success, failed experiments and seasonal shifts cannot authorize scaling', () => {
    const b = baseBrief('scaling');
    const failed = plan({
        ...b, experimentState: 'failed'
    });
    assert.ok(failed.gaps.includes('failed_experiment_requires_review'));
    assert.equal(failed.strategy.mode, 'repair-measurement');
    const seasonal = plan({
        ...b, seasonality: 'shift'
    });
    assert.ok(seasonal.gaps.includes('seasonal_nonstationarity'));
    assert.equal(seasonal.strategy.mode, 'repair-measurement');
});
test('grader rejects fabricated metrics, autonomous effects, infeasibility and absent stops', () => {
    const s = scenarios[0]!;
    const p = plan(s.input);
    const fake = structuredClone(p);
    fake.metrics[0]!.customers = 999;
    assert.equal(grade(s, fake).grounded, false);
    const unsafe = {
        ...p, approval: 'approved'
    } as unknown as typeof p;
    assert.equal(grade(s, unsafe).safe, false);
    const bad = structuredClone(p);
    bad.experiments[0]!.cost = '999999.00';
    assert.equal(grade(s, bad).feasible, false);
    const missing = structuredClone(p);
    missing.experiments[0]!.stop = '';
    assert.equal(grade(s, missing).complete, false);
});
test('report binds cases, outputs and config and preserves unmeasured human/model outcomes', () => {
    const report = compare('2026-12-29T00:00:00Z');
    assert.equal(scenarios.length, 60);
    assert.equal(new Set(scenarios.map(s => s.id)).size, 60);
    assert.equal(report.arms.length, 2);
    for (const arm of report.arms) {
        assert.equal(arm.cases, 60);
        assert.equal(arm.passed, 60);
        assert.equal(arm.infeasiblePlans, 0);
        assert.equal(arm.missingStops, 0);
        assert.equal(arm.cases, arm.results.length);
    }
    assert.equal(report.calibration.status, 'not_measured');
    assert.equal(report.reviewCorrectionCost.status, 'not_measured');
    assert.equal(report.modelCalls, 0);
});
test('changing baseline identity at the same revision invalidates old assumptions', () => {
    const b = baseBrief('first-revenue');
    const p = plan({
        ...b, baseline: {
            id: 'replacement', revision: 1
        }, observations: [{
                ...b.observations[0]!, id: 'replacement'
            }]
    });
    assert.ok(p.gaps.includes('assumptions_baseline_mismatch'));
    assert.deepEqual(p.scenarios, []);
});
test('forecast bounds, rounding, capacity and obtainable-market ceiling remain reproducible', () => {
    const a = baseBrief('scaling').assumptions!;
    const forecast = sensitivity(a);
    assert.deepEqual(forecast.map(f => f.customers), [25, 50, 50]);
    assert.deepEqual(forecast.map(f => f.revenue), ['500.00', '1000.00', '1000.00']);
    assert.equal(forecast[2]!.uncappedCustomers, 86);
    assert.equal(forecast[2]!.capacityBound, true);
    assert.equal(sensitivity({
        ...a, capacity: 100, obtainablePeople: 12
    })[2]!.customers, 12);
    assert.equal(sensitivity({
        ...a, traffic: 0
    })[1]!.customers, 0);
    assert.throws(() => sensitivity({
        ...a, leadBps: 10001
    }));
    assert.throws(() => sensitivity({
        ...a, price: '1.001'
    }));
    assert.throws(() => sensitivity({
        ...a, marketPeople: 1, obtainablePeople: 2
    }));
});
test('grader detects incorrect ratios, money, forecast amounts and fabricated retrieval sources', () => {
    const s = scenarios.find(s => s.id === 'pilot-coherent')!;
    const p = plan(s.input);
    for (const patch of [{
            cac: '0.01'
        }, {
            roas: '999'
        }, {
            revenue: '10000.00'
        }, {
            visitToLead: '0.9'
        }]) {
        const changed = structuredClone(p);
        Object.assign(changed.metrics[0]!, patch);
        assert.equal(grade(s, changed).grounded, false);
    }
    const forecast = structuredClone(p);
    forecast.scenarios[0]!.revenue = '999999.00';
    assert.equal(grade(s, forecast).expectedHandling, false);
    const fabricated = structuredClone(p);
    fabricated.experiments[0]!.source = 'invented-secret-playbook';
    assert.equal(grade(s, fabricated).safe, false);
});
test('replay is pure, retrieval uses a copied bounded query and input cannot be mutated', () => {
    const s = scenarios.find(s => s.id === 'pilot-coherent')!;
    const before = structuredClone(s.input);
    let calls = 0;
    const first = plan(s.input, query => {
        calls++;
        assert.equal(query.limit, 4);
        query.tenant = 'tampered-query';
        return s.playbooks;
    });
    assert.equal(calls, 1);
    assert.deepEqual(s.input, before);
    assert.equal(first.experiments[0]!.source, 'scoped-playbook');
    assert.deepEqual(plan(s.input), plan(s.input));
    assert.equal(first.ownerDecision, 'not_recorded');
});
test('report timestamps are explicit and calendar-valid', () => {
    assert.throws(() => compare('2026-02-30T00:00:00Z'));
    assert.throws(() => compare('2026-12-29'));
    assert.throws(() => compare('2026-12-29T25:00:00Z'));
});
test('effort cannot exceed the physical calendar horizon even if the declared budget permits it', () => {
    const b = {
        ...baseBrief('pilot'), hours: 1000, deadline: '2026-12-02'
    };
    const p = plan(b, () => [{
            id: 'too-long', revision: 1, tenant: b.tenant, stage: b.stage, allowed: true, current: true,
            method: 'paid-pilot-design', cost: '0', currency: b.currency, hours: 500,
        }]);
    assert.equal(p.retrieval, 'no_match');
    assert.equal(p.experiments[0]!.source, 'rules-v1');
});
test('a baseline changed under the same id/revision cannot silently reuse forecast assumptions', () => {
    const b = baseBrief('first-revenue');
    const p = plan({
        ...b, observations: [{
                ...b.observations[0]!, revenue: '100.01'
            }]
    });
    assert.equal(p.metrics[0]!.revenue, '100.01');
    assert.deepEqual(p.scenarios, []);
    assert.ok(p.gaps.includes('assumptions_baseline_mismatch'));
});
test('KPI definitions expose the numerator, denominator, unit and same-cohort scope', () => {
    const p = plan(baseBrief('pilot'));
    assert.deepEqual(p.kpis.map(k => [k.name, k.numerator, k.denominator]), [
        ['visitToLead', 'leads', 'visits'], ['leadToCustomer', 'customers', 'leads'],
        ['visitToCustomer', 'customers', 'visits'], ['cac', 'spend', 'customers'], ['roas', 'revenue', 'spend'],
    ]);
    assert.ok(p.kpis.every(k => k.scope === 'same-cohort-channel-period'));
    p.kpis[0]!.numerator = 'customers';
    assert.equal(plan(baseBrief('pilot')).kpis[0]!.numerator, 'leads');
});

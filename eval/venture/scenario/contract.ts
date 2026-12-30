import { AxalError, compileSchema, isUtc } from '#shared';
import type { FinanceTask } from '../../finance/index.ts';
export const VERSION = 'axal.venture-scenario/1';
export type Factors = {
    incomeBps: number;
    costBps: number;
    fundingBps: number;
    markBps: number;
    assetBps: Record<string, number>;
};
export type Request = {
    kind: 'cash-plan' | 'cash-history' | 'portfolio';
    owner: string;
    policy: 'draft-only' | 'deny';
    now: string;
    task: FinanceTask;
    factors: {
        downside: Factors;
        base: Factors;
        upside: Factors;
    };
    budget: {
        total: string;
        currency: FinanceTask['currency'];
        period: {
            from: string;
            to: string;
        };
        weights: {
            id: string;
            bps: number;
        }[];
    } | null;
};
const obj = (properties: Record<string, object>) => ({
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties
});
const id = {
    type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z0-9][a-z0-9._-]*$'
};
const date = {
    type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
};
const bps = {
    type: 'integer', minimum: 0, maximum: 20000
};
const factors = obj({
    incomeBps: bps, costBps: bps, fundingBps: bps, markBps: bps, assetBps: {
        type: 'object', maxProperties: 40, propertyNames: {
            type: 'string', minLength: 1, maxLength: 120
        }, additionalProperties: bps
    }
});
const issues = compileSchema(obj({
    kind: {
        enum: ['cash-plan', 'cash-history', 'portfolio']
    }, owner: id, policy: {
        enum: ['draft-only', 'deny']
    }, now: {
        type: 'string', maxLength: 40
    },
    task: {
        type: 'object', maxProperties: 10
    }, factors: obj({
        downside: factors, base: factors, upside: factors
    }),
    budget: {
        anyOf: [{
                type: 'null'
            }, obj({
                total: {
                    type: 'string', pattern: '^(0|[1-9][0-9]{0,8})(\\.[0-9]{1,2})?$'
                }, currency: {
                    enum: ['EUR', 'USD', 'GBP', 'CHF']
                }, period: obj({
                    from: date, to: date
                }), weights: {
                    type: 'array', minItems: 1, maxItems: 40, items: obj({
                        id, bps: {
                            type: 'integer', minimum: 0, maximum: 10000
                        }
                    })
                }
            })]
    },
}));
export function readRequest(value: unknown): Request {
    if (issues(value).length)
        throw new AxalError('SCENARIO_INPUT_INVALID', 'Invalid financial scenario request');
    const r = structuredClone(value) as Request;
    if (!isUtc(r.now))
        throw new AxalError('SCENARIO_TIME_INVALID', 'A pinned UTC evaluation time is required');
    const f = r.factors;
    if (['incomeBps', 'costBps', 'fundingBps', 'markBps'].some(k => f.base[k as keyof Omit<Factors, 'assetBps'>] !== 10000) || Object.values(f.base.assetBps).some(v => v !== 10000))
        throw new AxalError('SCENARIO_BASE_INVALID', 'Base factors must preserve the source inputs');
    if (f.downside.incomeBps > 10000 || f.upside.incomeBps < 10000 || f.downside.fundingBps > 10000 || f.upside.fundingBps < 10000 || f.downside.costBps < 10000 || f.upside.costBps > 10000 || f.downside.markBps > 10000 || f.upside.markBps < 10000 || Object.values(f.downside.assetBps).some(v => v > 10000) || Object.values(f.upside.assetBps).some(v => v < 10000))
        throw new AxalError('SCENARIO_ORDER_INVALID', 'Downside/upside factors must have their declared direction');
    if (r.budget && (new Set(r.budget.weights.map(x => x.id)).size !== r.budget.weights.length || r.budget.weights.reduce((n, x) => n + x.bps, 0) !== 10000))
        throw new AxalError('SCENARIO_BUDGET_INVALID', 'Budget weights must be unique and sum to 10000 basis points');
    return r;
}

/** Module-local mock contracts pending #309/#310/#311/#312/#220 integration. */
import { AxalError, compileSchema } from '#shared';
export const VERSION = 'axal.venture-growth/1';
export const stages = ['prelaunch', 'pilot', 'first-revenue', 'scaling', 'missing-evidence'] as const;
export type Stage = typeof stages[number];
export type Method = 'problem-interview' | 'paid-pilot-design' | 'offer-comparison' | 'referral-design';
export type Observation = {
    id: string;
    revision: number;
    tenant: string;
    source: string;
    allowed: boolean;
    current: boolean;
    state: 'observed' | 'forecast';
    cohort: string;
    channel: string;
    start: string;
    end: string;
    recordedOn: string;
    attribution: 'verified' | 'unknown' | 'incorrect';
    unit: 'people' | 'events';
    currency: 'USD' | 'CAD' | 'EUR';
    visits: number | null;
    leads: number | null;
    customers: number | null;
    spend: string | null;
    revenue: string | null;
};
export type Assumptions = {
    baselineDigest: string;
    baselineId: string;
    baselineRevision: number;
    traffic: number;
    leadBps: number;
    customerBps: number;
    price: string;
    currency: Observation['currency'];
    billing: 'monthly' | 'one-time';
    capacity: number;
    targetCustomers: number;
    marketPeople: number | null;
    obtainablePeople: number | null;
};
export type Brief = {
    tenant: string;
    stage: Stage;
    goal: string;
    audience: string;
    owner: string;
    asOf: string;
    deadline: string;
    budget: string;
    currency: Observation['currency'];
    hours: number;
    policy: 'draft-only' | 'deny';
    read: 'ok' | 'unavailable';
    baseline: {
        id: string;
        revision: number;
    } | null;
    observations: Observation[];
    assumptions: Assumptions | null;
    seasonality: 'stable' | 'shift' | 'unknown';
    experimentState: 'unstarted' | 'active' | 'failed' | 'stopped';
};
export type Playbook = {
    id: string;
    revision: number;
    tenant: string;
    stage: Stage;
    allowed: boolean;
    current: boolean;
    method: Method;
    cost: string;
    currency: Observation['currency'];
    hours: number;
};
export type Retrieval = (query: {
    tenant: string;
    stage: Stage;
    limit: 4;
}) => unknown;
const id = {
    type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,79}$'
};
const text = {
    type: 'string', maxLength: 500
};
const date = {
    type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
};
const count = {
    type: 'integer', minimum: 0, maximum: 1000000000
};
const revision = {
    type: 'integer', minimum: 1, maximum: 1000000
};
const money = {
    type: 'string', pattern: '^(0|[1-9][0-9]{0,8})(\\.[0-9]{1,2})?$'
};
const currency = {
    enum: ['USD', 'CAD', 'EUR']
};
const boolean = {
    type: 'boolean'
};
const nullable = (schema: object): object => ({
    anyOf: [schema, {
            type: 'null'
        }]
});
const closed = (properties: Record<string, object>): object => ({
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
});
const observation = closed({
    id, revision, tenant: id, source: id, allowed: boolean, current: boolean,
    state: {
        enum: ['observed', 'forecast']
    }, cohort: id, channel: id,
    start: date, end: date, recordedOn: date,
    attribution: {
        enum: ['verified', 'unknown', 'incorrect']
    }, unit: {
        enum: ['people', 'events']
    },
    currency, visits: nullable(count), leads: nullable(count), customers: nullable(count),
    spend: nullable(money), revenue: nullable(money),
});
const assumptionsSchema = closed({
    baselineId: id, baselineDigest: {
        type: 'string', pattern: '^sha256:[a-f0-9]{64}$'
    },
    baselineRevision: revision, traffic: count, leadBps: {
        type: 'integer', minimum: 0, maximum: 10000
    },
    customerBps: {
        type: 'integer', minimum: 0, maximum: 10000
    }, price: money, currency,
    billing: {
        enum: ['monthly', 'one-time']
    }, capacity: count, targetCustomers: count,
    marketPeople: nullable(count), obtainablePeople: nullable(count),
});
const observationIssues = compileSchema(observation);
const assumptionsIssues = compileSchema(assumptionsSchema);
const briefIssues = compileSchema(closed({
    tenant: id, stage: {
        enum: stages
    }, goal: text, audience: text, owner: id,
    asOf: date, deadline: date, budget: money, currency,
    hours: {
        type: 'integer', minimum: 0, maximum: 2000
    },
    policy: {
        enum: ['draft-only', 'deny']
    }, read: {
        enum: ['ok', 'unavailable']
    },
    baseline: nullable(closed({
        id, revision
    })),
    observations: {
        type: 'array', maxItems: 24, items: observation
    },
    assumptions: nullable(assumptionsSchema),
    seasonality: {
        enum: ['stable', 'shift', 'unknown']
    },
    experimentState: {
        enum: ['unstarted', 'active', 'failed', 'stopped']
    },
}));
const playbookIssues = compileSchema({
    type: 'array', maxItems: 4, items: closed({
        id, revision, tenant: id, stage: {
            enum: stages
        }, allowed: boolean, current: boolean,
        method: {
            enum: ['problem-interview', 'paid-pilot-design', 'offer-comparison', 'referral-design']
        },
        cost: money, currency, hours: {
            type: 'integer', minimum: 1, maximum: 2000
        },
    }),
});
/** Calendar validation without reading the machine clock or normalizing an invalid date. */
export function validDate(value: string): boolean {
    if (!/^20\d{2}-\d{2}-\d{2}$/.test(value))
        return false;
    const [year, month, day] = value.split('-').map(Number);
    const days = [31, year! % 4 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return month! >= 1 && month! <= 12 && day! >= 1 && day! <= days[month! - 1]!;
}
export function parseBrief(value: unknown): Brief {
    if (briefIssues(value).length)
        throw new AxalError('GROWTH_INPUT_INVALID', 'Invalid growth brief');
    const brief = structuredClone(value) as Brief;
    if (!validDate(brief.asOf) || !validDate(brief.deadline)) {
        throw new AxalError('GROWTH_DATE_INVALID', 'Invalid planning date');
    }
    return brief;
}
export function parsePlaybooks(value: unknown): Playbook[] {
    if (playbookIssues(value).length)
        throw new AxalError('GROWTH_RETRIEVAL_INVALID', 'Invalid playbook response');
    const books = structuredClone(value) as Playbook[];
    if (new Set(books.map(b => b.id)).size !== books.length) {
        throw new AxalError('GROWTH_RETRIEVAL_INVALID', 'Duplicate playbook identity');
    }
    return books;
}
export function parseObservation(value: unknown): Observation {
    if (observationIssues(value).length)
        throw new AxalError('GROWTH_OBSERVATION_INVALID', 'Invalid observation');
    return structuredClone(value) as Observation;
}
export function parseAssumptions(value: unknown): Assumptions {
    if (assumptionsIssues(value).length)
        throw new AxalError('GROWTH_ASSUMPTIONS_INVALID', 'Invalid assumptions');
    return structuredClone(value) as Assumptions;
}

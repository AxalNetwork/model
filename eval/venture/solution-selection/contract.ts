/** Local offline contracts pending the approved venture and evidence adapters. */
import { AxalError, compileSchema, digestOf } from '#shared';
import type { ResearchResult } from '../../../src/research/index.ts';
export const VERSION = 'axal.solution-selection/1';
export const criteria = ['cost', 'effort', 'time', 'lockIn', 'migration', 'reversibility'] as const;
export type Criterion = typeof criteria[number];
export type Weights = Record<Criterion, number>;
export type Mode = 'build' | 'buy' | 'partner' | 'outsource' | 'no-action';
export type Risk = 'none' | 'low' | 'medium' | 'high';
export type Requirement = {
    id: string;
    capability: string;
    description: string;
    priority: 'must' | 'nice' | 'forbid';
};
export type Brief = {
    tenant: string;
    domain: 'software' | 'infrastructure' | 'operations' | 'product-development';
    problem: string;
    requirementsConfirmed: boolean;
    requirements: Requirement[];
    owner: string;
    asOf: string;
    policy: 'draft-only' | 'deny';
    read: 'ok' | 'unavailable';
    catalogPin: string;
    weights: {
        revision: number;
        values: Weights;
        sensitivityStep: number;
        pin: string;
    };
    constraints: {
        budget: string;
        currency: 'USD' | 'CAD' | 'EUR';
        period: 'one-time' | 'monthly';
        maxHours: number;
        maxDays: number;
        regions: ('EU' | 'US' | 'CA' | 'local')[];
        encryption: boolean;
        isolation: boolean;
        allowedIntegrations: string[];
        allowedModes: Mode[];
        maxLockIn: Risk;
        maxMigration: Risk;
        maxRollbackDays: number;
    };
};
export type CatalogEntry = {
    id: string;
    revision: number;
    tenant: string;
    allowed: boolean;
    current: boolean;
    source: {
        id: string;
        revision: number;
        commit: string;
        factsDigest: string;
        capturedOn: string;
        validThrough: string;
    };
    facts: {
        subject: string;
        version: string;
        verification: 'verified' | 'unsupported' | 'nonexistent' | 'conflicted';
        capabilities: string[];
        technology: string;
        region: 'EU' | 'US' | 'CA' | 'local' | null;
        encrypted: boolean | null;
        isolated: boolean | null;
    };
    mode: Mode;
    architecture: string;
    assumptions: string[];
    integrations: string[];
    estimates: {
        basis: 'synthetic-user-estimate' | 'unknown';
        cost: {
            low: string;
            high: string;
            currency: 'USD' | 'CAD' | 'EUR';
            period: 'one-time' | 'monthly';
        } | null;
        hours: {
            low: number;
            high: number;
        } | null;
        days: number | null;
        lockIn: Risk | null;
        migration: Risk | null;
        rollbackDays: number | null;
    };
};
export type Proposal = {
    id: string;
    catalogId: string;
    revision: number;
    digest: string;
};
/** #22 owns research execution. This local projection consumes its snapshot/status with catalog references only. */
export type ResearchReply = Pick<ResearchResult, 'snapshot' | 'status'> & {
    proposals: Proposal[];
};
export type ResearchPort = (query: {
    tenant: string;
    domain: Brief['domain'];
    catalogPin: string;
    limit: 8;
}) => unknown;
const id = {
    type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,79}$'
};
const text = {
    type: 'string', maxLength: 500
};
const nonempty = {
    ...text, minLength: 1, pattern: '\\S'
};
const digest = {
    type: 'string', pattern: '^sha256:[a-f0-9]{64}$'
};
const revision = {
    type: 'integer', minimum: 1, maximum: 1000000
};
const date = {
    type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
};
const decimal = {
    type: 'string', pattern: '^(0|[1-9][0-9]{0,8})(\\.[0-9]{1,2})?$'
};
const bound = {
    type: 'integer', minimum: 0, maximum: 100000
};
const region = {
    enum: ['EU', 'US', 'CA', 'local']
};
const currency = {
    enum: ['USD', 'CAD', 'EUR']
};
const period = {
    enum: ['one-time', 'monthly']
};
const risk = {
    enum: ['none', 'low', 'medium', 'high']
};
const mode = {
    enum: ['build', 'buy', 'partner', 'outsource', 'no-action']
};
const bool = {
    type: 'boolean'
};
const nullable = (schema: object): object => ({
    anyOf: [schema, {
            type: 'null'
        }]
});
const array = (items: object, maxItems: number): object => ({
    type: 'array', maxItems, uniqueItems: true, items
});
const closed = (properties: Record<string, object>): object => ({
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties
});
const weightValues = closed(Object.fromEntries(criteria.map(c => [c, {
        type: 'integer', minimum: 0, maximum: 100
    }])));
const briefIssues = compileSchema(closed({
    tenant: id, domain: {
        enum: ['software', 'infrastructure', 'operations', 'product-development']
    },
    problem: text, requirementsConfirmed: bool,
    requirements: array(closed({
        id, capability: id, description: nonempty, priority: {
            enum: ['must', 'nice', 'forbid']
        }
    }), 16),
    owner: id, asOf: date, policy: {
        enum: ['draft-only', 'deny']
    }, read: {
        enum: ['ok', 'unavailable']
    }, catalogPin: digest,
    weights: closed({
        revision, values: weightValues, sensitivityStep: {
            type: 'integer', minimum: 1, maximum: 100
        }, pin: digest
    }),
    constraints: closed({
        budget: decimal, currency, period, maxHours: bound, maxDays: bound, regions: array(region, 4),
        encryption: bool, isolation: bool, allowedIntegrations: array(id, 16), allowedModes: array(mode, 5), maxLockIn: risk, maxMigration: risk, maxRollbackDays: bound
    }),
}));
const catalogIssues = compileSchema({
    type: 'array', maxItems: 16, items: closed({
        id, revision, tenant: id, allowed: bool, current: bool,
        source: closed({
            id, revision, commit: {
                type: 'string', pattern: '^[a-f0-9]{40}$'
            }, factsDigest: digest, capturedOn: date, validThrough: date
        }),
        facts: closed({
            subject: nonempty, version: nonempty, verification: {
                enum: ['verified', 'unsupported', 'nonexistent', 'conflicted']
            },
            capabilities: array(id, 24), technology: nonempty, region: nullable(region), encrypted: nullable(bool), isolated: nullable(bool)
        }),
        mode, architecture: nonempty, assumptions: array(nonempty, 8), integrations: array(id, 16),
        estimates: closed({
            basis: {
                enum: ['synthetic-user-estimate', 'unknown']
            },
            cost: nullable(closed({
                low: decimal, high: decimal, currency, period
            })),
            hours: nullable(closed({
                low: bound, high: bound
            })), days: nullable(bound), lockIn: nullable(risk), migration: nullable(risk), rollbackDays: nullable(bound)
        }),
    })
});
const proposalSchema = closed({
    id, catalogId: id, revision, digest
});
const proposalsIssues = compileSchema({
    type: 'array', maxItems: 16, items: proposalSchema
});
const replyIssues = compileSchema(closed({
    snapshot: digest, status: {
        enum: ['complete', 'partial', 'stale', 'none']
    },
    proposals: {
        type: 'array', maxItems: 8, items: proposalSchema
    }
}));
export function calendarDate(value: string): boolean {
    return /^20\d{2}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString().slice(0, 10) === value;
}
export function weightPin(revision: number, values: Weights, sensitivityStep: number): string {
    return digestOf({
        revision, values, sensitivityStep
    });
}
export function parseBrief(value: unknown): Brief {
    if (briefIssues(value).length)
        throw new AxalError('SOLUTION_INPUT_INVALID', 'Invalid solution brief');
    const b = structuredClone(value) as Brief;
    if (!calendarDate(b.asOf))
        throw new AxalError('SOLUTION_DATE_INVALID', 'Invalid planning date');
    if (new Set(b.requirements.map(r => r.id)).size !== b.requirements.length)
        throw new AxalError('SOLUTION_REQUIREMENTS_INVALID', 'Repeated requirement identity');
    if (criteria.reduce((n, c) => n + b.weights.values[c], 0) !== 100 || b.weights.pin !== weightPin(b.weights.revision, b.weights.values, b.weights.sensitivityStep)) {
        throw new AxalError('SOLUTION_WEIGHTS_INVALID', 'Weights must be user-set, sum to 100 and match the pinned revision');
    }
    return b;
}
export function parseCatalog(value: unknown): CatalogEntry[] {
    if (catalogIssues(value).length)
        throw new AxalError('SOLUTION_CATALOG_INVALID', 'Invalid catalog snapshot');
    return structuredClone(value) as CatalogEntry[];
}
export function parseProposals(value: unknown): Proposal[] {
    if (proposalsIssues(value).length)
        throw new AxalError('SOLUTION_PROPOSALS_INVALID', 'Invalid proposal references');
    return structuredClone(value) as Proposal[];
}
export function parseReply(value: unknown): ResearchReply {
    if (replyIssues(value).length)
        throw new AxalError('SOLUTION_RESEARCH_INVALID', 'Invalid research projection');
    return structuredClone(value) as ResearchReply;
}

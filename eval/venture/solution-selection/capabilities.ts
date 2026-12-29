/** Read-only source observations at the issue's pin. Live availability and caller authority require product checks. */
import type { WorkRequest } from '../../../src/planning/spec/index.ts';
export const STUDIOOS_PIN = 'bd66e4c12fdb931902828f0f5a8f41daefe39970';
const capabilities = [
    {
        capability: 'compare-alternatives', repository: 'AxalNetwork/StudioOS', commit: STUDIOOS_PIN,
        file: 'cloudflare-worker/src/routes/research_study_alternatives.ts',
        request: {
            method: 'GET', path: '/api/research/projects/:uid/study/alternatives'
        },
        evidence: [
            {
                line: 321, quote: "alternatives.get('/:uid/study/alternatives', async (c) => {"
            },
            {
                line: 456, quote: "export const mount: RouteMount = { path: '/api/research/projects', router: alternatives };"
            },
        ],
        availability: 'verified-at-pin', liveAvailability: 'not_checked', authorization: 'requires-product-check',
    },
    {
        capability: 'read-study-decisions', repository: 'AxalNetwork/StudioOS', commit: STUDIOOS_PIN,
        file: 'cloudflare-worker/src/routes/research_study_decisions.ts',
        request: {
            method: 'GET', path: '/api/research/projects/:uid/study/decisions'
        },
        evidence: [
            {
                line: 26, quote: "decisions.get('/:uid/study/decisions', async (c) => {"
            },
            {
                line: 61, quote: "export const mount: RouteMount = { path: '/api/research/projects', router: decisions };"
            },
        ],
        availability: 'verified-at-pin', liveAvailability: 'not_checked', authorization: 'requires-product-check',
    },
] as const;
export type ExistingCapability = typeof capabilities[number];
export function matches(keys: string[]): ExistingCapability[] {
    return structuredClone(capabilities.filter(c => keys.includes(c.capability)));
}
export type Handoff = {
    status: 'requires-planner-review';
    remoteMutation: 'disabled';
    commit: typeof STUDIOOS_PIN;
    planner: 'src/planning/spec/index.ts';
    request: WorkRequest;
    checks: [
        'current-source-pin',
        'permissions',
        'duplicate-work',
        'ownership',
        'human-approval'
    ];
};
export function handoff(existing: ExistingCapability[]): Handoff | null {
    if (!existing.length)
        return null;
    return {
        status: 'requires-planner-review', remoteMutation: 'disabled', commit: STUDIOOS_PIN, planner: 'src/planning/spec/index.ts',
        request: {
            kind: 'feature', title: 'Review reuse of pinned study capabilities',
            body: `Review existing capability contracts ${existing.map(c => c.capability).join(', ')} through the approved planner. Resolve current source, caller permissions, duplicate work and ownership before proposing any change.`
        },
        checks: ['current-source-pin', 'permissions', 'duplicate-work', 'ownership', 'human-approval'],
    };
}

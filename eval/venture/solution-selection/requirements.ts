/** Domain checklists draft requirements for confirmation, without claiming semantic understanding of arbitrary prose. */
import { AxalError, compileSchema } from '#shared';
import type { Brief, Requirement } from './contract.ts';
const issues = compileSchema({
    type: 'object', additionalProperties: false, required: ['domain', 'problem'], properties: {
        domain: {
            enum: ['software', 'infrastructure', 'operations', 'product-development']
        },
        problem: {
            type: 'string', minLength: 1, maxLength: 500
        },
    },
});
const capability: Record<Brief['domain'], string> = {
    software: 'api', infrastructure: 'isolated-workload', operations: 'manual-workflow', 'product-development': 'prototype',
};
export function draftRequirements(value: unknown): {
    status: 'needs-user-confirmation';
    domain: Brief['domain'];
    problem: string;
    requirements: Requirement[];
    questions: string[];
    authority: 'none';
} {
    if (issues(value).length)
        throw new AxalError('SOLUTION_PROBLEM_INVALID', 'Invalid problem draft');
    const { domain, problem } = value as {
        domain: Brief['domain'];
        problem: string;
    };
    if (!problem.trim())
        throw new AxalError('SOLUTION_PROBLEM_INVALID', 'A problem description is required');
    return {
        status: 'needs-user-confirmation', domain, problem, authority: 'none',
        requirements: [
            {
                id: 'domain-behavior', capability: capability[domain], description: 'Confirm the proposed domain behavior against the actual user problem.', priority: 'must'
            },
            {
                id: 'portable-exit', capability: 'export', description: 'Confirm a reversible exit and portable data requirement.', priority: 'nice'
            },
        ],
        questions: [
            'Which observable behavior and acceptance test establish success?',
            'Which requirements are mandatory or forbidden, and who confirms them?',
            'What budget horizon, effort, residency, security and integration constraints apply?',
            'What explicit comparison weights and reversal criteria does the owner choose?',
        ],
    };
}

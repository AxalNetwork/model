import type { Capability, TaskClass } from './contract.ts';

/** The kinds of work that a model must be measured on by itself. Being good at one says nothing about another. */
export const SPECIALTIES = ['codebase_reasoning', 'typescript_react', 'hono_workers', 'd1_sql', 'agent_orchestration', 'mcp_tools', 'bug_diagnosis', 'security_review', 'ci_deployment', 'venture_workflow', 'cloudflare_infrastructure', 'engineering_planning', 'venture_research', 'investor_intelligence', 'venture_operations'] as const;
export type Specialty = (typeof SPECIALTIES)[number];
/** What a request of this kind asks for, and which planner profile (`profiles/profiles.json`) may ask for it. */
export type SpecialtyRule = { taskClass: TaskClass; capability: Capability; profile: string | null };
const rule = (taskClass: TaskClass, capability: Capability, profile: string | null): SpecialtyRule => ({ taskClass, capability, profile });

export const SPECIALTY_RULES: Readonly<Record<Specialty, SpecialtyRule>> = {
  codebase_reasoning: rule('planning', 'reason', 'repository-architect'),
  typescript_react: rule('code_change', 'generate', 'react-developer'),
  hono_workers: rule('code_change', 'generate', 'worker-developer'),
  d1_sql: rule('code_change', 'generate', 'd1-specialist'),
  agent_orchestration: rule('code_change', 'generate', 'runtime-specialist'),
  mcp_tools: rule('code_change', 'generate', 'mcp-specialist'),
  bug_diagnosis: rule('triage', 'reason', 'repository-architect'),
  security_review: rule('code_review', 'reason', 'security-reviewer'),
  // It reads and explains. Releasing is a decision of a person.
  ci_deployment: rule('triage', 'reason', 'release-engineer'),
  // No profile covers it yet, so a person does this work and the gateway refuses it.
  venture_workflow: rule('planning', 'reason', null),
  // It reads the configuration through the connector and changes nothing.
  cloudflare_infrastructure: rule('triage', 'reason', 'release-engineer'),
  engineering_planning: rule('planning', 'reason', 'repository-architect'),
  // Business work about a venture. No profile covers it, and the numbers in it are calculated and not generated.
  venture_research: rule('planning', 'reason', null),
  investor_intelligence: rule('planning', 'reason', null),
  venture_operations: rule('planning', 'reason', null),
};

/** Why a request may not use this specialty, or null. */
export function specialtyProblem(s: Specialty, use: { taskClass: TaskClass; capability: Capability }): string | null {
  const r = Object.hasOwn(SPECIALTY_RULES, s) ? SPECIALTY_RULES[s] : undefined;
  if (!r) return 'unknown specialty';
  if (r.profile === null) return 'no planner profile covers this specialty; a person has to do it';
  return r.taskClass === use.taskClass && r.capability === use.capability ? null : `this specialty needs ${r.taskClass} and ${r.capability}`;
}

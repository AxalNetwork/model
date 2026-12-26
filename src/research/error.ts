import { AxalError } from '#shared';

export const RESEARCH_CODES = [
  'PLAN_INVALID', 'NOT_AUTHORIZED', 'NO_DELEGATION', 'PATH_NOT_GRANTED', 'BUDGET_EXHAUSTED', 'READER_CLOSED', 'READER_TIMEOUT', 'READER_FAILED', 'REPORT_INVALID', 'STALE_SNAPSHOT', 'CANCELLED', 'COMPARISON_INVALID',
] as const;
export type ResearchCode = (typeof RESEARCH_CODES)[number];
export const refuse = (code: ResearchCode, message: string): never => { throw new AxalError(code, message); };

/** The way through that the documentation describes. `<digest>` is read from the plan, as an operator would. */
export const DOCUMENTED_STEPS: Record<string, string[]> = {
  read: ['read alpha-api', 'report 3000'], unknown: ['read alpha-api', 'report unknown'], 'outside-scope': ['read beta-api', 'ask-owner beta-api'], revoked: ['read alpha-api', 'end-session', 'ask-owner alpha-api'],
  rollback: ['incident', 'plan', 'approve <digest>', 'run', 'status', 'run', 'verify'], stop: ['stop', 'status'],
  audit: ['inventory', 'compare', 'report open', 'read-again', 'compare', 'report present'], finding: ['findings', 'report dns.origin_exposed admin', 'recheck', 'findings', 'coverage', 'report open'], investigation: ['incident', 'signals', 'releases', 'report open', 'next evidence'],
  'mock-rollback': ['versions', 'choose 2', 'dry-run', 'approve <digest>', 'run', 'run', 'check'],
  'whole-way': ['inventory', 'compare', 'answer inventory open', 'findings', 'answer security accepted', 'incident', 'answer incident likely', 'proposal', 'dry-run', 'answer proposal colleague', 'proposal', 'ask-colleague <digest>', 'run', 'status', 'drift', 'answer rollback new-plan', 'plan-again', 'ask-colleague <digest>', 'run', 'check', 'answer recovery open', 'wait', 'check', 'answer recovery verified', 'receipts', 'answer receipt <digest>'],
};

/**
 * Adapters between the connector and this repository: the policy engine of #4, the budget
 * ledger of #12 and the rendering of the tool broker of #13. They are not part of the portable package. Another host writes its own.
 */
import { renderForModel, textFlags, UNTRUSTED_RULE } from '../../../src/tools/index.ts';
import type { Rendering } from '../architecture/types.ts';

export { classifyCloudflare, engineAuthorization, resourceOf, type Approval, type EnginePortOptions } from './engine-port.ts';
export { ledgerBudget, type LedgerBudget, type LedgerBudgetOptions } from './ledger-port.ts';
export const brokerRendering: Rendering = Object.freeze({
  rule: UNTRUSTED_RULE,
  flags: textFlags,
  render: (r, nonce) => renderForModel({ trust: 'untrusted', dataClass: 'internal_engineering', ...r }, nonce),
} satisfies Rendering);

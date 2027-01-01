import { AxalError, parseUtc } from '#shared';
import { verifiedWithdrawal, type WithdrawalAuthority, type WithdrawalHead } from '../retrieval/index.ts';

export const HOLDINGS = ['extracted-text', 'lexical-index', 'vectors', 'cached-answers', 'lessons', 'task-cache', 'evaluations', 'exports', 'backups'] as const;
type Holding = typeof HOLDINGS[number];
export type HoldingCheck = {
  status: 'purged' | 'regenerable' | 'legal-hold' | 'unmanaged' | 'unavailable' | 'unknown';
  removed: number;
  remaining: number | null;
  denied: boolean;
};

export type WithdrawalReceipt = {
  version: 1;
  owner: string;
  policy: string;
  completedAt: string;
  authority: WithdrawalHead;
  denyMs: number;
  cleanupMs: number;
  holdings: Record<Holding, HoldingCheck>;
  accessVerified: boolean;
  cleanupVerified: boolean;
};

/** A missing check or unknown copy keeps cleanup incomplete. Counts record outcomes, never source text or identifiers. */
export function withdrawalReceipt(input: Omit<WithdrawalReceipt, 'version' | 'authority' | 'accessVerified' | 'cleanupVerified' | 'holdings'>
  & { authority: WithdrawalAuthority; holdings: Partial<Record<Holding, HoldingCheck>> }): WithdrawalReceipt {
  const { owner, policy, completedAt, denyMs, cleanupMs } = input;
  if (!/^[a-z0-9_-]{1,48}$/.test(owner) || !/^[a-z0-9_.\/-]{1,48}$/.test(policy)
    || [denyMs, cleanupMs].some((n) => !Number.isFinite(n) || n < 0)) throw new AxalError('INVALID_INPUT', 'invalid withdrawal receipt metadata');
  parseUtc(completedAt);
  verifiedWithdrawal(input.authority);
  const holdings = {} as Record<Holding, HoldingCheck>;
  for (const name of HOLDINGS) {
    const { status, removed, remaining, denied } = input.holdings[name] ?? { status: 'unknown', removed: 0, remaining: null, denied: false };
    if (!['purged', 'regenerable', 'legal-hold', 'unmanaged', 'unavailable', 'unknown'].includes(status)
      || !Number.isSafeInteger(removed) || removed < 0 || (remaining !== null && (!Number.isSafeInteger(remaining) || remaining < 0))
      || typeof denied !== 'boolean') throw new AxalError('INVALID_INPUT', 'invalid withdrawal holding check');
    holdings[name] = { status, removed, remaining, denied };
  }
  const accessVerified = Object.values(holdings).every((check) => check.denied);
  const cleanupVerified = accessVerified && Object.values(holdings)
    .every((check) => ['purged', 'regenerable'].includes(check.status) && check.remaining === 0);
  return { version: 1, owner, policy, completedAt, denyMs, cleanupMs, authority: { ...input.authority.head }, holdings, accessVerified, cleanupVerified };
}

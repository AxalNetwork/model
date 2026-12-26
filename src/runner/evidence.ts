/**
 * History of an assertion across attempts. A report only: it returns the verdict it was given, so
 * no summary can turn a red run green.
 */
import { AxalError, type Sha256Digest } from '#shared';
import type { Outcome } from './reports.ts';

export interface AttemptRecord {
  assertionId: string;
  runId: string;
  attempt: number;
  /** The attempt this one retried, or null for the first. */
  retryOf: { runId: string; attempt: number } | null;
  outcome: Outcome;
  base: string;
  head: string;
  tree: Sha256Digest;
}
export type History = 'passed' | 'failed' | 'retried_to_green' | 'conflicting' | 'skipped' | 'broken_ancestry';
export interface AssertionHistory { assertionId: string; history: History; first: Outcome; last: Outcome; attempts: number; skipped: number; reusable: boolean }

const key = (r: { runId: string; attempt: number }): string => `${r.runId}#${r.attempt}`;

export function evidenceReport<V>(verdict: V, records: readonly AttemptRecord[], current: { base: string; head: string; tree: Sha256Digest }): { verdict: V; assertions: AssertionHistory[] } {
  const groups = new Map<string, AttemptRecord[]>();
  for (const r of records) {
    if (!Number.isInteger(r.attempt) || r.attempt < 1) throw new AxalError('SEMANTIC_INVALID', 'an attempt number starts at 1');
    groups.set(r.assertionId, [...(groups.get(r.assertionId) ?? []), r]);
  }
  const assertions = [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([assertionId, rs]): AssertionHistory => {
    const byKey = new Map<string, AttemptRecord>();
    let conflicting = false;
    for (const r of rs) {
      const before = byKey.get(key(r));
      if (before && before.outcome !== r.outcome) conflicting = true;
      else byKey.set(key(r), r);
    }
    const unique = [...byKey.values()];
    const roots = unique.filter((r) => r.retryOf === null);
    // Follow the retries from the first failure. Anything not on that chain is unexplained.
    const chain: AttemptRecord[] = [];
    for (let at: AttemptRecord | undefined = roots.length === 1 ? roots[0] : undefined; at && !chain.includes(at); ) {
      chain.push(at);
      const here: AttemptRecord = at;
      at = unique.find((r) => r.retryOf !== null && key(r.retryOf) === key(here));
    }
    const whole = chain.length === unique.length;
    const [first, last] = [chain[0] ?? rs[0]!, chain.at(-1) ?? rs.at(-1)!];
    const sameTree = unique.every((r) => r.base === current.base && r.head === current.head && r.tree === current.tree);
    const history: History = conflicting ? 'conflicting' : !whole ? 'broken_ancestry'
      : last.outcome === 'skipped' || last.outcome === 'todo' ? 'skipped' : last.outcome === 'failed' ? 'failed'
        : chain.some((r) => r.outcome === 'failed') ? 'retried_to_green' : 'passed';
    return { assertionId, history, first: first.outcome, last: last.outcome, attempts: unique.length, skipped: unique.filter((r) => r.outcome === 'skipped').length, reusable: sameTree && history === 'passed' };
  });
  return { verdict, assertions };
}

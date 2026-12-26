/** Builds a backlog snapshot from the evidence store of the GitHub reader. */
import type { ChangedFilesRecord, EvidenceStore, IssueRecord, PullRecord } from '../../github/read/index.ts';
import type { BacklogSnapshot, ClaimState, IssueFacts } from './contract.ts';

/**
 * The store keeps no issue body, claim or milestone, so the caller supplies
 * what it derived from them with `issueFacts` and `readClaim`. What is not
 * supplied is a gap.
 */
export function backlogFromEvidence(store: EvidenceStore, extra: { facts: ReadonlyMap<number, IssueFacts>; milestones?: ReadonlyMap<number, string>; claims: readonly ClaimState[]; claimsComplete: boolean; claimsObservedAt: string }): BacklogSnapshot {
  const reads = ['issues', 'pulls'].map((resource) => ({ resource, read: store.coverage(resource) }));
  const gaps = reads.flatMap(({ resource, read }) => read?.coverage.gaps ?? [{ resource, code: 'not-found' as const, detail: 'never read' }]);
  const times = [extra.claimsObservedAt, ...reads.map(({ read }) => read?.observedAt ?? '1970-01-01T00:00:00.000Z')].map((time) => new Date(time).toISOString());
  const files = new Map(store.current<ChangedFilesRecord>('changed-files').map((record) => [`${record.number}@${record.headSha}`, record]));
  return {
    repository: store.repository, observedAt: times.sort()[0]!,
    issues: store.current<IssueRecord>('issue').map((record) => ({ record, facts: extra.facts.get(record.number) ?? null, milestone: extra.milestones?.get(record.number) ?? null })),
    pulls: store.current<PullRecord>('pull').map((record) => ({ record, files: files.get(`${record.number}@${record.headSha}`) ?? null })),
    claims: [...extra.claims], claimsComplete: extra.claimsComplete, coverage: { complete: gaps.length === 0 && reads.every(({ read }) => read?.coverage.complete === true), gaps },
  };
}

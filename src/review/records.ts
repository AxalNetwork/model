/** Translates a review into the shared contract and the evaluation record. */
import { deriveId, digestOf, linkTo, seal, type Link, type Review } from '#shared';
import type { ExecutionEvidence } from '../../eval/spec/index.ts';
import { operationReceipts, type RecordContext, type Signed, type TrialManifest } from '../runner/index.ts';
import type { ReviewRecord } from './review.ts';

const VERDICT = { accept: 'accepted', reject: 'rejected', insufficient_evidence: 'abstained' } as const;

/** The contract wants a receipt for every check of an accepted review, so each names the replay's receipts. */
export function toContractReview(review: Signed<ReviewRecord>, replay: Signed<TrialManifest> | null, ctx: RecordContext, subject: Link): Review {
  const r = review.body;
  const receipts = replay ? operationReceipts(replay, ctx) : [];
  const receipt = receipts[0] ? linkTo('receipt', receipts[0].receipt) : null;
  return seal<'Review'>({
    kind: 'Review', id: deriveId('rev', review.digest), project: ctx.project, taskId: ctx.taskId, sourceSha: ctx.sourceSha, policyVersion: ctx.policyVersion, createdAt: r.createdAt,
    actor: { type: r.reviewer.principalId.slice(0, r.reviewer.principalId.indexOf(':')) as 'human' | 'agent', id: r.reviewer.principalId, profile: 'independent-reviewer' },
    links: [{ rel: 'output', kind: 'Artifact', id: deriveId('art', review.digest), digest: review.digest }], subject, authorId: r.author.principalId, verdict: VERDICT[r.verdict],
    checks: r.checks.map((c) => ({ name: c.name, status: c.status, receipt })),
    findings: r.findings.map((f) => ({ severity: f.severity, code: f.code, message: `${f.path}${f.line === null ? '' : `:${f.line}`} ${f.message}`.trim(), source: null })),
    limitations: [`Independence: ${r.independence}.`, ...r.limitations],
  });
}

export const withReview = (evidence: ExecutionEvidence, review: Signed<ReviewRecord>): ExecutionEvidence => ({ ...evidence, independentVerdict: review.body.verdict, reviewDigest: digestOf(review.body) });

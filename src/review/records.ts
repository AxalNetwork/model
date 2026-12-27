/** Translates a review into the shared contract and the evaluation record. */
import { AxalError, deriveId, digestOf, linkTo, seal, type Link, type OperationReceipt, type Review } from '#shared';
import type { ExecutionEvidence } from '../../eval/spec/index.ts';
import { operationReceipts, verifyJudgement, type JudgeExpectation, type JudgementReceipt, type RecordContext, type ReplayReceipt, type Signed, type TrialManifest } from '../runner/index.ts';
import { REVIEW_CHECKS, type ReviewRecord } from './review.ts';
import { invalidation, type Situation } from './standing.ts';

const VERDICT = { accept: 'accepted', reject: 'rejected', insufficient_evidence: 'abstained' } as const;

/** The contract wants a receipt for every check of an accepted review, so each names the replay's receipts. */
export function toContractReview(review: Signed<ReviewRecord>, replay: Signed<TrialManifest> | null, ctx: RecordContext, subject: Link): Review {
  return contractReview(review, (replay && operationReceipts(replay, ctx)[0]?.receipt) ?? null, ctx, subject);
}

function contractReview(review: Signed<ReviewRecord>, evidence: OperationReceipt | null, ctx: RecordContext, subject: Link): Review {
  const r = review.body;
  const receipt = evidence ? linkTo('receipt', evidence) : null;
  return seal<'Review'>({
    kind: 'Review', id: deriveId('rev', review.digest), project: ctx.project, taskId: ctx.taskId, sourceSha: ctx.sourceSha, policyVersion: ctx.policyVersion, createdAt: r.createdAt,
    actor: { type: r.reviewer.principalId.slice(0, r.reviewer.principalId.indexOf(':')) as 'human' | 'agent', id: r.reviewer.principalId, profile: 'independent-reviewer' },
    links: [{ rel: 'output', kind: 'Artifact', id: deriveId('art', review.digest), digest: review.digest }], subject, authorId: r.author.principalId, verdict: VERDICT[r.verdict],
    checks: r.checks.map((c) => ({ name: c.name, status: c.status, receipt })),
    findings: r.findings.map((f) => ({ severity: f.severity, code: f.code, message: `${f.path}${f.line === null ? '' : `:${f.line}`} ${f.message}`.trim(), source: null })),
    limitations: [`Independence: ${r.independence}.`, ...r.limitations],
  });
}

/** What a judge outside the process of the change found, and what the host itself expects of it. */
export interface JudgedChange { receipt: JudgementReceipt; want: Omit<JudgeExpectation, 'now'>; by: Parameters<typeof verifyJudgement>[2] }

/**
 * The review for a handoff: about the canonical patch, and resting on the one receipt that travels with it. It refuses
 * whatever is not a complete, current acceptance by a principal of another controller. The reviewer still has to sign it.
 */
export function handoffReview(review: Signed<ReviewRecord>, replay: ReplayReceipt, judged: JudgedChange, ctx: RecordContext, situation: Situation): Review {
  const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };
  const r = review.body;
  const why = invalidation(review, situation);
  if (why) refuse(why, 'the review does not hold for this change now');
  if (r.verdict !== 'accept' || r.reasons.length) refuse('REVIEW_NOT_ACCEPTED', 'the review did not accept the change');
  if (r.independence !== 'independent_principal') refuse('REVIEW_NOT_INDEPENDENT', 'the author and the reviewer have the same controller');
  if (r.checks.length !== REVIEW_CHECKS.length || REVIEW_CHECKS.some((name) => r.checks.filter((c) => c.name === name && c.status === 'passed').length !== 1) || r.replay === null) refuse('REVIEW_INCOMPLETE', 'a check of the review is missing or did not pass');
  if (replay.subject.change !== r.bindings.change || digestOf(replay.subject) !== replay.record.inputDigest || replay.record.status !== 'succeeded') refuse('REVIEW_OTHER_EVIDENCE', 'the receipt is not a passed replay of the reviewed change');
  const digest = replay.subject.patchDigest;
  // The replay ran in the process of the changed code. Only a judge outside that process can speak for the change.
  if (!judged) refuse('JUDGE_MISSING', 'no judge outside the process of the change has looked at it');
  const doubts = verifyJudgement(judged.receipt, { ...judged.want, now: situation.now }, judged.by);
  if (doubts.length) refuse('JUDGE_REFUSED', `the judgement proves nothing: ${doubts.join(', ')}`);
  if (judged.receipt.subject.patchDigest !== digest || judged.want.change !== r.bindings.change || judged.by.authorId !== r.author.principalId || judged.by.taskId !== ctx.taskId) refuse('REVIEW_OTHER_EVIDENCE', 'the judgement is about another change or author');
  return contractReview(review, replay.record, ctx, { rel: 'subject', kind: 'Artifact', id: deriveId('art', 'patch', digest), digest });
}

export const withReview = (evidence: ExecutionEvidence, review: Signed<ReviewRecord>): ExecutionEvidence => ({ ...evidence, independentVerdict: review.body.verdict, reviewDigest: digestOf(review.body) });

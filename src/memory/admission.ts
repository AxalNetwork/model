import { AxalError, decisionRefusal, validateRecord, type ContractRecord, type Decision, type OperationReceipt, type Review, type SourceRef } from '#shared';
import { isRevoked, type LedgerEntry } from '../intake/index.ts';
import { looksLikeInstruction } from '../retrieval/index.ts';
import { refuse } from './error.ts';
import type { HoldoutGuard } from './holdout.ts';
import { assertLesson, isNegative, type Lesson } from './lesson.ts';

export const ADMIT = 'memory.admit', ACTIVATE = 'memory.activate', RESOLVE = 'memory.resolve';
/** A lesson with everything needed to check it again anywhere, down to the original evidence. */
export type Bundle = { lesson: Lesson; records: ContractRecord[]; review: Review; decision: Decision };
export type Trust = {
  project: string; policyVersion: string;
  /** Session 04's check that a record really comes from the actor it names and still stands. Anything but true refuses. */
  isAuthentic: (r: Review | Decision) => boolean;
};
export const authentic = (t: Trust, r: Review | Decision): boolean => { try { return t.isAuthentic(r) === true; } catch { return false; } };

const RAW = /^\s*(?:human|user|assistant|system|guest)\s*:|^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?[^\n]*\n\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|<\|(?:im_start|system|user|assistant)/im;
/** What an answer can rest on. A claim, a summary or a tool's output is about evidence and is not evidence itself. */
const ORIGINAL = new Set<SourceRef['sourceType']>(['git_blob', 'git_commit', 'drive_revision', 'github_pull_request', 'ci_run']);

/** The lesson and its evidence belong together and suffice for its kind. This says nothing about being reviewed. */
export function checkEvidence(value: Lesson, records: readonly ContractRecord[], project: string): Lesson {
  const l = assertLesson(value);
  if (l.project !== project) refuse('LESSON_INVALID', 'the lesson belongs to another project');
  const prose = [l.title, l.guidance, l.rootCause ?? '', l.applicability.bounds, ...l.failedAttempts.flatMap((a) => [a.summary, a.reason])];
  if (prose.some((t) => RAW.test(t))) refuse('RAW_LOG_OR_PROMPT', 'the lesson contains a transcript or a raw log');
  if (prose.some(looksLikeInstruction)) refuse('INSTRUCTION_LIKE_TEXT', 'the lesson contains text that addresses its reader as an operator');

  const byId = new Map(records.map((r) => [r.id, r]));
  if (byId.size !== records.length || records.length !== l.evidence.length) refuse('EVIDENCE_MISSING', 'the records are not exactly the evidence that the lesson names');
  for (const link of l.evidence) {
    const r = byId.get(link.id);
    if (!r || r.kind !== link.kind) { refuse('EVIDENCE_MISSING', 'a record that the lesson names is missing'); continue; }
    if (!validateRecord(r, { project }).ok || r.digest !== link.digest) refuse('EVIDENCE_CHANGED', 'a record differs from the one that the lesson names');
  }
  const get = <T extends ContractRecord>(id: string, kind: T['kind']) => { const r = byId.get(id); return r?.kind === kind ? (r as T) : null; };
  const sources = records.filter((r): r is SourceRef => r.kind === 'SourceRef');
  for (const s of sources) {
    if (s.rights !== 'permitted' || s.sensitivity === 'restricted' || (s.evidenceState !== 'observed' && s.evidenceState !== 'verified')) refuse('EVIDENCE_NOT_PERMITTED', 'a source is not permitted or was not observed');
    const key = l.sourceKeys.find((k) => k.source === s.id)?.key;
    if (!key || (s.sourceType === 'drive_revision' && s.locator.split(' ')[0] !== key)) refuse('EVIDENCE_NOT_PERMITTED', 'a source has no rights key, or names another one');
  }
  if (l.sourceKeys.length !== sources.length) refuse('EVIDENCE_NOT_PERMITTED', 'rights keys and sources do not match');
  if (!sources.some((s) => ORIGINAL.has(s.sourceType) && s.contentDigest)) refuse('LESSON_NEEDS_ORIGINAL_EVIDENCE', 'no original source supports the lesson');

  const receipts = l.tests.map((t) => get<OperationReceipt>(t.receipt, 'OperationReceipt'));
  if (receipts.some((r) => !r) || l.failedAttempts.some((a) => a.receipt && !get(a.receipt, 'OperationReceipt'))) refuse('EVIDENCE_MISSING', 'a test or attempt names no receipt in the evidence');
  const outcome = l.outcomeReview ? get<Review>(l.outcomeReview, 'Review') : null;
  if (l.outcomeReview && !outcome) refuse('EVIDENCE_MISSING', 'the review of the change is not in the evidence');
  const ran = (status: OperationReceipt['status']) => receipts.some((r) => r!.status === status && r!.evidenceState !== 'unavailable');

  if (isNegative(l.kind) && !l.applicability.bounds.trim()) refuse('LESSON_TOO_BROAD', 'a lesson about what to avoid must say where it stops applying');
  // A trailing slash is a whole subtree. One failure does not condemn a directory.
  if (isNegative(l.kind) && l.scope.paths.some((p) => p.endsWith('/'))) refuse('LESSON_TOO_BROAD', 'a lesson about what to avoid must name files');
  if (['accepted_fix', 'rejected_patch', 'failed_approach'].includes(l.kind) && !l.scope.symbols.length) refuse('LESSON_TOO_BROAD', 'a lesson about code must name a symbol, or a later change to that code would go unnoticed');
  const wants = { accepted_fix: 'accepted', rejected_patch: 'rejected', security_finding: 'accepted', incident_root_cause: 'accepted' }[l.kind as string];
  if (wants && outcome?.verdict !== wants) refuse('LESSON_NEEDS_REVIEWED_OUTCOME', `this kind of lesson needs a review whose verdict is ${wants}`);
  if ((l.kind === 'accepted_fix' || l.kind === 'rejected_patch') && !l.change) refuse('LESSON_INVALID', 'the lesson does not name the change');
  if (l.kind === 'accepted_fix' && (!receipts.length || receipts.some((r) => r!.status !== 'succeeded' || r!.evidenceState === 'unavailable'))) refuse('LESSON_NEEDS_TEST_RECEIPT', 'an accepted fix needs tests that ran and passed');
  if (l.kind === 'failed_approach' && !ran('failed')) refuse('LESSON_NEEDS_TEST_RECEIPT', 'a failed approach needs a run that failed');
  if (l.kind === 'incident_root_cause' && !l.rootCause) refuse('LESSON_INVALID', 'the lesson names no root cause');
  return l;
}

/** Whether any source behind the lesson has been withdrawn, by key or by the same bytes. */
export function isWithdrawn(l: Lesson, records: readonly ContractRecord[], ledger: readonly LedgerEntry[]): boolean {
  return records.some((r) => r.kind === 'SourceRef' && [r.id, l.sourceKeys.find((k) => k.source === r.id)?.key ?? ''].some((sourceKey) => isRevoked(ledger, { sourceKey, use: 'retrieval', ...(r.contentDigest ? { contentDigest: r.contentDigest } : {}) })));
}

/** A person who neither wrote the lesson nor its underlying change has reviewed it, and another decision admits it. */
export function checkAdmission(b: Bundle, t: Trust, now: string, policyVersion: string): void {
  const l = b.lesson, v = validateRecord(b.review, { project: t.project, kind: 'Review' }), d = validateRecord(b.decision, { project: t.project, kind: 'Decision' });
  if (!v.ok || !d.ok) throw new AxalError('ADMISSION_REFUSED', 'the review or the decision is not a valid record');
  const { review, decision } = b, outcome = b.records.find((r): r is Review => r.id === l.outcomeReview && r.kind === 'Review');
  const writers = new Set([l.author, ...(outcome ? [outcome.authorId] : [])]);
  if (writers.has(review.actor.id) || writers.has(decision.actor.id) || review.authorId !== l.author) refuse('SELF_PROMOTION', 'the author of a lesson or of its change cannot review or admit it');
  if (review.subject.id !== l.id || review.subject.digest !== l.digest || review.verdict !== 'accepted' || !review.checks.length || review.checks.some((c) => c.status !== 'passed')) refuse('REVIEW_NOT_ACCEPTED', 'no accepted review covers exactly this lesson');
  if (decision.actor.type !== 'human' || decision.decisionType !== 'memory_admission' || decision.subject.kind !== 'Artifact') refuse('ADMISSION_REFUSED', 'only a person can admit a lesson');
  const no = decisionRefusal(decision, { subject: l, action: ADMIT, policyVersion, now });
  if (no) refuse('ADMISSION_REFUSED', `the decision does not admit this lesson: ${no}`);
  if (review.createdAt > decision.createdAt) refuse('ADMISSION_REFUSED', 'the decision came before the review');
  if (!authentic(t, review) || !authentic(t, decision)) refuse('NOT_AUTHENTIC', 'the review or the decision is not authentic or was withdrawn');
  if (now >= l.expiresAt) refuse('LESSON_EXPIRED', 'the lesson has expired');
}

export function checkHoldout(l: Lesson, records: readonly ContractRecord[], guard: HoldoutGuard | null): void {
  if (!guard) return void refuse('HOLDOUT_GUARD_UNAVAILABLE', 'the sealed evaluation set cannot be checked');
  const text = [l.title, l.guidance, l.rootCause ?? '', l.applicability.bounds, ...l.failedAttempts.flatMap((a) => [a.summary, a.reason]), ...records.flatMap((r) => (r.kind === 'Claim' ? [r.statement] : r.kind === 'Review' ? r.findings.map((f) => f.message) : []))];
  const keys = [l.change ?? '', ...records.flatMap((r) => (r.kind === 'SourceRef' ? [r.locator, `${r.locator}@${r.revision}`, r.contentDigest ?? '', ...(r.sourceType === 'git_commit' ? [r.revision] : [])] : [r.id]))].filter(Boolean);
  if (guard.overlaps(text, keys)) refuse('HOLDOUT_OVERLAP', 'the lesson overlaps the sealed evaluation set');
}

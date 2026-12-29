import { AxalError, decisionRefusal, validateRecord, type Claim, type ContractRecord, type Decision, type OperationReceipt, type Review, type SourceRef } from '#shared';
import { isRevoked, type LedgerEntry } from '../intake/index.ts';
import { looksLikeInstruction } from '../retrieval/index.ts';
import { refuse } from './error.ts';
import type { HoldoutCheck } from './holdout-port.ts';
import { assertLesson, isNegative, type Lesson } from './lesson.ts';

export const ADMIT = 'memory.admit', ACTIVATE = 'memory.activate', RESOLVE = 'memory.resolve';
/** A lesson with everything needed to check it again anywhere, down to the original evidence. */
export type Bundle = { lesson: Lesson; records: ContractRecord[]; review: Review; decision: Decision };
export type Trust = {
  project: string; policyVersion: string;
  /** Session 04's check that a record really comes from the actor it names and still stands. Anything but true refuses. */
  isAuthentic: (r: Review | Decision) => boolean;
  /** Whether this source may be used now: its licence, its permission and their dates. Anything but true refuses. */
  mayUse: (source: SourceRef, key: string, file: string | null, now: string) => boolean;
  /** Whether this person, who reviews or decides, answers to somebody other than every one of these writers. Anything but true refuses. */
  independent: (judge: string, writers: readonly string[]) => boolean;
};
/** Rights are read again at every use. A licence that changed or ran out hides a lesson without anyone having to withdraw it. */
export function checkRights(l: Lesson, records: readonly ContractRecord[], t: Trust, now: string): void {
  for (const r of records) if (r.kind === 'SourceRef') {
    const k = l.sourceKeys.find((x) => x.source === r.id);
    let ok = false;
    try { ok = !!k && t.mayUse(r, k.key, k.file, now) === true; } catch { /* refused below */ }
    if (!ok) refuse('RIGHTS_NOT_CURRENT', 'a source behind the lesson may not be used now');
  }
}
export const authentic = (t: Trust, r: Review | Decision): boolean => { try { return t.isAuthentic(r) === true; } catch { return false; } };

/** Two accounts of one controller are one party. This holds for whoever reviews and for whoever admits, activates or settles. */
export const apart = (t: Trust, judge: string, writers: Iterable<string>): boolean => { try { return t.independent(judge, [...writers]) === true; } catch { return false; } };

const RAW = /^\s*(?:human|user|assistant|system|guest)\s*:|^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?[^\n]*\n\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|<\|(?:im_start|system|user|assistant)/im;
/** What an answer can rest on. A claim, a summary or a tool's output is about evidence and is not evidence itself. */
const ORIGINAL = new Set<SourceRef['sourceType']>(['git_blob', 'git_commit', 'drive_revision', 'github_pull_request', 'ci_run']);

/** Every string inside a value. A hidden field is as good a place for text as any other. */
const leaves = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(leaves) : []);
/** Everyone whose own work the lesson judges: its author, and the author of the change behind it. */
export const writersOf = (l: Lesson, records: readonly ContractRecord[]): Set<string> => { const o = outcomeOf(l, records); return new Set([l.author, ...(o ? [o.authorId] : [])]); };
const outcomeOf = (l: Lesson, records: readonly ContractRecord[]) => records.find((r): r is Review => r.id === l.outcomeReview && r.kind === 'Review');

/** The lesson and its evidence belong together and suffice for its kind. This says nothing about being reviewed. */
export function checkEvidence(value: Lesson, records: readonly ContractRecord[], project: string): Lesson {
  const l = assertLesson(value);
  if (l.project !== project) refuse('LESSON_INVALID', 'the lesson belongs to another project');
  const prose = [...leaves({ ...l, author: '' }), ...records.flatMap((r) => (r.kind === 'Claim' ? leaves([r.statement, r.uncertainty]) : r.kind === 'Review' ? leaves([r.checks.map((x) => x.name), r.findings.map((f) => f.message), r.limitations]) : r.kind === 'OperationReceipt' ? leaves(r.error) : []))];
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
  // Commits of the code that the lesson is about. A blob or a run from any other commit says nothing about this change.
  const at = new Set([l.base, l.change]);
  for (const s of sources) {
    if ((s.sourceType === 'git_blob' || s.sourceType === 'git_commit') && [l.scope.repository, `github:${l.scope.repository}`].includes(s.locator) && !at.has(s.revision)) refuse('EVIDENCE_OF_OTHER_COMMIT', 'a source from this repository is neither at the base nor at the change');
    if (s.rights !== 'permitted' || s.sensitivity === 'restricted' || (s.evidenceState !== 'observed' && s.evidenceState !== 'verified')) refuse('EVIDENCE_NOT_PERMITTED', 'a source is not permitted or was not observed');
    const k = l.sourceKeys.find((x) => x.source === s.id);
    if (!k || (s.sourceType === 'drive_revision' && (s.locator.split(' ')[0] !== k.key || !k.file))) refuse('EVIDENCE_NOT_PERMITTED', 'a source has no rights key or file digest, or names another key');
  }
  if (l.sourceKeys.length !== sources.length) refuse('EVIDENCE_NOT_PERMITTED', 'rights keys and sources do not match');
  if (!sources.some((s) => ORIGINAL.has(s.sourceType) && s.contentDigest)) refuse('LESSON_NEEDS_ORIGINAL_EVIDENCE', 'no original source supports the lesson');

  // A record may quote a source that the lesson leaves out. Then a withdrawal of that source would find nothing.
  for (const r of records) {
    const cited = [...r.links, ...(r.kind === 'Review' ? r.findings.flatMap((f) => (f.source ? [f.source] : [])) : [])].filter((x) => x.kind === 'SourceRef' || x.kind === 'Claim');
    if (cited.some((x) => byId.get(x.id)?.digest !== x.digest)) refuse('EVIDENCE_MISSING', 'a record cites a source that the lesson does not name');
    if (r.kind === 'Claim' && !cited.some((x) => x.kind === 'SourceRef')) refuse('EVIDENCE_MISSING', 'a claim names no source');
  }

  // Whoever writes the lesson has seen something that speaks against it. That is for a person to settle first.
  if (l.evidence.some((x) => x.rel === 'contradicts')) refuse('EVIDENCE_DISPUTED', 'the lesson names evidence against itself');
  const claims = records.filter((r): r is Claim => r.kind === 'Claim');
  if (claims.some((r) => ['conflicting', 'stale', 'revoked', 'unavailable'].includes(r.evidenceState))) refuse('EVIDENCE_DISPUTED', 'a claim behind the lesson is disputed, out of date, withdrawn or missing');

  const receipts = l.tests.map((t) => get<OperationReceipt>(t.receipt, 'OperationReceipt'));
  if (receipts.some((r) => !r) || l.failedAttempts.some((a) => a.receipt && !get(a.receipt, 'OperationReceipt'))) refuse('EVIDENCE_MISSING', 'a test or attempt names no receipt in the evidence');
  const outcome = l.outcomeReview ? get<Review>(l.outcomeReview, 'Review') : null;
  if (l.outcomeReview && !outcome) refuse('EVIDENCE_MISSING', 'the review of the change is not in the evidence');
  const ran = (status: OperationReceipt['status']) => receipts.some((r) => r!.status === status && r!.evidenceState !== 'unavailable');

  if (isNegative(l.kind) && !l.applicability.bounds.trim()) refuse('LESSON_TOO_BROAD', 'a lesson about what to avoid must say where it stops applying');
  // A trailing slash is a whole subtree. One failure does not condemn a directory.
  if (isNegative(l.kind) && l.scope.paths.some((p) => p.endsWith('/'))) refuse('LESSON_TOO_BROAD', 'a lesson about what to avoid must name files');
  if (['accepted_fix', 'rejected_patch', 'failed_approach'].includes(l.kind) && !l.scope.symbols.length) refuse('LESSON_TOO_BROAD', 'a lesson about code must name a symbol, or a later change to that code would go unnoticed');
  if ([...receipts, outcome].some((r) => r && !at.has(r.sourceSha))) refuse('EVIDENCE_OF_OTHER_COMMIT', 'a test or the review of the change belongs to another commit');
  if (outcome && (l.kind === 'accepted_fix' || l.kind === 'rejected_patch')) {
    // Otherwise a review of one change could stand beside the test of another.
    if (receipts.some((r) => !outcome.checks.some((c) => c.receipt?.id === r!.id && c.receipt.digest === r!.digest))) refuse('EVIDENCE_NOT_REVIEWED', 'the review of the change did not see a test that the lesson names');
    if (receipts.some((r) => (r!.finishedAt ?? r!.createdAt) > outcome.createdAt)) refuse('EVIDENCE_NOT_REVIEWED', 'the change was reviewed before its tests had ended');
  }
  // The order of answers follows the confidence, so its writer cannot simply claim it.
  if (l.confidence === 'high' && (l.kind !== 'architecture_decision' && !receipts.some((r) => (r!.status === 'succeeded' || r!.status === 'failed') && r!.evidenceState !== 'unavailable') || claims.some((r) => r.evidenceState === 'inferred' || r.evidenceState === 'reported'))) refuse('CONFIDENCE_UNSUPPORTED', 'high confidence needs a test that ran or a decision, and no claim that is only inferred or reported');
  const wants = { accepted_fix: 'accepted', rejected_patch: 'rejected', security_finding: 'accepted', incident_root_cause: 'accepted' }[l.kind as string];
  if (wants && outcome?.verdict !== wants) refuse('LESSON_NEEDS_REVIEWED_OUTCOME', `this kind of lesson needs a review whose verdict is ${wants}`);
  if ((l.kind === 'accepted_fix' || l.kind === 'rejected_patch') && !l.change) refuse('LESSON_INVALID', 'the lesson does not name the change');
  if (l.kind === 'accepted_fix' && (!receipts.length || receipts.some((r) => r!.status !== 'succeeded' || r!.evidenceState === 'unavailable'))) refuse('LESSON_NEEDS_TEST_RECEIPT', 'an accepted fix needs tests that ran and passed');
  if (l.kind === 'failed_approach' && !ran('failed')) refuse('LESSON_NEEDS_TEST_RECEIPT', 'a failed approach needs a run that failed');
  if (l.kind === 'architecture_decision' && !l.applicability.decisions.length) refuse('LESSON_TOO_BROAD', 'a lesson from a decision must name it, or its replacement would go unnoticed');
  if (l.kind === 'incident_root_cause' && !l.rootCause) refuse('LESSON_INVALID', 'the lesson names no root cause');
  return l;
}

/** Whether some withdrawal names bytes and reaches retrieval. */
export const namesBytes = (ledger: readonly LedgerEntry[]): boolean => ledger.some((r) => r.contentDigest && isRevoked([r], { sourceKey: r.sourceKey, use: 'retrieval' }));
/** Whether any source behind the lesson has been withdrawn, by key or by the same bytes. */
export function isWithdrawn(l: Lesson, records: readonly ContractRecord[], ledger: readonly LedgerEntry[]): boolean {
  return records.some((r) => {
    if (r.kind !== 'SourceRef') return false;
    const k = l.sourceKeys.find((x) => x.source === r.id);
    // The bytes are unknown, so any withdrawal that names bytes may mean this file.
    if (!k?.file && namesBytes(ledger)) return true;
    return [r.id, k?.key].some((sourceKey) => [r.contentDigest, k?.file].some((d) => isRevoked(ledger, { sourceKey: sourceKey ?? '', use: 'retrieval', ...(d ? { contentDigest: d } : {}) })));
  });
}

/** A person who neither wrote the lesson nor its underlying change has reviewed it, and another decision admits it. */
export function checkAdmission(b: Bundle, t: Trust, now: string, policyVersion: string): void {
  const l = b.lesson, v = validateRecord(b.review, { project: t.project, kind: 'Review' }), d = validateRecord(b.decision, { project: t.project, kind: 'Decision' });
  if (!v.ok || !d.ok) throw new AxalError('ADMISSION_REFUSED', 'the review or the decision is not a valid record');
  const { review, decision } = b, outcome = outcomeOf(l, b.records), writers = writersOf(l, b.records);
  if (writers.has(review.actor.id) || writers.has(decision.actor.id) || review.authorId !== l.author) refuse('SELF_PROMOTION', 'the author of a lesson or of its change cannot review or admit it');
  if (review.subject.id !== l.id || review.subject.digest !== l.digest || review.verdict !== 'accepted' || !review.checks.length || review.checks.some((c) => c.status !== 'passed')) refuse('REVIEW_NOT_ACCEPTED', 'no accepted review covers exactly this lesson');
  if (decision.actor.type !== 'human' || decision.decisionType !== 'memory_admission' || decision.subject.kind !== 'Artifact') refuse('ADMISSION_REFUSED', 'only a person can admit a lesson');
  const no = decisionRefusal(decision, { subject: l, action: ADMIT, policyVersion, now });
  if (no) refuse('ADMISSION_REFUSED', `the decision does not admit this lesson: ${no}`);
  if (review.createdAt > decision.createdAt) refuse('ADMISSION_REFUSED', 'the decision came before the review');
  if (!authentic(t, review) || !authentic(t, decision) || (outcome && !authentic(t, outcome))) refuse('NOT_AUTHENTIC', 'the review or the decision is not authentic or was withdrawn');
  if (!apart(t, review.actor.id, writers)) refuse('SELF_PROMOTION', 'the reviewer is not independent of everyone who wrote the lesson or its change');
  if (!apart(t, decision.actor.id, writers)) refuse('SELF_PROMOTION', 'whoever admits the lesson is not independent of everyone who wrote it or its change');
  if (now >= l.expiresAt) refuse('LESSON_EXPIRED', 'the lesson has expired');
  checkRights(l, b.records, t, now);
}

/** What the sealed set is asked about a lesson: every text in it and in its evidence, and every name. */
export function holdoutTexts(l: Lesson, records: readonly ContractRecord[]): { texts: string[]; names: string[] } {
  // Records come back from the store in another order than they went in. The question must be the same one both times.
  const once = (xs: string[]) => [...new Set(xs)].filter(Boolean).sort(), texts = once(leaves([l, records]));
  // Every lesson from one base shares that commit, so it does not identify a case.
  const shared = new Set([l.base, ...records.map((r) => r.sourceSha)]);
  return { texts, names: once([...texts.filter((t) => !shared.has(t)), ...records.flatMap((r) => (r.kind === 'SourceRef' ? [`${r.locator}@${r.revision}`] : []))]) };
}
export function checkHoldout(l: Lesson, records: readonly ContractRecord[], guard: HoldoutCheck | null): void {
  if (!guard) return void refuse('HOLDOUT_GUARD_UNAVAILABLE', 'the sealed evaluation set cannot be checked');
  const { texts, names } = holdoutTexts(l, records);
  // Only a plain no lets it pass.
  if (guard.overlaps(texts, names) !== false) refuse('HOLDOUT_OVERLAP', 'the lesson overlaps the sealed evaluation set');
}

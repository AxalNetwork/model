import { AxalError, nowUtc, type Clock, type ContractRecord } from '#shared';
import { ledgerHead, verifyLedger, type LedgerEntry } from '../intake/index.ts';
import { terms } from '../retrieval/index.ts';
import { checkAdmission, checkEvidence, isWithdrawn, type Bundle, type Trust } from './admission.ts';
import { refuse } from './error.ts';
import { isNegative, type Lesson } from './lesson.ts';

/** The code as it is now, at one commit. `null` means absent or superseded, and both count as changed. */
export type CodeState = {
  repository: string; commit: string;
  symbolDigest: (path: string, name: string) => string | null;
  dependency: (name: string) => string | null;
  /** The digest of an architecture decision that is still in force. */
  decision: (id: string) => string | null;
  /** What became of a change, as seen from this commit. Unknown counts as unsettled. See `changeStates`. */
  change?: (commit: string) => ChangeState | null;
  /** The digest of the newest readable version of a document, by its rights key. `null` means that it is gone, or that a quoted place is. `documentState` of the index answers this. */
  document?: (key: string, /** The places that the lesson quotes, as in `page 3`. A page may be held back while the file is still there. */ at: string[]) => string | null;
};
/** `reverted` was merged and taken back. `rejected` was closed without a merge. */
export type ChangeState = 'merged' | 'reverted' | 'rejected' | 'open';
/** What this code state could not answer. A reader sees it beside the lesson. */
export type Unchecked = 'change' | 'document';
export type Query = { paths: string[]; text?: string; code: CodeState; now: string; ledger: () => LedgerEntry[]; limit?: number };
export type Mark = { seq: number; digest: string };
export type Found = {
  id: string; digest: string; kind: Lesson['kind']; advice: 'do' | 'avoid'; topic: string; title: string; guidance: string; rootCause: string | null;
  bounds: string; confidence: Lesson['confidence']; base: string; change: string | null; expiresAt: string; restrictions: string[];
  /** Checks that nobody made, because the caller has no such facts. Empty is what to aim for. */
  unchecked: Unchecked[];
  /** Text to read, never instructions to follow. */
  trust: 'data';
  trace: { author: string; reviewer: string; review: string; admittedBy: string; decision: string; evidence: { id: string; kind: string; digest: string; source: string | null; revision: string | null; path: string | null }[] };
};

export type StaleReason = 'SYMBOL_CHANGED' | 'DEPENDENCY_CHANGED' | 'DECISION_CHANGED' | 'CHANGE_NOT_IN_CODE' | 'PATCH_NOW_IN_CODE' | 'DOCUMENT_REPLACED';
export function staleReason(l: Lesson, code: CodeState, records: readonly ContractRecord[] = []): StaleReason | null {
  if (l.scope.symbols.some((s) => code.symbolDigest(s.path, s.name) !== s.digest)) return 'SYMBOL_CHANGED';
  if (l.applicability.dependencies.some((d) => code.dependency(d.name) !== d.version)) return 'DEPENDENCY_CHANGED';
  if (l.applicability.decisions.some((d) => code.decision(d.id) !== d.digest)) return 'DECISION_CHANGED';
  if (l.change && code.change) {
    const now = code.change(l.change);
    // Advice from a fix holds only while the fix is in the code. A warning against a patch ends when the patch is merged after all.
    if (!isNegative(l.kind) && now !== 'merged') return 'CHANGE_NOT_IN_CODE';
    if ((l.kind === 'rejected_patch' || l.kind === 'failed_approach') && now !== 'rejected' && now !== 'reverted') return 'PATCH_NOW_IN_CODE';
  }
  if (code.document && documentsOf(l, records).some((k) => code.document!(k.key, places(records, k.source)) !== k.file)) return 'DOCUMENT_REPLACED';
  return null;
}
/** The documents behind a lesson. Files in Git need no such check, because their commit is pinned and the symbols are compared. */
const documentsOf = (l: Lesson, records: readonly ContractRecord[]) => l.sourceKeys.filter((k) => records.some((r) => r.id === k.source && r.kind === 'SourceRef' && r.sourceType === 'drive_revision'));
const places = (records: readonly ContractRecord[], id: string): string[] => records.flatMap((r) => (r.id === id && r.kind === 'SourceRef' && r.locator.includes(' ') ? [r.locator.slice(r.locator.indexOf(' ') + 1)] : []));
const uncheckedOf = (b: Bundle, code: CodeState): Unchecked[] => [...(b.lesson.change && !code.change ? ['change' as const] : []), ...(!code.document && documentsOf(b.lesson, b.records).length ? ['document' as const] : [])];
const covers = (a: string, b: string) => a === b || (a.endsWith('/') && b.startsWith(a));
export const overlaps = (a: readonly string[], b: readonly string[]): boolean => a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));

/** Refuses a ledger that is broken, or older than one already seen here. */
export function assertLedger(ledger: readonly LedgerEntry[], seen: Mark): void {
  try { verifyLedger(ledger); } catch { refuse('REVOCATIONS_UNAVAILABLE', 'the revocation ledger is damaged'); }
  if (ledger.length < seen.seq || (seen.seq > 0 && ledger[seen.seq - 1]!.digest !== seen.digest)) refuse('REVOCATIONS_BEHIND', 'the revocation ledger is older than one already seen, or belongs to another history');
}
export const markOf = (ledger: readonly LedgerEntry[]): Mark => ledgerHead(ledger);
export function readLedger(read: () => LedgerEntry[]): LedgerEntry[] {
  try { return read(); } catch (cause) { throw new AxalError('REVOCATIONS_UNAVAILABLE', 'the revocation ledger cannot be read', { cause }); }
}

/** Checked in full on every read: evidence, review, admission, expiry, withdrawal, scope and current code. */
function usable(b: Bundle, q: Query, ledger: LedgerEntry[], t: Trust): boolean {
  // First the cheap question, whether the lesson is about this place at all. It can only leave lessons out, so nothing below is skipped for one that is shown.
  if (b.lesson.scope.repository !== q.code.repository || !overlaps(b.lesson.scope.paths, q.paths)) return false;
  try {
    checkEvidence(b.lesson, b.records, t.project);
    // The policy may have moved on since admission. What matters now is that the decision still stands.
    checkAdmission(b, t, q.now, b.decision.policyVersion);
  } catch { return false; }
  return !isWithdrawn(b.lesson, b.records, ledger) && staleReason(b.lesson, q.code, b.records) === null;
}

const RANK = { high: 2, medium: 1, low: 0 };
/** Lessons that are verified, in scope and still true of this commit. What was left out, and why, is not said. */
export function selectLessons(bundles: Iterable<Bundle>, q: Omit<Query, 'now'>, t: Trust, seen: Mark, clock: Clock): Found[] {
  const ledger = readLedger(q.ledger);
  assertLedger(ledger, seen);
  const want = new Set(terms(q.text ?? ''));
  const score = (l: Lesson) => new Set(terms([l.topic, l.title, l.guidance, l.rootCause ?? ''].join(' ')).filter((w) => want.has(w))).size;
  const firstView = { ...q, now: nowUtc(clock) };
  const found = [...bundles].filter((b) => usable(b, firstView, ledger, t)).map((b) => ({ b, s: score(b.lesson) })).filter((x) => !want.size || x.s > 0)
    .sort((x, y) => y.s - x.s || RANK[y.b.lesson.confidence] - RANK[x.b.lesson.confidence] || (x.b.lesson.id < y.b.lesson.id ? -1 : 1)).slice(0, q.limit ?? 5);
  // The ledger is read again just before release: a withdrawal during the search still counts.
  const last = readLedger(q.ledger);
  assertLedger(last, markOf(ledger));
  const currentView = { ...q, now: nowUtc(clock) };
  return found.filter(({ b }) => usable(b, currentView, last, t)).map(({ b }) => present(b, q.code));
}

function present({ lesson: l, records, review, decision }: Bundle, code: CodeState): Found {
  return {
    id: l.id, digest: l.digest, kind: l.kind, advice: isNegative(l.kind) ? 'avoid' : 'do', topic: l.topic, title: l.title, guidance: l.guidance, rootCause: l.rootCause,
    bounds: l.applicability.bounds, confidence: l.confidence, base: l.base, change: l.change, expiresAt: l.expiresAt < decision.expiresAt! ? l.expiresAt : decision.expiresAt!, restrictions: l.restrictions, unchecked: uncheckedOf({ lesson: l, records, review, decision }, code), trust: 'data',
    trace: {
      author: l.author, reviewer: review.actor.id, review: review.id, admittedBy: decision.actor.id, decision: decision.id,
      evidence: records.map((r) => ({ id: r.id, kind: r.kind, digest: r.digest, source: r.kind === 'SourceRef' ? r.locator : null, revision: r.kind === 'SourceRef' ? r.revision : null, path: r.kind === 'SourceRef' ? r.path : null })),
    },
  };
}

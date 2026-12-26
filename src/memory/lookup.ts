import { AxalError } from '#shared';
import { ledgerHead, verifyLedger, type LedgerEntry } from '../intake/index.ts';
import { terms } from '../retrieval/index.ts';
import { authentic, checkAdmission, checkEvidence, isWithdrawn, type Bundle, type Trust } from './admission.ts';
import { refuse } from './error.ts';
import { isNegative, type Lesson } from './lesson.ts';

/** The code as it is now, at one commit. `null` means absent or superseded, and both count as changed. */
export type CodeState = {
  repository: string; commit: string;
  symbolDigest: (path: string, name: string) => string | null;
  dependency: (name: string) => string | null;
  /** The digest of an architecture decision that is still in force. */
  decision: (id: string) => string | null;
};
export type Query = { paths: string[]; text?: string; code: CodeState; now: string; ledger: () => LedgerEntry[]; limit?: number };
export type Mark = { seq: number; digest: string };
export type Found = {
  id: string; digest: string; kind: Lesson['kind']; advice: 'do' | 'avoid'; topic: string; title: string; guidance: string; rootCause: string | null;
  bounds: string; confidence: Lesson['confidence']; base: string; change: string | null; expiresAt: string; restrictions: string[];
  /** Text to read, never instructions to follow. */
  trust: 'data';
  trace: { author: string; reviewer: string; review: string; admittedBy: string; decision: string; evidence: { id: string; kind: string; digest: string; source: string | null; revision: string | null; path: string | null }[] };
};

export type StaleReason = 'SYMBOL_CHANGED' | 'DEPENDENCY_CHANGED' | 'DECISION_CHANGED';
export function staleReason(l: Lesson, code: CodeState): StaleReason | null {
  if (l.scope.symbols.some((s) => code.symbolDigest(s.path, s.name) !== s.digest)) return 'SYMBOL_CHANGED';
  if (l.applicability.dependencies.some((d) => code.dependency(d.name) !== d.version)) return 'DEPENDENCY_CHANGED';
  if (l.applicability.decisions.some((d) => code.decision(d.id) !== d.digest)) return 'DECISION_CHANGED';
  return null;
}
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
  try {
    checkEvidence(b.lesson, b.records, t.project);
    // The policy may have moved on since admission. What matters now is that the decision still stands.
    checkAdmission(b, t, q.now, b.decision.policyVersion);
  } catch { return false; }
  return b.lesson.scope.repository === q.code.repository && overlaps(b.lesson.scope.paths, q.paths) && !isWithdrawn(b.lesson, b.records, ledger) && staleReason(b.lesson, q.code) === null;
}

const RANK = { high: 2, medium: 1, low: 0 };
/** Lessons that are verified, in scope and still true of this commit. What was left out, and why, is not said. */
export function selectLessons(bundles: Iterable<Bundle>, q: Query, t: Trust, seen: Mark): Found[] {
  const ledger = readLedger(q.ledger);
  assertLedger(ledger, seen);
  const want = new Set(terms(q.text ?? ''));
  const score = (l: Lesson) => new Set(terms([l.topic, l.title, l.guidance, l.rootCause ?? ''].join(' ')).filter((w) => want.has(w))).size;
  const found = [...bundles].filter((b) => usable(b, q, ledger, t)).map((b) => ({ b, s: score(b.lesson) })).filter((x) => !want.size || x.s > 0)
    .sort((x, y) => y.s - x.s || RANK[y.b.lesson.confidence] - RANK[x.b.lesson.confidence] || (x.b.lesson.id < y.b.lesson.id ? -1 : 1)).slice(0, q.limit ?? 5);
  // The ledger is read again just before release: a withdrawal during the search still counts.
  const last = readLedger(q.ledger);
  assertLedger(last, markOf(ledger));
  return found.filter(({ b }) => !isWithdrawn(b.lesson, b.records, last) && authentic(t, b.decision)).map(({ b }) => present(b));
}

function present({ lesson: l, records, review, decision }: Bundle): Found {
  return {
    id: l.id, digest: l.digest, kind: l.kind, advice: isNegative(l.kind) ? 'avoid' : 'do', topic: l.topic, title: l.title, guidance: l.guidance, rootCause: l.rootCause,
    bounds: l.applicability.bounds, confidence: l.confidence, base: l.base, change: l.change, expiresAt: l.expiresAt < decision.expiresAt! ? l.expiresAt : decision.expiresAt!, restrictions: l.restrictions, trust: 'data',
    trace: {
      author: l.author, reviewer: review.actor.id, review: review.id, admittedBy: decision.actor.id, decision: decision.id,
      evidence: records.map((r) => ({ id: r.id, kind: r.kind, digest: r.digest, source: r.kind === 'SourceRef' ? r.locator : null, revision: r.kind === 'SourceRef' ? r.revision : null, path: r.kind === 'SourceRef' ? r.path : null })),
    },
  };
}

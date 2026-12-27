import { digestOf, isUtc, type Clock, type ContractRecord, type Digest } from '#shared';
import type { Attestation, Directory } from '../../security/index.ts';
import { refuse } from './error.ts';
import { holdoutTexts } from './admission.ts';
import type { HoldoutGuard } from './holdout.ts';
import type { Lesson } from './lesson.ts';
import type { Authority } from './signed.ts';

/**
 * The check against the sealed evaluation set, asked over a border. The sealed cases, their hashes and their salt stay with
 * the session that owns the evaluation. Memory sends the text of a lesson and gets back one word, signed, together with
 * what it was checked against. No case, label or measure of closeness comes back, or a writer could feel their way to one.
 */
export type HoldoutScope = {
  /** Public commitment to the sealed pack, as its manifest states it. */
  pack: Digest | string; split: 'development' | 'qualification'; /** Of the manifest that publishes the pack. */ version: string;
  /** Digest of the evaluation policy, and the commit or model that is up for qualification. */
  policy: Digest | string; candidate: string;
};
export type HoldoutQuery = { scope: HoldoutScope; subject: Digest | string; texts: string[]; names: string[] };
type ReceiptBody = {
  format: 'holdout-check/1'; scope: HoldoutScope;
  /** Digest of exactly the texts and names that were asked about. */
  subject: Digest | string; guard: Digest | string; reviewer: string;
  /** How much of the pack the guard can recognise. `keysOnly` cases are known by name alone. */
  coverage: { cases: number; keysOnly: number };
  verdict: 'clear' | 'overlap'; checkedAt: string;
};
export type HoldoutReceipt = ReceiptBody & { digest: Digest | string };
export type HoldoutAnswer = { receipt: HoldoutReceipt; proof: Attestation };
/** What Session 06 provides. It may be a function, or a process on the other side of a socket that is read to its end. */
export interface HoldoutPort { check(q: HoldoutQuery): HoldoutAnswer }
/** What a memory store asks. `HoldoutGuard` itself also fits, for the side that holds the file. */
export type HoldoutCheck = Pick<HoldoutGuard, 'overlaps'>;

const FIELDS = 'candidate,pack,policy,split,version';
const subjectOf = (texts: readonly string[], names: readonly string[]) => digestOf({ texts: [...texts], names: [...names] });
const copy = (s: HoldoutScope): HoldoutScope => ({ pack: s.pack, split: s.split, version: s.version, policy: s.policy, candidate: s.candidate });

/**
 * The question that memory will ask about a lesson, before it is asked. The keeper of the sealed set answers only what
 * somebody permitted, so the host needs its digest first. Memory asks the same question when it stages and when it admits.
 */
export function holdoutQuestion(lesson: Lesson, records: readonly ContractRecord[], scope: HoldoutScope): HoldoutQuery & { lesson: string } {
  const { texts, names } = holdoutTexts(lesson, records);
  return { scope: copy(scope), subject: subjectOf(texts, names), texts, names, lesson: lesson.digest };
}

/** For the side that owns the sealed set: answers one scope only, and signs what it says. */
export function holdoutPort(o: { guard: HoldoutGuard; scope: HoldoutScope; reviewer: string; clock: Clock; sign: (digest: Digest | string) => Attestation }): HoldoutPort {
  const scope = copy(o.scope);
  return { check(q) {
    if (digestOf(q.scope) !== digestOf(scope) || q.subject !== subjectOf(q.texts, q.names)) refuse('HOLDOUT_GUARD_UNAVAILABLE', 'the question is about another set or does not match its digest');
    const body: ReceiptBody = { format: 'holdout-check/1', scope, subject: q.subject, guard: o.guard.digest, reviewer: o.reviewer, coverage: { cases: o.guard.cases, keysOnly: o.guard.keysOnly }, verdict: o.guard.overlaps(q.texts, q.names) ? 'overlap' : 'clear', checkedAt: new Date(o.clock.nowMs()).toISOString() }, digest = digestOf(body);
    return { receipt: { ...body, digest }, proof: o.sign(digest) };
  } };
}

export type BoundGuardOptions = {
  port: HoldoutPort; clock: Clock; authority: Authority; directory: Directory;
  /** What the check has to be about. The host takes it from the published manifest, not from the answer. */
  scope: HoldoutScope;
  /** Who answers for the sealed set, how many cases it has, and how many of them may be guarded by name alone. */
  reviewer: string; cases: number; maxKeysOnly: number;
  /** How old an answer may be. */
  maxAgeMs?: number;
  /** Gets every receipt that was accepted, to keep beside the admission. */
  record?: (r: HoldoutReceipt) => void;
};

/**
 * The guard that a memory store uses. Anything short of a fresh, signed answer about this very text and this very set
 * counts as no guard at all, and without a guard nothing is staged or admitted.
 */
export function boundGuard(o: BoundGuardOptions): HoldoutCheck {
  const none = (why: string): never => refuse('HOLDOUT_GUARD_UNAVAILABLE', why), scope = copy(o.scope);
  if (Object.values(scope).some((v) => typeof v !== 'string' || !v) || !(Number.isInteger(o.cases) && o.cases > 0) || !(o.maxKeysOnly >= 0 && o.maxKeysOnly < o.cases)) none('the sealed set is not described');
  return { overlaps(texts, names) {
    const subject = subjectOf(texts, names);
    let answer: HoldoutAnswer;
    try { answer = structuredClone(o.port.check({ scope, subject, texts: [...texts], names: [...names] })); } catch { return none('the sealed evaluation set could not be asked'); }
    const { receipt, proof } = answer ?? {};
    if (!receipt || typeof receipt !== 'object' || Object.keys(receipt.scope ?? {}).sort().join() !== FIELDS) return none('the answer has another shape');
    const { digest, ...body } = receipt;
    if (receipt.format !== 'holdout-check/1' || digestOf(body) !== digest || Object.keys(body).sort().join() !== 'checkedAt,coverage,format,guard,reviewer,scope,subject,verdict') return none('the answer was changed');
    if (digestOf(receipt.scope) !== digestOf(scope)) return none('the answer is about another set, version, policy or candidate');
    if (receipt.subject !== subject) return none('the answer is about another text');
    const who = o.directory.get(o.reviewer);
    let refused: string | null = 'no answer';
    try { refused = o.authority.signatureRefusal(proof, { purpose: 'review', digest, principalId: o.reviewer }); } catch { /* refused below */ }
    if (receipt.reviewer !== o.reviewer || !who?.active || !who.roles.includes('review') || refused !== null) return none('the answer is not signed by the one who answers for the sealed set');
    const age = isUtc(receipt.checkedAt) ? o.clock.nowMs() - Date.parse(receipt.checkedAt) : NaN;
    if (!(age >= -60_000 && age <= (o.maxAgeMs ?? 300_000))) return none('the answer is not fresh');
    if (receipt.coverage?.cases !== o.cases || !Number.isInteger(receipt.coverage.keysOnly) || receipt.coverage.keysOnly < 0 || receipt.coverage.keysOnly > o.maxKeysOnly) return none('the guard does not cover the whole set');
    if (receipt.verdict !== 'clear' && receipt.verdict !== 'overlap') return none('the answer has another shape');
    o.record?.(receipt);
    return receipt.verdict === 'overlap';
  } };
}

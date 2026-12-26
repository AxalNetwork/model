import { readFileSync } from 'node:fs';
import { AxalError, compileSchema, type OperationReceipt, type Review } from '#shared';
import type { Attested, Denial } from '../../../security/index.ts';

export const HANDOFF_REFUSALS = [
  // the packet and its evidence
  'PACKET_INVALID', 'PACKET_CHANGED', 'PACKET_EXPIRED', 'PACKET_UNSAFE', 'REPOSITORY_NOT_ALLOWED', 'BRANCH_NOT_ALLOWED', 'PATH_NOT_ALLOWED', 'POLICY_CHANGED', 'REQUEST_MISMATCH',
  'RECEIPT_MISSING', 'RECEIPT_FORGED', 'RECEIPT_STALE', 'RECEIPT_NOT_PASSED', 'RECEIPT_OTHER_CHANGE', 'REVIEW_FORGED', 'REVIEW_STALE', 'REVIEW_NOT_ACCEPTED', 'REVIEW_OTHER_CHANGE', 'REVIEW_OTHER_EVIDENCE', 'REVIEW_NOT_INDEPENDENT', 'AUTHOR_NOT_A_WRITER',
  // the product repository now
  'STATE_UNAVAILABLE', 'STATE_STALE', 'MAIN_MOVED', 'RULES_CHANGED', 'RULES_INCOMPLETE', 'CHECK_MISSING', 'CHECK_WRONG_APP', 'CHECK_PENDING', 'CHECK_FAILED', 'CHECK_SKIPPED',
  'ISSUE_NOT_OPEN', 'CLAIMED_ELSEWHERE', 'EXISTING_WORK', 'MAIN_RED', 'MAIN_NOT_RED', 'REPAIR_EXISTS',
  // publication
  'DUPLICATE_HANDOFF', 'HANDOFF_IN_FLIGHT', 'RECONCILIATION_REQUIRED', 'PUBLISHER_FAILED',
] as const;
export type HandoffRefusal = (typeof HANDOFF_REFUSALS)[number];
export const refuse = (code: HandoffRefusal, message: string): never => { throw new AxalError(code, message); };

export type HandoffPacket = {
  schemaVersion: '1.0.0'; kind: 'HandoffPacket'; id: string; project: string; repository: string; taskId: string; sourceSha: string; policyVersion: string; createdAt: string; expiresAt: string;
  /** `main_repair` is the one repair that product rules allow while main is red. */
  purpose: 'change' | 'main_repair';
  authorId: string; issue: number; base: { branch: string; sha: string }; branch: string;
  /** The `PatchManifest` of #16. `digest` covers it together with `sourceSha`, so the listed files are the ones that were tested. */
  patch: { digest: string; baseTreeDigest: string; files: { path: string; before: string | null; after: string | null; executable: boolean }[] };
  receipts: { type: 'test' | 'security'; name: string; id: string; digest: string }[];
  review: { id: string; digest: string; reviewerId: string };
  /** Digest of the live branch rules that the packet was made under. */
  rulesDigest: string;
  title: string; summary: string; limitations: string[]; securityNotes: string[]; rollback: string; digest: string;
};
export const packetIssues = compileSchema(JSON.parse(readFileSync(new URL('./packet.schema.json', import.meta.url), 'utf8')) as object);

/**
 * A signed receipt and what it was about. `subject` is the object whose digest is the receipt's
 * `inputDigest`: `RunEvidence` of the sandbox (#16) or the digests of a trial (#17). It names the change
 * in `patchDigest` or `change`. What the receipt proves is read from there, never from a label of the caller.
 */
export type ReceiptEvidence = Attested<OperationReceipt> & { subject: Record<string, unknown> };
/** The packet and everything it refers to. It is checked in full at every use. */
export type HandoffBundle = { packet: HandoffPacket; receipts: ReceiptEvidence[]; review: Attested<Review> };

export type CheckStatus = 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending';
/** Subsets of the evidence records of #10, so its records can be passed as they are. */
export type LiveCheck = { name: string; appId: number | null; headSha: string; status: CheckStatus; conclusion: string | null; checkId?: number };
export type LiveRules = { branch: string; requiredChecks: { context: string; appId: number | null }[]; requiresPullRequest: boolean; requiredApprovals: number; requiresMergeQueue: boolean; strictUpToDate: boolean };
export type LivePull = { number: number; state: 'open' | 'closed'; draft: boolean; headSha: string; baseRef: string; headRef: string; closes: number[] };
export type ProductState = {
  repository: string; readAt: string;
  /** False when any page or permission was missing. Absence then proves nothing, and the handoff stops. */
  complete: boolean;
  main: { branch: string; sha: string }; rules: LiveRules; checks: LiveCheck[]; pulls: LivePull[];
  issue: { number: number; state: 'open' | 'closed' };
  /** Who holds the product's own claim on the issue. Null when it is free. */
  claim: { holder: string } | null;
  /** The open "main is red" alert, and the repair that it names. */
  redMain: { repairPull: number | null } | null;
};
/** Reads the product repository. It has no write method. The issue number says what to look up. */
export interface ProductReader { read(repository: string, issue: number): Promise<ProductState> }

/**
 * The only thing a publisher can do: create one draft pull request on a new branch, and find the one
 * it created. There is no method to merge, mark ready, queue, push to main, deploy, dispatch or comment.
 */
export interface DraftPort {
  createDraft(draft: { idempotencyKey: string; repository: string; branch: string; base: { branch: string; sha: string }; patchDigest: string; title: string; body: string }): Promise<{ draftId: string }>;
  find(idempotencyKey: string): Promise<{ draftId: string } | null>;
}
export type HandoffConfig = {
  repository: string;
  /** Prefix of every branch that this system may name. */
  branchPrefix: string;
  /** Our name in the product's claim system. */
  claimHolder: string;
  /** App that must report a check when the live rule names none. Null refuses such rules. */
  fallbackAppId: number | null;
  /** Exact paths of the security tests. A run counts as security evidence only if it ran nothing else and the change left them alone. */
  securityTests: readonly string[];
  /** Oldest product state that may be acted on. */
  maxStateAgeMs: number;
};
export type HandoffFailure = { ok: false; code: HandoffRefusal | Denial; message: string };

/**
 * The pack commits to its prompts, labels and sealed test files, and not to the text of a fix or to further names of a case.
 * Somebody of another controller than the one who wrote these compares them with the source and signs one commitment.
 */
import { compileSchema, digestOf, nowUtc, parseUtc, type Clock, type Sha256Digest } from '#shared';
import type { Attestation, Directory, PolicyEngine } from '../../security/index.ts';
import type { PrivatePack, SplitManifest } from '../spec/index.ts';

/** What the pack only commits to: the text of the sealed test files, the fix, and further names of the case. */
export interface PrivateEvidence { files: Record<string, string>; solution: string[]; identities: string[] }
export type EvidenceOf = Readonly<Record<string, PrivateEvidence>>;
/** Public. The salts of the cases are in `root`, so nobody can test a guess against it. */
export interface EvidenceStatement {
  format: 'axal.holdout-evidence/1'; project: string; manifest: Sha256Digest; packCommitment: Sha256Digest; studioosPin: string; cases: number; root: Sha256Digest;
  /** Who wrote the texts, and who compared each one with the source. */
  authorId: string; verifierId: string; verifiedAt: string;
}
export interface SignedEvidence { statement: EvidenceStatement; attestation: Attestation }

export function evidenceRoot(pack: PrivatePack, evidence: EvidenceOf): Sha256Digest {
  return digestOf([pack.packSalt, pack.cases.map((c) => [c.prompt.caseId, c.salt, Object.hasOwn(evidence, c.prompt.caseId) ? evidence[c.prompt.caseId]! : null]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))]);
}
/** What the verifier signs, with the purpose `review`, after the comparison. */
export const evidenceStatement = (o: { project: string; pack: PrivatePack; manifest: SplitManifest; evidence: EvidenceOf; authorId: string; verifierId: string; clock: Clock }): EvidenceStatement => ({
  format: 'axal.holdout-evidence/1', project: o.project, manifest: o.manifest.digest, packCommitment: o.manifest.packCommitment, studioosPin: o.manifest.studioosPin, cases: o.pack.cases.length, root: evidenceRoot(o.pack, o.evidence), authorId: o.authorId, verifierId: o.verifierId, verifiedAt: nowUtc(o.clock),
});

const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, text = { type: 'string', minLength: 1, maxLength: 200 };
const shape = { format: { const: 'axal.holdout-evidence/1' }, project: text, manifest: digest, packCommitment: digest, studioosPin: { type: 'string', pattern: '^[0-9a-f]{40}$' }, cases: { type: 'integer', minimum: 1 }, root: digest, authorId: text, verifierId: text, verifiedAt: text };
const issues = compileSchema({ type: 'object', properties: shape, required: Object.keys(shape), additionalProperties: false });

export type EvidenceRefusal = 'EVIDENCE_NOT_SIGNED' | 'EVIDENCE_CHANGED' | 'EVIDENCE_NOT_INDEPENDENT' | 'EVIDENCE_STALE';
/** Null when an independent principal signed exactly these texts for exactly this pack, after its freeze. */
export function evidenceRefusal(signed: SignedEvidence, want: { pack: PrivatePack; manifest: SplitManifest; evidence: EvidenceOf; maxAgeMs: number }, c: { engine: Pick<PolicyEngine, 'project' | 'signatureRefusal'> & { directory: Directory }; clock: Clock }): EvidenceRefusal | null {
  const s = signed?.statement;
  if (!s || issues(s).length || s.project !== c.engine.project) return 'EVIDENCE_NOT_SIGNED';
  const [author, verifier] = [c.engine.directory.get(s.authorId), c.engine.directory.get(s.verifierId)];
  if (c.engine.signatureRefusal(signed.attestation, { purpose: 'review', digest: digestOf(s), principalId: s.verifierId })) return 'EVIDENCE_NOT_SIGNED';
  if (!author || !verifier?.active || !verifier.roles.includes('review') || author.controller === verifier.controller) return 'EVIDENCE_NOT_INDEPENDENT';
  const m = want.manifest;
  if (s.manifest !== m.digest || s.packCommitment !== m.packCommitment || s.studioosPin !== m.studioosPin || s.cases !== want.pack.cases.length || s.root !== evidenceRoot(want.pack, want.evidence)) return 'EVIDENCE_CHANGED';
  let age = NaN;
  try { age = c.clock.nowMs() - parseUtc(s.verifiedAt); } catch { /* refused below */ }
  return age >= -5000 && age <= want.maxAgeMs && s.verifiedAt >= m.frozenAt ? null : 'EVIDENCE_STALE';
}

import { digestOf, parseUtc, type Sha256Digest } from '#shared';
import type { Attestation, Directory, PolicyEngine, Role } from '../../security/index.ts';
import type { QualificationDecision, ReadinessInput, ReadinessOptions, ResultReview } from './readiness.ts';

/** How far the stated time may be from the time of the signature. More would let somebody date a late review back. */
export const MAX_DATE_GAP_MS = 5 * 60_000;
export type AuthorityRefusal = 'RESULT_UNKNOWN' | 'PRODUCER_UNKNOWN' | 'NOT_SIGNED' | 'NOT_AUTHORIZED' | 'CONTROLLER_MISMATCH' | 'NOT_INDEPENDENT' | 'DATED_WRONG' | 'REVOKED';
export type SignedStatements = ReadonlyMap<string, Attestation>;

type Engine = Pick<PolicyEngine, 'project' | 'signatureRefusal' | 'isRevoked'> & { directory: Directory };
/**
 * Null when the named principal signed exactly this statement, may do so, and has another controller than the producer of the
 * result. Controllers come from the directory of the operator. What the file says about them has to agree, and proves nothing.
 */
export function authorityRefusal(kind: 'review' | 'decision', x: ResultReview | QualificationDecision, input: ReadinessInput, signatures: SignedStatements, engine: Engine): AuthorityRefusal | null {
  const result = input.results.find((r) => digestOf(r) === x.subject);
  if (!result) return 'RESULT_UNKNOWN';
  const producer = engine.directory.get(result.producedBy), by = engine.directory.get(x.by);
  if (!producer || `org:${producer.controller}` !== result.controller) return 'PRODUCER_UNKNOWN';
  const digest = digestOf(x), signature = signatures.get(digest);
  if (!signature || engine.signatureRefusal(signature, { purpose: kind, digest, principalId: x.by })) return 'NOT_SIGNED';
  // The signature shows that `by` is active and known, and the directory gives `approve` to people only.
  const role: Role = kind === 'review' ? 'review' : 'approve';
  if (!by?.roles.includes(role)) return 'NOT_AUTHORIZED';
  if (`org:${by.controller}` !== x.controller) return 'CONTROLLER_MISMATCH';
  if (by.controller === producer.controller) return 'NOT_INDEPENDENT';
  if (Math.abs(parseUtc(signature.signedAt) - parseUtc(x.at)) > MAX_DATE_GAP_MS) return 'DATED_WRONG';
  if (kind === 'decision' && engine.isRevoked('decision', (x as QualificationDecision).decisionId)) return 'REVOKED';
  return null;
}
/** What a statement is signed over, with the purpose `review` or `decision`. */
export const statementDigest = (x: ResultReview | QualificationDecision): Sha256Digest => digestOf(x);
/** The check of signatures for `readiness`. Only a host that holds the directory can make one; the command line cannot. */
export const signedAuthority = (input: ReadinessInput, signatures: SignedStatements, engine: Engine): NonNullable<ReadinessOptions['isAuthentic']> => (kind, x) => authorityRefusal(kind, x, input, signatures, engine) === null;

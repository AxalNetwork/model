import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { AxalError, canonicalize, digestOf, nowUtc, parseUtc, SCHEMA_VERSION, sha256, toUtc, type Clock, type Database } from '#shared';
import { assertMessage, type SignedIntake } from './contracts.ts';

const MAX_SKEW_MS = 5 * 60_000;
export type IntakeKey = { project: string; publicKey: KeyObject; revokedAt: string | null };
type Unsigned = Omit<SignedIntake, 'signature' | 'digest'>;
const signed = (header: Unsigned): Buffer => Buffer.from(canonicalize(header));

function isSignedBy(intake: SignedIntake, publicKey: KeyObject): boolean {
  const { signature, digest: _digest, ...rest } = intake;
  const bytes = Buffer.from(signature, 'base64url');
  // The same 64 bytes have several spellings. Only the usual one counts, so the text holds nothing but the signature.
  return bytes.toString('base64url') === signature && verify(null, signed(rest), publicKey, bytes);
}

/** Used by a sender, which holds its own private key. This repository stores no keys. */
export function signIntake(header: Unsigned, privateKey: KeyObject): string {
  return sign(null, signed(header), privateKey).toString('base64url');
}

/** Signs and seals a header. A sender uses this, because `sealMessage` cannot know that a signature is real. */
export function sealIntake(header: Omit<Unsigned, 'schemaVersion' | 'kind'>, privateKey: KeyObject): SignedIntake {
  const body: Unsigned = { schemaVersion: SCHEMA_VERSION, kind: 'SignedIntake', ...header };
  const draft = { ...body, signature: signIntake(body, privateKey) };
  const publicKey = createPublicKey(privateKey);
  return assertMessage('SignedIntake', { ...draft, digest: digestOf(draft) }, header.project, (intake) => isSignedBy(intake, publicKey));
}

/**
 * Checks who sent a body before anything reads it: known key, own project, valid signature over the
 * exact bytes, recent, and not seen before. It proves the sender, and grants nothing.
 */
export function verifyIntake(header: unknown, body: string, on: { db: Database; clock: Clock; project: string; key: (keyId: string) => IntakeKey | undefined }): SignedIntake {
  const intake = assertMessage('SignedIntake', header, on.project, (message) => {
    const key = on.key(message.keyId);
    return key !== undefined && isSignedBy(message, key.publicKey);
  });
  const key = on.key(intake.keyId);
  if (!key || key.revokedAt !== null) throw new AxalError('KEY_UNKNOWN', 'the key is unknown or revoked');
  if (key.project !== on.project) throw new AxalError('NAMESPACE_DENIED', 'the key belongs to another project');
  if (!isSignedBy(intake, key.publicKey)) throw new AxalError('SIGNATURE_INVALID', 'the signature does not match');
  if (sha256(body) !== intake.bodyDigest) throw new AxalError('DIGEST_MISMATCH', 'the body is not the one that was signed');
  if (Math.abs(on.clock.nowMs() - parseUtc(intake.issuedAt)) > MAX_SKEW_MS) throw new AxalError('EXPIRED', 'the request is too old or from the future');
  on.db.migrate('coordination_intake', [{ id: 1, name: 'nonces', sql: 'CREATE TABLE coordination_nonces (key_id TEXT NOT NULL, nonce TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (key_id, nonce)) STRICT' }]);
  // A nonce is only needed while its request could still pass the time check.
  on.db.run('DELETE FROM coordination_nonces WHERE at < ?', [toUtc(on.clock.nowMs() - 2 * MAX_SKEW_MS)]);
  if (on.db.run('INSERT OR IGNORE INTO coordination_nonces VALUES (?, ?, ?)', [intake.keyId, intake.nonce, nowUtc(on.clock)]).changes === 0) throw new AxalError('NONCE_REUSED', 'this request was already used');
  return intake;
}

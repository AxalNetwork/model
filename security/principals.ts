import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { AxalError, canonicalize, isUtc, nowUtc, parseUtc, type Clock } from '#shared';
import { attestationIssues, directoryIssues } from './schemas.ts';
import { deepFreeze } from './support.ts';
import type { Attestation, Principal, PrincipalType, Purpose, Role } from './types.ts';

export type DirectoryDocument = { schemaVersion: '1.0.0'; kind: 'PrincipalDirectory'; project: string; principals: Principal[] };
export type Directory = { project: string; get(id: string): Principal | undefined };

export const typeOf = (principalId: string): PrincipalType => principalId.slice(0, principalId.indexOf(':')) as PrincipalType;

/** Roles that would let one identity check or approve its own work. */
const INCOMPATIBLE: readonly (readonly [Role, Role])[] = [['write', 'review'], ['write', 'test'], ['write', 'approve'], ['write', 'publish'], ['review', 'approve'], ['publish', 'approve'], ['coordinate', 'approve']];

/** Validates the operator's list of principals. It holds public keys only. */
export function parseDirectory(value: unknown): Directory {
  const bad = (why: string): never => { throw new AxalError('DIRECTORY_INVALID', why); };
  const issues = directoryIssues(value);
  if (issues.length) bad(issues.map((i) => `${i.path} ${i.message}`).join('; '));
  const doc = deepFreeze(structuredClone(value)) as DirectoryDocument;
  const byId = new Map<string, Principal>();
  const keyOwners = new Map<string, string>();
  for (const p of doc.principals) {
    if (byId.has(p.id)) bad(`${p.id}: listed twice`);
    for (const [a, b] of INCOMPATIBLE) if (p.roles.includes(a) && p.roles.includes(b)) bad(`${p.id}: roles ${a} and ${b} cannot be combined`);
    if (p.roles.includes('approve') && typeOf(p.id) !== 'human') bad(`${p.id}: only a person can approve`);
    if (p.roles.includes('publish') && typeOf(p.id) !== 'system') bad(`${p.id}: only a system principal can publish`);
    for (const k of p.keys) {
      if (!isUtc(k.notBefore) || !isUtc(k.notAfter) || k.notAfter <= k.notBefore) bad(`${p.id}: ${k.id} has no valid period`);
      // One key or key id under two names would let one signature speak for both.
      for (const handle of [k.id, k.publicKey]) { if (keyOwners.has(handle)) bad(`${p.id}: a key is listed twice`); keyOwners.set(handle, p.id); }
    }
    byId.set(p.id, p);
  }
  return { project: doc.project, get: (id) => byId.get(id) };
}

/** Holds a private key outside this module. Agents and models must never receive one. */
export type Signer = { principalId: string; keyId: string; sign(bytes: Buffer): Buffer };
export const keySigner = (principalId: string, keyId: string, key: KeyObject): Signer => ({ principalId, keyId, sign: (bytes) => sign(null, bytes, key) });

/** The purpose and project are part of the signed bytes, so a signature cannot be reused elsewhere. */
const signedBytes = (a: Omit<Attestation, 'signature'>): Buffer => Buffer.from(`axal-attestation-v1\n${canonicalize(a)}`);

export function attest(signer: Signer, input: { purpose: Purpose; project: string; digest: string }, clock: Clock): Attestation {
  const body: Omit<Attestation, 'signature'> = { schemaVersion: '1.0.0', kind: 'Attestation', ...input, principalId: signer.principalId, keyId: signer.keyId, signedAt: nowUtc(clock) };
  return { ...body, signature: signer.sign(signedBytes(body)).toString('base64url') };
}

export type AttestationRefusal = 'PRINCIPAL_UNKNOWN' | 'PRINCIPAL_INACTIVE' | 'PROOF_INVALID' | 'KEY_REVOKED' | 'PRINCIPAL_REVOKED';
export type AttestationCheck = {
  directory: Directory; purpose: Purpose; digest: string; principalId: string; nowMs: number; skewMs: number;
  isRevoked(type: 'key' | 'principal', id: string): boolean;
};

/**
 * Null when `principalId` signed exactly this digest for exactly this purpose with a key that is valid
 * and not revoked. A revoked key invalidates everything it ever signed, because its thief can backdate.
 */
export function attestationRefusal(value: unknown, check: AttestationCheck): AttestationRefusal | null {
  if (attestationIssues(value).length) return 'PROOF_INVALID';
  const a = value as Attestation;
  if (a.purpose !== check.purpose || a.digest !== check.digest || a.principalId !== check.principalId || a.project !== check.directory.project || !isUtc(a.signedAt)) return 'PROOF_INVALID';
  const principal = check.directory.get(a.principalId);
  if (!principal) return 'PRINCIPAL_UNKNOWN';
  if (!principal.active) return 'PRINCIPAL_INACTIVE';
  if (check.isRevoked('principal', principal.id)) return 'PRINCIPAL_REVOKED';
  const key = principal.keys.find((k) => k.id === a.keyId);
  if (!key) return 'PROOF_INVALID';
  if (check.isRevoked('key', key.id)) return 'KEY_REVOKED';
  if (a.signedAt < key.notBefore || a.signedAt >= key.notAfter || parseUtc(a.signedAt) > check.nowMs + check.skewMs) return 'PROOF_INVALID';
  const { signature, ...body } = a;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' });
    return verify(null, signedBytes(body), publicKey, Buffer.from(signature, 'base64url')) ? null : 'PROOF_INVALID';
  } catch { return 'PROOF_INVALID'; }
}

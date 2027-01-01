import { compileSchema, digestOf, parseUtc } from '#shared';
import { attestationRefusal, type Directory, type RevocationTarget } from '../../security/index.ts';
import type { PreflightInput } from './preflight.ts';

const SCHEMA = 'axal.venture-workflow-mapping/1';
const PROFILE = 'venture-workflow-analyst';

export type VentureMappingDecision = {
  schemaVersion: typeof SCHEMA;
  id: string;
  project: string;
  policyRevision: string;
  profileId: typeof PROFILE;
  taskType: 'research';
  taskClass: 'planning';
  issuedAt: number;
  expiresAt: number;
};

/** Supplied by the trusted engineering caller. Nothing in PreflightInput configures the verifier. */
export type VentureMappingAuthority = {
  owner: string;
  directory: Directory;
  decision: unknown;
  attestation: unknown;
  isRevoked(type: RevocationTarget['type'], id: string): boolean;
};

const id = { type: 'string', minLength: 1, maxLength: 120 };
const time = { type: 'integer', minimum: 0, maximum: 8_640_000_000_000_000 };
const properties = {
  schemaVersion: { const: SCHEMA }, id: { type: 'string', maxLength: 120, pattern: '^dec_[A-Za-z0-9_-]+$(?![\\s\\S])' },
  project: id, policyRevision: id, profileId: { const: PROFILE }, taskType: { const: 'research' }, taskClass: { const: 'planning' },
  issuedAt: time, expiresAt: time,
};
const issues = compileSchema({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

/** Checks a diagnostic only. The gateway still refuses this specialty. */
export function verifiedVentureMapping(input: PreflightInput, now: number, authority?: VentureMappingAuthority): boolean {
  if (!authority || input.profile?.id !== PROFILE || input.taskType !== 'research') return false;
  try {
    const raw = structuredClone(authority.decision);
    if (issues(raw).length) return false;
    const decision = raw as VentureMappingDecision;
    const owner = authority.directory.get(authority.owner);
    if (!owner?.id.startsWith('human:') || !owner.roles.includes('approve') || owner.id !== authority.owner ||
        decision.project !== input.project || decision.project !== authority.directory.project ||
        decision.policyRevision !== input.policyRevision || decision.issuedAt > now || now >= decision.expiresAt ||
        authority.isRevoked('decision', decision.id) || authority.isRevoked('project', input.project)) return false;
    const attestation = structuredClone(authority.attestation);
    if (attestationRefusal(attestation, {
      directory: authority.directory, purpose: 'decision', digest: digestOf(decision), principalId: authority.owner,
      nowMs: now, skewMs: 0, isRevoked: (type, key) => authority.isRevoked(type, key),
    }) !== null) return false;
    return parseUtc((attestation as { signedAt: string }).signedAt) >= decision.issuedAt;
  } catch { return false; }
}

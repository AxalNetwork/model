import { isReadGroup } from '../architecture/define.ts';
import type { CredentialClaims, ErrorCode, Operation, ResourceKind, Target } from '../architecture/types.ts';
import { jurisdictionsOf, scopeOf } from './profile.ts';

/** Lets a token look at other tokens. It belongs on a management credential and never on one that clients use. */
const manages = (group: string): boolean => /\bAPI Tokens\b/i.test(group);

/** `missing` is for an operator. A caller gets only the code. */
export type Gap = { code: ErrorCode; missing: string };

/**
 * Why a credential does not fit a read, or null: right project, environment and account, a permission
 * that covers it, still valid, and unable to write. What a read may touch is what the profile, the grant
 * and the credential all allow.
 */
export function credentialGap(op: Operation, target: Target, project: string, claims: CredentialClaims | null, nowMs: number, params: Record<string, string | number> = {}): Gap | null {
  const scope = (missing: string): Gap => ({ code: 'CREDENTIAL_SCOPE', missing });
  if (!claims || !claims.active || (claims.expiresAt !== null && !(Date.parse(claims.expiresAt) > nowMs))) return { code: 'CREDENTIAL_UNAVAILABLE', missing: 'a credential with a current lease' };
  if ((claims.project ?? project) !== project) return scope('a credential of this project');
  if ((claims.environment ?? target.environment) !== target.environment) return scope(`a credential for ${target.environment}`);
  if (claims.accountId !== target.accountId) return scope('a credential of this account');
  if (!claims.permissionGroups.every(isReadGroup)) return scope('a credential that can only read');
  if (!op.permission.anyOf.some((g) => claims.permissionGroups.includes(g))) return scope(`the permission ${op.permission.anyOf.map((g) => `"${g}"`).join(' or ')}`);
  if (op.exposure !== 'host' && claims.permissionGroups.some(manages)) return scope('a credential that cannot manage tokens');
  if (params['zone_id'] !== undefined && claims.zones && !claims.zones.includes(String(params['zone_id']))) return scope('a credential for this zone');
  if (params['jurisdiction'] !== undefined && claims.jurisdictions && !claims.jurisdictions.includes(String(params['jurisdiction']))) return scope('a credential for this jurisdiction');
  return null;
}

/** The kinds of resource that a read needs in the profile. */
export const kindsOf = (op: Operation): ResourceKind[] => [...new Set([...Object.values(op.input).flatMap((p) => (p.type === 'resource' ? [p.kind] : [])), ...(op.scope === 'zone' ? ['zone' as const] : []), ...(op.result.key ? [op.result.key.kind] : [])])];
/** What the profile of a target lacks for a read. */
export function profileGaps(op: Operation, target: Target): string[] {
  const empty = (kind: ResourceKind): boolean => (kind === 'r2' ? jurisdictionsOf(target).every((j) => scopeOf(target, kind, j).length === 0) : scopeOf(target, kind).length === 0);
  return [...(op.accountWide && target.accountWide !== true ? ['the word of the owner that this project owns the whole account (`accountWide`)'] : []), ...kindsOf(op).filter(empty).map((kind) => `a ${kind} resource in the profile`)];
}

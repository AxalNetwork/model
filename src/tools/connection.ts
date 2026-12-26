import { isUtc } from '#shared';
import type { Connection, ToolRefusal, ToolRegistration } from './contract.ts';

/**
 * Whether the sponsor's connection may be used for this tool now. The token must be meant for this
 * server alone: a second audience would let the server replay it somewhere else (RFC 8707).
 */
export function connectionRefusal(connection: Connection | null, r: ToolRegistration, now: string, isRevoked: (connectionId: string) => boolean): ToolRefusal | null {
  if (!connection || connection.id !== r.connectionId || connection.state !== 'connected') return 'CONNECTION_MISSING';
  if (isRevoked(connection.id)) return 'CONNECTION_REVOKED';
  if (connection.sponsorId !== r.sponsorId || connection.serverId !== r.server.id) return 'SPONSOR_MISMATCH';
  if (connection.origin !== r.server.origin) return 'ORIGIN_CHANGED';
  const c = connection.claims;
  if (c.issuer !== r.server.issuer) return 'TOKEN_ISSUER';
  if (c.subject !== r.sponsorId) return 'TOKEN_SUBJECT';
  if (c.clientId !== r.server.clientId) return 'TOKEN_CLIENT';
  if ((Array.isArray(c.audience) ? c.audience.length !== 1 || c.audience[0] !== r.server.audience : c.audience !== r.server.audience)) return 'TOKEN_AUDIENCE';
  // More scope than the tool needs is refused too: a stolen token would then be worth more than the tool.
  if (c.scopes.length !== r.server.scopes.length || !r.server.scopes.every((s) => c.scopes.includes(s))) return 'TOKEN_SCOPE';
  if (![c.issuedAt, c.expiresAt, c.consentExpiresAt].every(isUtc) || now >= c.expiresAt) return 'TOKEN_EXPIRED';
  if (now < c.issuedAt) return 'TOKEN_NOT_YET_VALID';
  return now >= c.consentExpiresAt ? 'CONSENT_EXPIRED' : null;
}

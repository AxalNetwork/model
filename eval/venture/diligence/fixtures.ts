import { fields, version } from './contract.ts';
import type { Claim, DiligencePort, Field, Request, Room, Value } from './contract.ts';

export const query = (entityId = 'synthetic-venture'): Request => ({ tenantId: 'synthetic-tenant', caseId: `case-${entityId}`, entityId,
  roomRevision: 'room-r1', role: 'investor-reviewer', purpose: 'ic-draft', period: '2026-03', asOf: '2026-04-15' });

export const money = (minorUnits: number, currency = 'USD'): Value => ({ kind: 'money', minorUnits, currency });
export const count = (n: number): Value => ({ kind: 'count', count: n });
export const token = (code: string): Value => ({ kind: 'token', code });
export const terms = (minorUnits: number): Value => ({ kind: 'terms', instrument: 'equity', minorUnits, currency: 'USD' });

export function claim(q: Request, field: Field, value: Value, overrides: Partial<Claim> = {}): Claim {
  const { tenantId, caseId, entityId, period } = q;
  return { tenantId, caseId, entityId, period, field, id: `${field}-record`, replaces: null, channel: 'verified',
    signature: 'signature' in fields[field] ? 'signed' : 'not-applicable', observedOn: '2026-03-31', knownOn: '2026-04-02',
    source: { id: `${field}-source`, revision: 'r1', locator: 'row-1' }, value, support: { entityId, period, field, value }, untrustedText: null, ...overrides };
}

export function served(q: Request, claims: Claim[], options: { selected?: Field[]; read?: 'complete' | 'partial' } = {}): Extract<Room, { status: 'served' }> {
  const sharedFields = options.selected ?? (Object.keys(fields) as Field[]);
  return { status: 'served', consent: 'granted', contract: version, request: q, epoch: 'synthetic-epoch', read: options.read ?? 'complete',
    sharedFields, grants: claims.map(c => ({ sourceId: c.source.id, revision: c.source.revision, field: c.field, expiresOn: null })), claims };
}

export const fixturePort = (room: Room): DiligencePort => ({
  async read() { return structuredClone(room); },
  async confirm(_q, epoch) { return epoch === 'synthetic-epoch'; },
});

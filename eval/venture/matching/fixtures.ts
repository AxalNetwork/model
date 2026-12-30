import { adapterVersion, purpose } from './contract.ts';
import type { Candidate, MatchingPort, Observation, Request, Snapshot, Terms } from './contract.ts';

export const allow = (term: string): Terms => ({ allow: [term], exclude: [], exhaustive: true });

export function observed<T>(value: T, overrides: Partial<Observation<T>> = {}): Observation<T> {
  return { source: { id: 'synthetic-mandates', revision: 'r1' }, kind: 'mandate', status: 'actual', purpose, rights: 'allowed',
    observedAt: '2026-03-01T00:00:00.000Z', effectiveFrom: '2026-03-01T00:00:00.000Z', effectiveTo: null, value, ...overrides };
}

export function request(overrides: Partial<Request> = {}): Request {
  return { tenantId: 'tenant-demo', ventureId: 'venture-demo', scope: { kind: 'page', id: 'served-demo', revision: 'rev-1' },
    asOf: '2026-04-01T00:00:00.000Z', stage: 'seed', industry: 'climate', geography: 'country:CA',
    cheque: { amount: 500_000, currency: 'CAD' }, sourceIds: ['synthetic-mandates'], requiredConditions: ['lead'],
    preferences: ['battery', 'solar'], k: 2, ...overrides };
}

export function candidate(routeId: string, query: Request = request(), focus: string[] = []): Candidate {
  return { tenantId: query.tenantId, routeId, managerId: `manager-${routeId}`, vehicleId: `vehicle-${routeId}`,
    access: 'allowed', consent: 'granted', facts: { mandate: [observed('in-scope')], stage: [observed(allow(query.stage))],
      industry: [observed(allow(query.industry))], geography: [observed(allow(query.geography))],
      cheque: [observed({ basis: 'initial', min: query.cheque.amount, max: query.cheque.amount * 2, currency: query.cheque.currency })],
      conditions: query.requiredConditions.length ? [observed(allow(query.requiredConditions[0]!))] : [], focus: [observed(focus)] } };
}

export function served(query: Request, rows: Candidate[]): Extract<Snapshot, { status: 'served' }> {
  return { status: 'served', contract: adapterVersion,
    binding: { tenantId: query.tenantId, ventureId: query.ventureId, scope: structuredClone(query.scope) },
    epoch: 'synthetic-epoch', servedIds: [...new Set(rows.map(r => r.routeId))], rows };
}

export const mockedPort = (snapshot: Snapshot): MatchingPort => ({
  async read() { return structuredClone(snapshot); },
  async confirm(_request, epoch) { return epoch === 'synthetic-epoch'; },
});

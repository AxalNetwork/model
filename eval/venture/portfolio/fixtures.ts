import { shiftMonth, version } from './contract.ts';
import type { Holding, Observation, PortfolioPort, Reading, Request, Snapshot } from './contract.ts';

export const query = (period = '2026-06', asOf = '2026-07-10', portfolioId = 'synthetic-portfolio'): Request =>
  ({ tenantId: 'synthetic-tenant', portfolioId, period, asOf });

export const holding = (q: Request, id = 'synthetic-holding'): Holding => ({ tenantId: q.tenantId, portfolioId: q.portfolioId,
  id, access: 'allowed', startsOn: '2023-01-01', endsOn: null, currency: 'USD', metrics: ['revenue', 'retention'], sourceIds: ['monthly', 'secondary'] });

export function observation(h: Holding, period: string, value: Reading, overrides: Partial<Observation> = {}): Observation {
  const metric = value.kind === 'ratio' ? 'retention' : 'revenue';
  return { tenantId: h.tenantId, portfolioId: h.portfolioId, holdingId: h.id, period, metric, id: `${period}-${metric}`,
    replaces: null, knownOn: `${shiftMonth(period, 1)}-02`, source: { id: 'monthly', revision: 'r1' }, reading: value, ...overrides };
}

export const amount = (minorUnits: number, currency = 'USD'): Reading => ({ kind: 'amount', minorUnits, currency });
export const ratio = (numerator: number, denominator = 100): Reading => ({ kind: 'ratio', numerator, denominator });

export const served = (q: Request, holdings: Holding[], readings: Observation[]): Extract<Snapshot, { status: 'served' }> =>
  ({ status: 'served', contract: version, request: q, epoch: 'synthetic-epoch', holdings, readings, resolutions: [] });

export const syntheticPort = (snapshot: Snapshot): PortfolioPort => ({
  async read() { return structuredClone(snapshot); },
  async confirm(_request, epoch) { return epoch === 'synthetic-epoch'; },
});

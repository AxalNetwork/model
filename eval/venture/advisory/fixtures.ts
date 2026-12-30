import { topicPolicy, version } from './contract.ts';
import type { AdvisoryPort, Assignment, Datum, Evidence, Goal, Request, Snapshot, Topic } from './contract.ts';

export const query = (topic: Topic = 'discovery', id = 'synthetic'): Request => ({ tenantId: 'synthetic-tenant', ventureId: `venture-${id}`,
  engagementId: `engagement-${id}`, advisorId: 'synthetic-advisor', revision: 'scope-r1', topic, period: '2026-03', asOf: '2026-04-15',
  role: 'advisor', action: 'prepare-draft' });

export const assignment = (q: Request, changes: Partial<Assignment> = {}): Assignment => ({ founderId: 'synthetic-founder', assigneeId: q.advisorId,
  licence: 'active', licenceFrom: '2026-01-01', licenceUntil: '2026-05-01', state: 'active', booking: 'confirmed', consent: 'granted', topics: [q.topic],
  expertise: [q.topic], stage: 'validate', period: q.period, availableFrom: '2026-04-10', availableUntil: '2026-04-30', reviewBy: '2026-04-20',
  agendaMinutes: 25, workMinutes: 30, source: { id: 'assignment', revision: 'r1', locator: 'scope' }, ...changes });

export const goal = (q: Request, changes: Partial<Goal> = {}): Goal => ({ tenantId: q.tenantId, ventureId: q.ventureId, engagementId: q.engagementId,
  topic: q.topic, id: 'approved-goal', intent: topicPolicy[q.topic].intents[0], state: 'approved', approvedBy: 'synthetic-founder', approvedOn: '2026-03-20',
  source: { id: 'founder-goal', revision: 'r1', locator: 'intent' }, ...changes });

export const metric = (q: Request, value: number): Datum => ({ kind: 'metric', name: topicPolicy[q.topic].metric, value });

export function evidence(q: Request, datum: Datum, changes: Partial<Evidence> = {}): Evidence {
  const key = datum.kind === 'decision' ? 'decision' : 'metric';
  return { tenantId: q.tenantId, ventureId: q.ventureId, engagementId: q.engagementId, topic: q.topic, period: q.period, key,
    id: `${key}-record`, replaces: null, observedOn: '2026-03-31', knownOn: '2026-04-03', source: { id: `current-${key}`, revision: 'r1', locator: 'item-1' },
    datum, untrustedText: null, ...changes };
}

export const served = (q: Request, a: Assignment, goals: Goal[], readings: Evidence[]): Extract<Snapshot, { status: 'served' }> =>
  ({ status: 'served', contract: version, request: q, epoch: 'synthetic-epoch', assignment: a, goals, evidence: readings,
    grants: [...goals.map(g => ({ source: g.source, kind: 'goal' as const, topic: g.topic, expiresOn: null })),
      ...readings.map(e => ({ source: e.source, kind: 'evidence' as const, topic: e.topic, expiresOn: null }))] });

export const fixturePort = (snapshot: Snapshot): AdvisoryPort => ({
  async read() { return structuredClone(snapshot); },
  async confirm(_q, epoch) { return epoch === 'synthetic-epoch'; },
});

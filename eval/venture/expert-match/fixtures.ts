import type { Candidate, Goal, Port, Request, Role, Scope, Skill, Snapshot, Source } from './contract.ts';

export const on = (day: number) => `2026-03-${String(day).padStart(2, '0')}`;
export const source = (id: string): Source => ({ id, revision: 'r1', locator: 'record' });
export const usd = (minorUnits: number) => ({ currency: 'USD', minorUnits });

export function option(id: string, role: Role, skill: Skill, extra?: Skill): Candidate {
  const proofs: Candidate['proofs'] = [{ skill, level: 2, review: 'verified', observedOn: on(1), source: source(`${id}-core`) }];
  if (extra) proofs.push({ skill: extra, level: 3, review: 'verified', observedOn: on(1), source: source(`${id}-extra`) });
  return { id, role, tags: [skill], proofs,
    service: { modes: ['remote'], languages: ['en', 'fr', 'es'], rate: usd(2000), observedOn: on(1), source: source(`${id}-terms`) },
    availability: [
      { state: 'confirmed', from: on(4), through: on(11), hours: 10, observedOn: on(1), source: source(`${id}-capacity`) },
    ] };
}

export function fixture() {
  const scope: Scope = { tenant: 'tenant-demo', company: 'company-demo', engagement: 'project-demo' };
  const request: Request = { ...scope, actor: 'actor-demo', revision: 'goal-r1', asOf: on(3), action: 'discover', limit: 3 };
  const goal: Goal = {
    roles: ['advisor', 'operating-partner', 'technical-specialist', 'cofounder'],
    required: [{ skill: 'delivery', minLevel: 2 }], desired: ['reliability'], objective: 'Ship the pilot with a recovery plan.',
    mode: 'remote', languages: ['en'], from: on(5), through: on(10), hours: 4, budget: usd(12_000),
  };
  const snapshot: Extract<Snapshot, { status: 'served' }> = {
    status: 'served', version: 'expert-discovery-dev-v1', request: { ...request }, epoch: 'fixture-epoch',
    access: { actor: request.actor, goalRead: true, discover: true }, goal,
    consents: [], candidates: [], grants: [],
  };
  const port: Port = {
    async read() { return snapshot; },
    async confirm(incoming, epoch) { return incoming.actor === request.actor && epoch === snapshot.epoch; },
  };
  function add(candidate: Candidate, scopeOverride: Partial<Scope> = {}) {
    const rowScope = { ...scope, ...scopeOverride };
    snapshot.candidates.push({ ...rowScope, candidate });
    snapshot.consents.push({ ...rowScope, candidateId: candidate.id, role: candidate.role, purpose: 'discover',
      state: 'granted', from: on(1), until: on(11) });
    snapshot.grants.push({ ...rowScope, candidateId: candidate.id, role: candidate.role, kind: 'service', source: candidate.service.source },
      ...candidate.proofs.map(row => ({ ...rowScope, candidateId: candidate.id, role: candidate.role, kind: 'proof' as const, source: row.source })),
      ...candidate.availability.map(row => ({ ...rowScope, candidateId: candidate.id, role: candidate.role, kind: 'availability' as const, source: row.source })));
    return candidate;
  }
  return { request, snapshot, port, add };
}

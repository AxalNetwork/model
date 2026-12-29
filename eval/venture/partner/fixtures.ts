import { version } from './contract.ts';
import type { PartnerPort, Request, Resource, ScopedEvidence, Snapshot, Source } from './contract.ts';

export type Served = Extract<Snapshot, { status: 'served' }>;
export const source = (id: string): Source => ({ id, revision: 'r1', locator: 'record' });
export const day = (number: number) => `2026-03-${String(number).padStart(2, '0')}`;
export const usd = (minorUnits: number) => ({ minorUnits, currency: 'USD' });

export function fixture(type: 'product' | 'service' = 'product', role: 'founder' | 'partner' = 'founder') {
  const request: Request = {
    tenantId: 'mock-tenant', companyId: 'mock-company', projectId: `${type}-pilot`,
    actorId: `${role}-fixture`, role, revision: 'r1', asOf: day(1), action: 'prepare-draft',
  };
  const makeEvidence = (id: string): ScopedEvidence => ({
    tenantId: request.tenantId, companyId: request.companyId, projectId: request.projectId,
    audience: role, knownOn: day(1), source: source(id),
  });
  const primary: Resource = {
    ...makeEvidence('capacity-a'), id: 'pool-a', skills: ['engineering', 'operations'], rate: usd(1000),
    calendar: [2, 3, 4].map(number => ({ day: day(number), capacityHours: 4, committedHours: 0 })),
  };
  const snapshot: Served = {
    status: 'served', contract: version, request: { ...request }, epoch: 'fixture-epoch',
    access: { actorId: request.actorId, role, projectRead: 'granted', consent: 'granted', eligible: true },
    project: {
      type, objective: type === 'product' ? 'ship-pilot-feature' : 'verify-service-pilot',
      startOn: day(2), dueOn: day(4), budget: usd(12_000), offer: 'active', quote: { state: 'none', amount: null },
      requirements: [
        { id: 'a-build', workKey: 'build', skill: 'engineering', hours: 4,
          earliestOn: day(2), dueOn: day(4), dependencies: ['approval'], checks: ['artifact-present'] },
        { id: 'b-pilot', workKey: 'pilot', skill: 'operations', hours: 4,
          earliestOn: day(2), dueOn: day(4), dependencies: ['a-build'], checks: ['handoff-verified'] },
      ],
      source: source('project-brief'),
    },
    grants: [], resources: [primary], work: [],
    prerequisites: [{ ...makeEvidence('approval-evidence'), id: 'approval', state: 'verified' }],
    playbooks: [{ ...makeEvidence('planning-playbook'), projectType: type, observedOn: day(1),
      strategy: 'deadline-first', untrustedText: null }],
  };
  const port: PartnerPort = {
    async read() { return snapshot; },
    async confirm(incoming, epoch) {
      return incoming.actorId === request.actorId && incoming.revision === request.revision && epoch === snapshot.epoch;
    },
  };
  const refreshGrants = () => {
    snapshot.grants = [snapshot.project, ...snapshot.resources, ...snapshot.work, ...snapshot.prerequisites, ...snapshot.playbooks]
      .map(row => row.source);
  };
  refreshGrants();
  return { request, snapshot, primary, makeEvidence, port, refreshGrants };
}

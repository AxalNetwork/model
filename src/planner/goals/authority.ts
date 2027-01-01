import { digestOf } from '#shared';
import { POLICY_VERSION, SCHEMA_VERSION, type Entitlement, type Scope } from '../../../security/venture/index.ts';
import { tracks, type Persona } from './catalog.ts';
import { isGoal, isQuery, type GoalHost, type GoalRecord, type Owner, type Runtime, type Source } from './contracts.ts';

export const DENIED = Object.freeze({ ok: false, code: 'DENIED' } as const);

export const ownerOf = ({ actor, tenant, project, role, grantId, grantRevision }: Owner): Owner =>
  ({ actor, tenant, project, role, grantId, grantRevision });

export const scopeOf = ({ tenant, project }: Scope): Scope => ({ tenant, project });

export function matchesOwner(a: Owner, b: Owner): boolean {
  return a.actor === b.actor && a.tenant === b.tenant && a.project === b.project && a.role === b.role &&
    a.grantId === b.grantId && a.grantRevision === b.grantRevision;
}

export function asOwner(grant: Entitlement, scope: Scope, now: number): Owner | null {
  if (grant.role === 'administrator' || !Object.hasOwn(tracks, grant.role) || grant.active !== true ||
      grant.audience !== 'venture' || grant.mode !== 'synthetic' ||
      grant.schemaVersion !== SCHEMA_VERSION || grant.policyVersion !== POLICY_VERSION ||
      grant.tenant !== scope.tenant || grant.project !== scope.project ||
      ![grant.notBefore, grant.observedAt, grant.expiresAt, now].every(Number.isSafeInteger) ||
      grant.notBefore > grant.observedAt || grant.observedAt > now ||
      new Set(grant.evidence.map(row => row.id)).size !== grant.evidence.length ||
      now >= grant.expiresAt || now - grant.observedAt > 30_000 ||
      grant.purpose !== tracks[grant.role].purpose || (grant.role === 'operating-partner' &&
        (!grant.actorCompany || grant.actorCompany !== grant.assignedCompany))) return null;
  const basis: Readonly<Record<Persona, Entitlement['basis']>> = {
    founder: 'project-membership', investor: 'explicit-share', advisor: 'active-engagement', 'operating-partner': 'company-assignment',
  };
  if (grant.basis !== basis[grant.role]) return null;
  return { ...scope, actor: grant.actor, role: grant.role, grantId: grant.id, grantRevision: grant.revision };
}

export function hasSource(grant: Entitlement, source: Source, role: Persona): boolean {
  return source.grantRevision === grant.revision &&
    grant.evidence.some(row => row.id === source.id && row.revision === source.revision && row.kind === tracks[role].artifact);
}

export function current(runtime: Runtime<GoalHost>, scope: Scope, owner: Owner, expected?: Entitlement): Entitlement | null {
  const grant = runtime.host.entitlement(Object.freeze(scopeOf(scope)));
  if (!grant) return null;
  const actual = asOwner(grant, scope, runtime.clock.nowMs());
  if (!actual || !matchesOwner(actual, owner)) return null;
  return !expected || grantDigest(grant) === grantDigest(expected) ? structuredClone(grant) : null;
}

export function grantDigest({ observedAt: _observedAt, ...rest }: Entitlement): string { return digestOf(rest); }

export function readGoal(runtime: Runtime<GoalHost>, input: unknown): { record: GoalRecord; grant: Entitlement } | null {
  if (!isQuery(input)) return null;
  const query = structuredClone(input), scope = scopeOf(query);
  const grant = current(runtime, scope, query);
  if (!grant) return null;
  const raw = runtime.host.goal(Object.freeze(scope), query.goalId);
  if (!isGoal(raw) || !matchesOwner(raw, query) || raw.goalId !== query.goalId) return null;
  const record = structuredClone(raw);
  if (!tracks[record.role].stages.includes(record.stage) || !hasSource(grant, record.declaration, record.role) ||
      (record.stop && !hasSource(grant, record.stop, record.role)) ||
      (record.transition && !hasSource(grant, record.transition.source, record.role))) return null;
  const seen = new Set<string>();
  const now = runtime.clock.nowMs();
  for (const fact of record.facts) {
    const key = `${fact.milestone}:${fact.source.id}`;
    if (fact.tenant !== record.tenant || fact.project !== record.project || fact.observedAt > now ||
        (fact.validUntil !== undefined && fact.validUntil <= fact.observedAt) || seen.has(key) || !hasSource(grant, fact.source, record.role)) return null;
    seen.add(key);
  }
  record.facts.sort((a, b) => a.source.id < b.source.id ? -1 : a.source.id > b.source.id ? 1 : a.milestone < b.milestone ? -1 : 1);
  return { record, grant };
}

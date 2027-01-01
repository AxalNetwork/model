import { digestOf, type Clock } from '#shared';
import {
  isAdapterDraft, isArtifact, isEntitlement, isRequest, POLICY_VERSION, SCHEMA_VERSION,
  type Artifact, type ArtifactKind, type Basis, type Budget, type Entitlement, type Purpose,
  type Request, type Result, type Role, type Scope,
} from './contract.ts';

export { isRequest, isResult, POLICY_VERSION, SCHEMA_VERSION } from './contract.ts';
export type { Artifact, ArtifactKind, Entitlement, Identity, Request, Result, Role, Purpose, Scope } from './contract.ts';

/** Bound to the host's authenticated synthetic caller. Never resolve a role from request content. */
export interface VentureHost {
  entitlement(scope: Readonly<Scope>): Promise<unknown>;
  readEvidence(scope: Readonly<Scope>, id: string): Promise<unknown>;
}

/** Scripted adapter only. The input carries no tool callback, credentials or application handles. */
export interface DraftAdapter {
  draft(input: Readonly<{
    purpose: Purpose; asOf: number; prompt: string; evidence: readonly Readonly<Artifact>[];
    budget: Readonly<Budget>; signal: AbortSignal | undefined;
  }>): Promise<unknown>;
}

const matrix: Readonly<Record<Role, { purpose: Purpose; basis: Basis; kind: ArtifactKind }>> = {
  founder: { purpose: 'founder-draft', basis: 'project-membership', kind: 'project-brief' },
  investor: { purpose: 'investment-draft', basis: 'explicit-share', kind: 'shared-brief' },
  advisor: { purpose: 'advisory-draft', basis: 'active-engagement', kind: 'engagement-note' },
  'operating-partner': { purpose: 'operations-draft', basis: 'company-assignment', kind: 'delivery-brief' },
  administrator: { purpose: 'sensitive-review-draft', basis: 'review-assignment', kind: 'review-excerpt' },
};

const DENIED = Object.freeze({ schemaVersion: SCHEMA_VERSION, policyVersion: POLICY_VERSION, outcome: 'denied', code: 'DENIED' } as const);
const OBSERVATION_MAX_AGE_MS = 30_000;
const REQUEST_LIMIT = 2048;
type PrepareDraft = (stillPermitted: () => Promise<boolean>) => Promise<boolean>;

function matches(grant: Entitlement, request: Request, now: number): boolean {
  if (!grant.active || grant.actor !== request.actor || grant.role !== request.role ||
      grant.tenant !== request.tenant || grant.project !== request.project ||
      grant.id !== request.entitlementId || grant.revision !== request.entitlementRevision ||
      grant.purpose !== request.purpose || !Number.isSafeInteger(now) || request.asOf < grant.notBefore || request.asOf > now ||
      grant.notBefore > grant.observedAt || grant.observedAt > now || now >= grant.expiresAt ||
      now - grant.observedAt > OBSERVATION_MAX_AGE_MS ||
      request.budget.maxTokens > grant.maxTokens || request.budget.maxDurationMs > grant.maxDurationMs) return false;

  const rule = matrix[grant.role];
  return grant.purpose === rule.purpose && grant.basis === rule.basis &&
    (grant.role !== 'operating-partner' || (grant.actorCompany !== undefined && grant.actorCompany === grant.assignedCompany)) &&
    new Set(grant.evidence.map(row => row.id)).size === grant.evidence.length &&
    request.evidenceIds.every(id => grant.evidence.some(row => row.id === id && row.kind === rule.kind));
}

/** The trusted grant can be observed again without changing the authority it represents. */
function stableGrant(grant: Entitlement): Omit<Entitlement, 'observedAt'> {
  const { observedAt: _observedAt, ...stable } = grant;
  return stable;
}

/** An in-memory rehearsal boundary. It has no production gateway or engineer-authority dependency. */
export class VentureShadow {
  readonly #deps: { clock: Clock; host: VentureHost; adapter: DraftAdapter; prepareDraft?: PrepareDraft };
  readonly #seen = new Set<string>();

  constructor(deps: { clock: Clock; host: VentureHost; adapter: DraftAdapter; prepareDraft?: PrepareDraft }) {
    this.#deps = deps;
  }

  async admit(input: unknown, signal?: AbortSignal): Promise<Result> {
    const { clock, host, adapter, prepareDraft } = this.#deps;
    try {
      const request = structuredClone(input);
      if (!isRequest(request) || signal?.aborted) return DENIED;
      const scope = Object.freeze({ tenant: request.tenant, project: request.project });
      const deadline = clock.nowMs() + request.budget.maxDurationMs;
      const timely = () => !signal?.aborted && clock.nowMs() < deadline;
      const current = async (): Promise<Entitlement | null> => {
        if (!timely()) return null;
        const value = structuredClone(await host.entitlement(scope));
        if (!timely() || !isEntitlement(value) || !matches(value, request, clock.nowMs())) return null;
        return value;
      };

      const initial = await current();
      if (!initial) return DENIED;
      const key = digestOf({ ...scope, actor: initial.actor, requestId: request.requestId });
      if (this.#seen.has(key) || this.#seen.size >= REQUEST_LIMIT) return DENIED;
      this.#seen.add(key);

      const grantDigest = digestOf(stableGrant(initial));
      const stillGranted = async (): Promise<boolean> => {
        const grant = await current();
        return grant !== null && digestOf(stableGrant(grant)) === grantDigest && timely();
      };
      const evidence: Readonly<Artifact>[] = [];
      for (const id of request.evidenceIds) {
        if (!await stillGranted()) return DENIED;
        const ref = initial.evidence.find(row => row.id === id);
        const artifact = structuredClone(await host.readEvidence(scope, id));
        if (!ref || !isArtifact(artifact) || artifact.id !== id || artifact.tenant !== scope.tenant ||
            artifact.project !== scope.project || artifact.revision !== ref.revision || artifact.kind !== ref.kind ||
            artifact.availableAt > request.asOf) return DENIED;
        evidence.push(Object.freeze(artifact));
      }
      if (!await stillGranted()) return DENIED;
      // The trusted host may reserve a mock Worker admission. Its callback can await, so check the grant again before invoking the script.
      if (prepareDraft && (await prepareDraft(stillGranted) !== true || !await stillGranted())) return DENIED;

      const rawDraft = structuredClone(await adapter.draft(Object.freeze({
        purpose: request.purpose, asOf: request.asOf, prompt: request.prompt,
        evidence: Object.freeze(evidence), budget: Object.freeze({ ...request.budget }), signal,
      })));
      if (!isAdapterDraft(rawDraft) || rawDraft.kind !== request.purpose || rawDraft.usedTokens > request.budget.maxTokens ||
          !rawDraft.evidenceIds.every(id => request.evidenceIds.includes(id))) return DENIED;
      const evidenceIds = [...rawDraft.evidenceIds];
      if (!await stillGranted()) return DENIED;
      return {
        schemaVersion: SCHEMA_VERSION, policyVersion: POLICY_VERSION, outcome: 'draft',
        kind: request.purpose, evidenceIds, asOf: request.asOf, scopeDigest: digestOf({
          grantDigest, asOf: request.asOf, evidenceIds: request.evidenceIds, budget: request.budget, tools: request.tools,
        }),
      };
    } catch {
      return DENIED;
    }
  }
}

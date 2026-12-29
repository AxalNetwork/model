import { readFileSync } from 'node:fs';
import { compileSchema } from '#shared';

export const SCHEMA_VERSION = '1.0.0' as const;
export const POLICY_VERSION = 'venture-shadow-1' as const;

export type Role = 'founder' | 'investor' | 'advisor' | 'operating-partner' | 'administrator';
export type Purpose = 'founder-draft' | 'investment-draft' | 'advisory-draft' | 'operations-draft' | 'sensitive-review-draft';
export type ArtifactKind = 'project-brief' | 'shared-brief' | 'engagement-note' | 'delivery-brief' | 'review-excerpt';
export type Basis = 'project-membership' | 'explicit-share' | 'active-engagement' | 'company-assignment' | 'review-assignment';
export type Scope = { tenant: string; project: string };
export type Budget = { maxTokens: number; maxDurationMs: number };
type Versioned = { schemaVersion: typeof SCHEMA_VERSION };
type Domain = Versioned & { policyVersion: typeof POLICY_VERSION; audience: 'venture'; mode: 'synthetic' };
export type Identity = Domain & Scope & { actor: string; role: Role };
type EvidenceRef = { id: string; revision: string; kind: ArtifactKind };

export type Request = Identity & {
  requestId: string; purpose: Purpose; entitlementId: string; entitlementRevision: string;
  asOf: number; evidenceIds: string[]; tools: ['evidence.read']; budget: Budget; prompt: string;
};

export type Entitlement = Identity & Budget & {
  id: string; revision: string; purpose: Purpose; basis: Basis; active: boolean;
  notBefore: number; observedAt: number; expiresAt: number; evidence: EvidenceRef[];
  actorCompany?: string; assignedCompany?: string;
};

export type Artifact = Versioned & Scope & EvidenceRef & {
  mode: 'synthetic'; availableAt: number; text: string;
};

export type AdapterDraft = Versioned & {
  kind: Purpose; evidenceIds: string[]; usedTokens: number;
};

export type Result =
  | (Versioned & { policyVersion: typeof POLICY_VERSION; outcome: 'denied'; code: 'DENIED' })
  | (Versioned & {
      policyVersion: typeof POLICY_VERSION; outcome: 'draft'; kind: Purpose; evidenceIds: string[];
      asOf: number; scopeDigest: string;
    });

const schema = JSON.parse(readFileSync(new URL('./v1.schema.json', import.meta.url), 'utf8')) as {
  $schema: string; $defs: Record<string, object>;
};
function validator<T>(name: string): (input: unknown) => input is T {
  const issues = compileSchema({ ...schema, $ref: '#/$defs/' + name });
  return (input): input is T => issues(input).length === 0;
}
export const isRequest = validator<Request>('request');
export const isEntitlement = validator<Entitlement>('entitlement');
export const isArtifact = validator<Artifact>('artifact');
export const isAdapterDraft = validator<AdapterDraft>('adapterDraft');
export const isResult = validator<Result>('result');

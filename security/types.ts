/** Types of the authorization contract. The JSON Schemas in contracts/ are the source of truth. */
import type { Decision } from '#shared';

export type PrincipalType = 'human' | 'agent' | 'tool' | 'policy' | 'system';
export type Role = 'coordinate' | 'read' | 'write' | 'test' | 'review' | 'approve' | 'publish' | 'audit';
export type DataClass = 'public_source' | 'internal_engineering' | 'ci_evidence' | 'research_restricted' | 'sealed_evaluation' | 'task_state' | 'credential' | 'customer_data';
export type ResourceType = 'path' | 'graph' | 'artifact' | 'tool' | 'research' | 'model' | 'snapshot' | 'command' | 'evaluation';
export type Resource = { type: ResourceType; id: string };
export type Money = { currency: string; micros: number };

export type Purpose = 'request' | 'decision' | 'review' | 'receipt' | 'revocation' | 'tool_registration' | 'audit';
export type Attestation = {
  schemaVersion: '1.0.0'; kind: 'Attestation'; purpose: Purpose; project: string; principalId: string; keyId: string; digest: string; signedAt: string; signature: string;
};
/** A record together with the proof of who signed it. */
export type Attested<T> = { record: T; attestation: Attestation };

export type PrincipalKey = { id: string; publicKey: string; notBefore: string; notAfter: string };
export type Principal = { id: string; active: boolean; roles: Role[]; controller: string; keys: PrincipalKey[] };

export type AuthorizationRequest = {
  schemaVersion: '1.0.0'; kind: 'AuthorizationRequest'; id: string; project: string; repository: string; sourceSha: string; taskId: string; policyVersion: string;
  principalId: string; capability: string; resource: Resource & { dataClass: DataClass }; grantId: string;
  approval: { decisionId: string; subjectId: string; subjectDigest: string } | null; fence: number | null; cost: Money | null; issuedAt: string;
};
export type SignedRequest = { request: AuthorizationRequest; proof: Attestation };

export type CapabilityGrant = {
  schemaVersion: '1.0.0'; kind: 'CapabilityGrant'; id: string; project: string; repository: string; sourceSha: string; taskId: string; policyVersion: string; granteeId: string;
  capabilities: string[]; resources: Resource[]; dataClasses: DataClass[]; maxUses: number; createdAt: string; notBefore: string; expiresAt: string; digest: string;
};
export type GrantBundle = { grant: CapabilityGrant; decision: Decision; attestation: Attestation };

export type RevocationTarget = { type: 'principal' | 'key' | 'grant' | 'decision' | 'tool' | 'connection' | 'task' | 'project'; id: string };
export type Revocation = { schemaVersion: '1.0.0'; kind: 'Revocation'; id: string; project: string; target: RevocationTarget; reason: string; actorId: string; createdAt: string; digest: string };

/** Every reason a request can be denied. Consumers may switch on these; new codes may be added. */
export const DENIALS = [
  'REQUEST_INVALID', 'REQUEST_EXPIRED', 'REQUEST_REPLAYED', 'POLICY_CHANGED', 'POLICY_ERROR', 'PROJECT_MISMATCH', 'PROJECT_HALTED', 'TASK_REVOKED',
  'PRINCIPAL_UNKNOWN', 'PRINCIPAL_INACTIVE', 'PRINCIPAL_REVOKED', 'PROOF_INVALID', 'KEY_REVOKED',
  'CAPABILITY_FORBIDDEN', 'CAPABILITY_UNKNOWN', 'ROLE_NOT_PERMITTED', 'RESOURCE_NOT_PERMITTED', 'DATA_CLASS_FORBIDDEN', 'DATA_CLASS_MISMATCH',
  'GRANT_UNKNOWN', 'GRANT_FORGED', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_NOT_YET_VALID', 'GRANT_EXHAUSTED', 'GRANT_NOT_YOURS', 'REPOSITORY_MISMATCH', 'TASK_MISMATCH', 'SOURCE_MISMATCH',
  'CAPABILITY_NOT_GRANTED', 'RESOURCE_NOT_GRANTED', 'DATA_CLASS_NOT_GRANTED',
  'APPROVAL_REQUIRED', 'APPROVAL_UNKNOWN', 'APPROVAL_FORGED', 'APPROVAL_REVOKED', 'APPROVAL_EXPIRED', 'APPROVAL_STALE', 'SEPARATION_OF_DUTIES',
  'FENCE_REQUIRED', 'FENCE_STALE', 'COST_REQUIRED', 'BUDGET_EXHAUSTED', 'BUDGET_UNAVAILABLE',
] as const;
export type Denial = (typeof DENIALS)[number];

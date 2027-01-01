import { compileSchema, digestOf } from '#shared';
import { isRequest, type Request, type Scope } from '../index.ts';

export const WORKER_VERSION = 'axal.studioos-shadow/1' as const;
export type ShadowModel = { id: string; version: string; artifactDigest: string; qualificationDigest: string };
export type WorkerRequest = {
  version: typeof WORKER_VERSION;
  goalId: string;
  consentRevision: string;
  snapshot: { revision: string; digest: string };
  termsVersion: string;
  gateVersion: string;
  model: ShadowModel;
  budget: { maxMicros: number; rateRevision: string };
  venture: Request;
};
export type EvidenceDigest = { id: string; digest: string };
export type WorkerAuthorization = {
  intentDigest: string;
  consent: 'current';
  qualification: 'current';
  shadow: 'enabled';
  killSwitch: 'clear';
  expiresAt: number;
  evidence: EvidenceDigest[];
};
export type AdmissionInput = Readonly<{
  operationId: string; digest: string; tenant: string; workload: 'venture-shadow'; units: number; rateRevision: string;
}>;
export type AdmissionStatus = 'held' | 'attempted' | 'settled' | 'released' | 'reconcile' | 'deferred' | 'refused';
export type AdmissionReceipt = { operationId: string; digest: string; status: AdmissionStatus; units: number; replayed: boolean };
export type MeteredDraft = { intentDigest: string; model: ShadowModel; usedMicros: number; draft: unknown };
export type WorkerResult =
  | { version: typeof WORKER_VERSION; state: 'refused' | 'unknown' }
  | { version: typeof WORKER_VERSION; state: 'proposed'; visibility: 'shadow-review'; requiresHumanReview: true;
      provenance: { intentDigest: string; evidenceIds: string[]; scopeDigest: string; settlementDigest: string }; digest: string };

const closed = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const id = { type: 'string', pattern: '^syn-[a-z0-9][a-z0-9-]{0,62}$(?![\\s\\S])' };
const digest = { type: 'string', pattern: '^sha256:[a-f0-9]{64}$(?![\\s\\S])' };
const time = { type: 'integer', minimum: 0, maximum: 8_640_000_000_000_000 };
const version = { const: WORKER_VERSION };
const amount = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const model = closed({ id, version: id, artifactDigest: digest, qualificationDigest: digest });
const requestIssues = compileSchema(closed({
  version, goalId: id, consentRevision: id, snapshot: closed({ revision: id, digest }), termsVersion: id, gateVersion: id, model,
  budget: closed({ maxMicros: { ...amount, minimum: 1 }, rateRevision: id }), venture: { type: 'object' },
}));
const authIssues = compileSchema(closed({
  intentDigest: digest, consent: { const: 'current' }, qualification: { const: 'current' },
  shadow: { const: 'enabled' }, killSwitch: { const: 'clear' }, expiresAt: time,
  evidence: { type: 'array', minItems: 1, maxItems: 16, items: closed({ id, digest }) },
}));
const receiptIssues = compileSchema(closed({
  operationId: digest, digest, status: { enum: ['held', 'attempted', 'settled', 'released', 'reconcile', 'deferred', 'refused'] },
  units: amount, replayed: { type: 'boolean' },
}));
const draftIssues = compileSchema(closed({ intentDigest: digest, model, usedMicros: amount, draft: { type: 'object' } }));
const resultIssues = compileSchema({ oneOf: [closed({ version, state: { enum: ['refused', 'unknown'] } }), closed({
  version, state: { const: 'proposed' }, visibility: { const: 'shadow-review' }, requiresHumanReview: { const: true }, digest,
  provenance: closed({ intentDigest: digest, evidenceIds: { type: 'array', minItems: 1, maxItems: 16, uniqueItems: true, items: id }, scopeDigest: digest, settlementDigest: digest }),
})] });

export function isWorkerRequest(value: unknown): value is WorkerRequest {
  return requestIssues(value).length === 0 && isRequest((value as WorkerRequest).venture);
}
export const isAuthorization = (value: unknown): value is WorkerAuthorization => authIssues(value).length === 0;
export const isReceipt = (value: unknown): value is AdmissionReceipt => receiptIssues(value).length === 0;
export const isMeteredDraft = (value: unknown): value is MeteredDraft => draftIssues(value).length === 0;
export const isWorkerResult = (value: unknown): value is WorkerResult => resultIssues(value).length === 0;

/** Hash the exact evidence the Worker elected to send, with an independent project binding. */
export function workerSnapshot(scope: Scope, revision: string, evidence: readonly EvidenceDigest[]): string {
  return digestOf({ tenant: scope.tenant, project: scope.project, revision,
    evidence: [...evidence].sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id)),
  });
}

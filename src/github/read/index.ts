/** Everything other modules may use from the GitHub reader. */
export * from './contract.ts';
export { checkPermissions, ENDPOINTS, ReadOnlyGitHub, ReadError, type Permission, type Send, type TransportOptions, type WireResponse } from './transport.ts';
export { EvidenceStore, type PutResult } from './store.ts';
export { ingestEvent, syncChecks, syncCommit, syncHistory, syncIssues, syncPull, syncPulls, syncRules, syncRuns, type SyncOptions, type SyncReport } from './sync.ts';
export { checkStatus, commitWindow, evaluationView, relatedWork, type CommitWindow, type EvaluationWindow, type Freshness, type RelatedWork } from './query.ts';
export { ARTIFACT_LIMITS, assertionId, importArtifact, listEvidenceArtifacts, type ArtifactDescriptor, type ImportReport } from './artifact.ts';
export { redact } from './redact.ts';

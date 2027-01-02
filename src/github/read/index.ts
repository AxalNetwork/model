/** Everything other modules may use from the GitHub reader. */
export * from './contract.ts';
export { checkPermissions, ENDPOINTS, ReadOnlyGitHub, ReadError, type Permission, type Send, type TransportOptions, type WireResponse } from './transport.ts';
export { EvidenceStore, type PutResult } from './store.ts';
export { ingestEvent, syncChecks, syncCommit, syncHistory, syncIssues, syncPull, syncPulls, syncRules, syncRuns, type SyncOptions, type SyncReport } from './sync.ts';
export { checkStatus, commitWindow, evaluationView, pullStatus, relatedWork, type CommitWindow, type EvaluationWindow, type Freshness, type PullStatus, type RelatedWork } from './query.ts';
export { contradictions, type Contradiction } from './agree.ts';
export { ARTIFACT_LIMITS, assertionId, importArtifact, listEvidenceArtifacts, validAssertionOutcome, type ArtifactDescriptor, type ImportReport } from './artifact.ts';
export { redact } from './redact.ts';

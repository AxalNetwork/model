/** Everything other modules may use from the mirror. */
export * from './contract.ts';
export { compare, gitBlobId, isFullSha } from './canonical.ts';
export { citation, type CitationContext } from './citation.ts';
export { classifier, type MirrorDataClass } from './classify.ts';
export { ReadOnlyGit, type GitOptions } from './git.ts';
export { componentOf, drift, LIFECYCLES, lifecycleOf, type Drift, type Lifecycle, type PathDrift } from './drift.ts';
export { GenerationStore, type Artifact, type Generation } from './generations.ts';
export { buildManifest, verifyManifest } from './manifest.ts';
export { deploymentVerdict, observation } from './observation.ts';
export { policyDigest, STUDIOOS_POLICY, type MirrorPolicy } from './policy.ts';
export { freshness, sync, type Freshness, type SyncResult } from './sync.ts';

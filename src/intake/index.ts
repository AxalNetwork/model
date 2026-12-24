/** Everything other modules may use from intake. */
export { byText, canonicalJson, deriveId, digestOf, IntakeError, sha256, utcMs } from './canonical.ts';
export { buildManifest, deletionManifest, sanitizedSummary, verifyManifest, type DeletionItem, type Manifest, type ManifestEntry, type QuarantineEntry } from './manifest.ts';
export { appendRevocation, ledgerHead, verifyLedger, type LedgerEntry } from './revocations.ts';
export { evaluateRights, isRevoked, validateDecision, type RightsQuery, type RightsVerdict } from './rights.ts';
export { rightsFromDecision, RIGHTS_ACTIONS } from './records.ts';
export { USES, type Observation, type Revocation, type RightsDecision, type Use } from './types.ts';

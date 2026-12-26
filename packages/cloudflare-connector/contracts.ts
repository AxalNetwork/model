/**
 * Everything that the connector takes from the shared contracts. In the package, the pack script replaces
 * this file with a list from `@axalnetwork/engineering-contracts`, so no other file may import `#shared`.
 */
export { AxalError, canonicalize, compileSchema, deriveId, digestOf, isUtc, ManualClock, nowUtc, parseUtc, scanValue, sha256, systemClock, toUtc, type Clock, type Issue, type Sha256Digest } from '#shared';

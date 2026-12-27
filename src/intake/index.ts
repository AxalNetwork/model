/** Everything other modules may use from intake. */
export { runExport, runIntake, type IntakeConfig } from './cli.ts';
export { GoogleContentReader, type Content, type ContentReader } from './content.ts';
export { DriveAccessError, GoogleReader, walkApproved, type FetchLike } from './drive.ts';
export { openExport, readInside, type Authority, type ExportIndex, type FileReader, type OpenedExport } from './export.ts';
export { outsideGit, privateDir, privateFile, readPrivate, writePrivate } from './private-output.ts';
export { readXlsx } from './xlsx.ts';
export { sourceKeyOf } from './locator.ts';
export { byText, canonicalJson, deriveId, digestOf, IntakeError, sha256, utcMs } from './canonical.ts';
export { buildManifest, deletionManifest, sanitizedSummary, verifyManifest, type DeletionItem, type Manifest, type ManifestEntry, type QuarantineEntry } from './manifest.ts';
export { changeSummary, compareManifests, type SourceChange } from './changes.ts';
export { appendRevocation, ledgerHead, verifyLedger, type LedgerEntry } from './revocations.ts';
export { evaluateRights, isRevoked, validateDecision, type RightsQuery, type RightsVerdict } from './rights.ts';
export { chunkBlocks, type Chunk } from './chunk.ts';
export { ingest, type IngestedSource, type IngestOutcome } from './ingest.ts';
export { parseMarkdown } from './parsers/markdown.ts';
export { describeLocator, type Block, type Locator } from './parsers/types.ts';
export { rightsFromDecision, RIGHTS_ACTIONS } from './records.ts';
export { USES, type Observation, type Revocation, type RightsDecision, type Use } from './types.ts';

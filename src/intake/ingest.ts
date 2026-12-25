import { IntakeError } from './canonical.ts';
import { chunkBlocks, type Chunk } from './chunk.ts';
import { contentDigest, parseContent, type ContentReader } from './content.ts';
import { DriveAccessError } from './drive.ts';
import { verifyManifest, type Manifest, type ManifestEntry } from './manifest.ts';
import type { LedgerEntry } from './revocations.ts';
import { verifyLedger } from './revocations.ts';
import { evaluateRights } from './rights.ts';
import type { RightsDecision } from './types.ts';

export type IngestedSource = { entry: ManifestEntry; contentDigest: string; chunks: Chunk[]; warnings: string[] };
export type IngestOutcome = { sourceKey: string; status: 'ingested' | 'refused' | 'quarantined'; reason: string };

/**
 * Rights are evaluated again here, at the time of use, before a byte is requested. The grants stored in the
 * manifest are a record of the past and are not trusted for this. Rights are checked once more after the read.
 */
export async function ingest(input: {
  manifest: Manifest; decisions: RightsDecision[]; revocations: () => LedgerEntry[]; reader: ContentReader; now: () => string;
}): Promise<{ sources: IngestedSource[]; outcomes: IngestOutcome[] }> {
  verifyManifest(input.manifest);
  const sources: IngestedSource[] = [], outcomes: IngestOutcome[] = [];
  const mayIndex = (e: ManifestEntry, digest: string | null) => {
    const ledger = input.revocations();
    verifyLedger(ledger);
    if (ledger.length < input.manifest.revocationHead.seq) throw new IntakeError('revocation ledger is older than the manifest');
    return evaluateRights(input.decisions, ledger, { sourceKey: e.sourceKey, revision: e.revision, ...(digest ? { contentDigest: digest } : {}), use: 'indexing', purpose: input.manifest.purpose, now: input.now() });
  };
  for (const entry of input.manifest.entries) {
    const end = (status: IngestOutcome['status'], reason: string) => outcomes.push({ sourceKey: entry.sourceKey, status, reason });
    const before = mayIndex(entry, entry.contentDigest);
    if (!before.allowed) { end('refused', `rights_${before.reason}`); continue; }
    try {
      const c = await input.reader.read(entry);
      if (c.trashed) { end('quarantined', 'source_removed'); continue; }
      if (c.revision !== entry.revision) { end('quarantined', 'revision_changed'); continue; }
      if (c.mimeType !== entry.mimeType) { end('quarantined', 'type_changed'); continue; }
      const digest = contentDigest(c.body);
      if (entry.contentDigest !== null && digest !== entry.contentDigest) { end('quarantined', 'digest_mismatch'); continue; }
      const parsed = parseContent(c);
      if (!parsed.blocks.length) { end('quarantined', 'no_text'); continue; }
      const after = mayIndex(entry, digest);
      if (!after.allowed) { end('refused', `rights_${after.reason}`); continue; }
      sources.push({ entry, contentDigest: digest, chunks: chunkBlocks(parsed.blocks, { sourceKey: entry.sourceKey, revision: entry.revision }), warnings: parsed.warnings });
      end('ingested', parsed.warnings.length ? 'with_warnings' : 'clean');
    } catch (e) {
      // An IntakeError carries fixed text. Anything else might quote private content, so only its kind is kept.
      end('quarantined', e instanceof DriveAccessError ? `access_${e.status}` : e instanceof IntakeError ? e.message : 'unreadable');
    }
  }
  return { sources, outcomes };
}

import { IntakeError } from './canonical.ts';
import { chunkBlocks, type Chunk } from './chunk.ts';
import { contentDigest, parseContent, type ContentReader } from './content.ts';
import { DriveAccessError } from './drive.ts';
import { documentChunks, segmentDocument, type DocumentIdentity, type StructuredDocument } from './document.ts';
import { linksOf } from './links.ts';
import { linkRefusal, verifyManifest, type Manifest, type ManifestEntry } from './manifest.ts';
import type { LedgerEntry } from './revocations.ts';
import { ledgerHead, verifyLedger } from './revocations.ts';
import { evaluateRights } from './rights.ts';
import type { HeldPage } from './parsers/types.ts';
import type { RightsDecision } from './types.ts';

export type IngestedSource = { entry: ManifestEntry; contentDigest: string; chunks: Chunk[]; warnings: string[]; /** Other sources it points at. Private, like the entry. */ links: string[]; /** The reader that made the passages, where it matters, and the pages it held back. For reviewers, never for the index text. */ parser?: string; held?: HeldPage[]; /** Optional private replay artifact, carrying no additional rights. */ document?: StructuredDocument };
export type IngestOutcome = { sourceKey: string; status: 'ingested' | 'refused' | 'quarantined'; reason: string; /** Set if no page at all could be used. */ held?: { revision: string; contentDigest: string; parser: string; pages: HeldPage[] } };

class Barred extends Error {}

/**
 * Rights are evaluated again here, at the time of use, before a byte is requested. The grants stored in the
 * manifest are a record of the past and are not trusted for this. Rights are checked once more after the read,
 * and for everything together at the end.
 */
export async function ingest(input: {
  manifest: Manifest; decisions: RightsDecision[] | (() => RightsDecision[]); revocations: () => LedgerEntry[]; reader: ContentReader; now: () => string;
  /** Reviews that are out of force now. A source that one of them joined is refused, however new the manifest looks. */ withdrawnReviews?: () => ReadonlySet<string>;
  /** Reads these sources only. */ only?: ReadonlySet<string>;
  /** Opt-in structured segmentation for offline evaluation. Default parsing/chunking is unchanged. */
  experimentalDocument?: (entry: ManifestEntry) => Omit<DocumentIdentity, 'sourceKey' | 'revision'>;
}): Promise<{ sources: IngestedSource[]; outcomes: IngestOutcome[] }> {
  verifyManifest(input.manifest);
  const sources: IngestedSource[] = [], outcomes: IngestOutcome[] = [];
  let known = input.manifest.revocationHead;
  const mayIndex = (e: ManifestEntry, digest: string | null) => {
    const ledger = input.revocations();
    verifyLedger(ledger);
    // Length alone would let a ledger with another history pass. During the run it may only grow.
    if (ledger.length < known.seq || (known.seq > 0 && ledger[known.seq - 1]!.digest !== known.digest)) throw new IntakeError('revocation ledger is older than the manifest or belongs to another history');
    known = ledgerHead(ledger);
    const now = input.now(), link = linkRefusal(e, now, input.withdrawnReviews);
    if (link) return { allowed: false, reason: link, decisionIds: [] };
    const decisions = typeof input.decisions === 'function' ? input.decisions() : input.decisions;
    const subject = { sourceKey: e.sourceKey, revision: e.revision, ...(digest ? { contentDigest: digest } : {}), purpose: input.manifest.purpose, now };
    const index = evaluateRights(decisions, ledger, { ...subject, use: 'indexing' });
    return index.allowed ? evaluateRights(decisions, ledger, { ...subject, use: 'retrieval' }) : index;
  };
  for (const entry of input.manifest.entries) {
    if (input.only && !input.only.has(entry.sourceKey)) continue;
    const end = (status: IngestOutcome['status'], reason: string) => outcomes.push({ sourceKey: entry.sourceKey, status, reason });
    const before = mayIndex(entry, entry.contentDigest);
    if (!before.allowed) { end('refused', `rights_${before.reason}`); continue; }
    try {
      const c = await input.reader.read(entry, () => { const v = mayIndex(entry, entry.contentDigest); if (!v.allowed) throw new Barred(`rights_${v.reason}`); });
      if (c.trashed) { end('quarantined', 'source_removed'); continue; }
      if (c.revision !== entry.revision) { end('quarantined', 'revision_changed'); continue; }
      if (c.mimeType !== entry.mimeType) { end('quarantined', 'type_changed'); continue; }
      const digest = contentDigest(c.body);
      if (entry.contentDigest !== null && digest !== entry.contentDigest) { end('quarantined', 'digest_mismatch'); continue; }
      const readAuthority = mayIndex(entry, digest);
      if (!readAuthority.allowed) { end('refused', `rights_${readAuthority.reason}`); continue; }
      const document = input.experimentalDocument ? segmentDocument(c, { ...input.experimentalDocument(entry), sourceKey: entry.sourceKey, revision: entry.revision }) : undefined;
      const parsed = document ? { blocks: document.spans.map((s) => ({ text: s.text, heading: s.heading, locator: s.locator })), warnings: document.warnings, ...(document.parser ? { parser: document.parser, held: document.heldPages } : {}) } : parseContent(c);
      const after = mayIndex(entry, digest);
      if (!after.allowed) { end('refused', `rights_${after.reason}`); continue; }
      if (!parsed.blocks.length) {
        end('quarantined', parsed.held?.length ? 'no_verified_page' : document ? 'no_verified_span' : 'no_text');
        if (parsed.held?.length) outcomes.at(-1)!.held = { revision: entry.revision, contentDigest: digest, parser: parsed.parser!, pages: parsed.held };
        continue;
      }
      sources.push({ entry, contentDigest: digest, chunks: document ? documentChunks(document, 'rows') : chunkBlocks(parsed.blocks, { sourceKey: entry.sourceKey, revision: entry.revision }), warnings: parsed.warnings, links: linksOf(c, parsed), ...(parsed.parser ? { parser: parsed.parser, held: parsed.held ?? [] } : {}), ...(document ? { document } : {}) });
      end('ingested', parsed.warnings.length ? 'with_warnings' : 'clean');
    } catch (e) {
      if (e instanceof Barred) { end('refused', e.message); continue; }
      // An IntakeError carries fixed text. Anything else might quote private content, so only its kind is kept.
      end('quarantined', e instanceof DriveAccessError ? `access_${e.status}` : e instanceof IntakeError ? e.message : 'unreadable');
    }
  }
  // Reading takes time, so a source read early is checked again before anything is handed on.
  const kept = sources.filter((s) => {
    const v = mayIndex(s.entry, s.contentDigest);
    if (!v.allowed) Object.assign(outcomes.find((o) => o.sourceKey === s.entry.sourceKey)!, { status: 'refused', reason: `rights_${v.reason}` });
    return v.allowed;
  });
  return { sources: kept, outcomes };
}

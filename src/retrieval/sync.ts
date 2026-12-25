import { ingest, utcMs, verifyManifest, sourceKeyOf, type ContentReader, type LedgerEntry, type Manifest, type RightsDecision } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { sourceFromIngest } from './research-source.ts';
import type { EvidenceStore, PurgeReceipt } from './store.ts';

/** Counts and reasons. It names no source, so it can be shown outside the private folder. */
export type SyncReceipt = {
  status: 'complete' | 'interrupted'; stoppedBy: string | null; manifest: string; asOf: string;
  added: number; replaced: number; unchanged: number; removed: number; failed: Record<string, number>; notReached: number;
  withdrawn: PurgeReceipt; warnings: Record<string, number>;
  /** Where the read documents point: to approved sources, to ones held back, or to nothing in the register. */
  links: { approved: number; heldBack: number; unknown: number };
};
/** These say that the origin is not answering now, not that one file is bad. Going on would fail every other file as well. */
const STOPS = /^access_(?:401|429|5\d\d)$/;

/**
 * Brings the research index in line with one manifest. Withdrawals go first, then whatever is no longer approved or has
 * changed, and only then is anything read. Each source is stored in one step, so a run that breaks off leaves whole
 * sources behind, and the next run reads only what is missing.
 */
export async function syncResearch(o: {
  store: EvidenceStore; manifest: Manifest; decisions: RightsDecision[]; revocations: () => LedgerEntry[]; reader: ContentReader; now: () => string; scope: string;
  /** Largest part of the index that one run may remove because the manifest no longer lists it. An empty or half-read register looks just like that. */
  maxRemovedShare?: number;
}): Promise<SyncReceipt> {
  const { store, manifest: m } = o;
  verifyManifest(m);
  if (utcMs(m.asOf) > utcMs(o.now())) throw new RetrievalError('the manifest is from the future');
  const a = store.applied;
  if (a && (utcMs(m.asOf) < utcMs(a.asOf) || (m.asOf === a.asOf && m.digest !== a.digest))) throw new RetrievalError('a newer manifest was already applied');
  const first = store.purge(o.revocations(), o.now());

  const entries = new Map(m.entries.map((e) => [e.sourceKey, e])), held = store.holding('research');
  const gone = held.filter((h) => !entries.has(h.sourceId));
  if (gone.length > 1 && gone.length > held.length * (o.maxRemovedShare ?? 0.2)) throw new RetrievalError(`the manifest would remove ${gone.length} of ${held.length} sources; check the register, or allow it explicitly`);
  store.putDecisions(o.decisions);
  const same = held.filter((h) => { const e = entries.get(h.sourceId); return e && e.revision === h.revision && e.title === h.title && (e.contentDigest === null || e.contentDigest === h.digest); }), keep = new Set(same.map((h) => h.sourceId));
  const changed = new Set(held.filter((h) => entries.has(h.sourceId) && !keep.has(h.sourceId)).map((h) => h.sourceId));
  // An old revision goes before the new one is read. If the read fails, there is a gap, which is better than an outdated answer.
  store.remove('research', [...gone.map((h) => h.sourceId), ...changed]);
  store.setApplied({ asOf: m.asOf, digest: m.digest });

  const out: SyncReceipt = { status: 'complete', stoppedBy: null, manifest: m.digest, asOf: m.asOf, added: 0, replaced: 0, unchanged: keep.size, removed: gone.length, failed: {}, notReached: 0, withdrawn: first, warnings: {}, links: { approved: 0, heldBack: 0, unknown: 0 } };
  const count = (t: Record<string, number>, k: string) => { t[k] = (t[k] ?? 0) + 1; };
  const todo = m.entries.filter((e) => !keep.has(e.sourceKey)), heldBack = new Set(m.quarantine.map((q) => q.sourceKey));
  for (const [i, e] of todo.entries()) {
    const { sources: [s], outcomes: [r] } = await ingest({ manifest: m, decisions: o.decisions, revocations: o.revocations, reader: o.reader, now: o.now, only: new Set([e.sourceKey]) });
    if (!s) {
      count(out.failed, r?.reason ?? 'unreadable');
      if (r && STOPS.test(r.reason)) { Object.assign(out, { status: 'interrupted', stoppedBy: r.reason, notReached: todo.length - i - 1 }); break; }
      continue;
    }
    try { store.putSource(sourceFromIngest(s, o.scope, o.now()), { purpose: m.purpose, now: o.now(), ledger: o.revocations() }); } catch (x) {
      // The store asks for rights itself. If they ended in the last moment, this source is refused and the run goes on.
      if (!(x instanceof RetrievalError) || !x.message.startsWith('indexing refused')) throw x;
      count(out.failed, 'rights_ended_during_the_run'); continue;
    }
    if (changed.has(e.sourceKey)) out.replaced++; else out.added++;
    for (const w of s.warnings) count(out.warnings, w);
    for (const l of s.links) { const k = sourceKeyOf(l, { tab: '', entryId: '' }); out.links[entries.has(k) ? 'approved' : heldBack.has(k) ? 'heldBack' : 'unknown']++; }
  }
  // Reading takes time. Whatever was withdrawn meanwhile goes before the run is called done.
  const last = store.purge(o.revocations(), o.now());
  out.withdrawn = { ...last, sources: first.sources + last.sources, chunks: first.chunks + last.chunks, vectors: first.vectors + last.vectors, cachedAnswers: first.cachedAnswers + last.cachedAnswers };
  return out;
}

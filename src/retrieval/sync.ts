import { evaluateRights, ingest, linkRefusal, utcMs, verifyManifest, sourceKeyOf, type ContentReader, type HeldPage, type LedgerEntry, type Manifest, type RightsDecision } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { sourceFromIngest } from './research-source.ts';
import type { EvidenceStore, PurgeReceipt } from './store.ts';

/** Counts and reasons. It names no source, so it can be shown outside the private folder. */
export type SyncReceipt = {
  status: 'complete' | 'interrupted'; stoppedBy: string | null; manifest: string; asOf: string;
  added: number; replaced: number; unchanged: number; removed: number; failed: Record<string, number>; notReached: number;
  withdrawn: PurgeReceipt; warnings: Record<string, number>;
  /** Where the read documents point: to approved sources, to ones held back, or to nothing in the register. */
  /** Pages of PDFs that no answer may use, by reason. Counted for the files that this run read. */ heldPages: Record<string, number>;
  links: { approved: number; heldBack: number; unknown: number };
};
/** These say that the origin is not answering now, and not that one file is bad. Going on would fail every other file as well. */
const STOPS = /^access_(?:401|429|5\d\d)$/;
/** No answer at all. One file can be too large or moved, so only several in a row mean that the line is down. */
const SILENT = /^access_(?:0|408)$/, IN_A_ROW = 5;

type Rights = { decisions: RightsDecision[]; revocations: LedgerEntry[]; purpose: string; now: string };
const verdictOn = (h: { rightsKey: string; revision: string; digest?: string }, r: Rights) => (['storage', 'indexing', 'retrieval'] as const).map((use) => evaluateRights(r.decisions, r.revocations, { sourceKey: h.rightsKey, revision: h.revision, ...(h.digest ? { contentDigest: h.digest } : {}), use, purpose: r.purpose, now: r.now })).find((v) => !v.allowed)?.reason ?? null;
/** A denial is somebody's decision. It is obeyed at once, whatever else is wrong, and is no sign of a broken register. */
export function removeDenied(store: EvidenceStore, r: Rights): number {
  return store.remove('research', store.holding('research').filter((h) => /(?:^|_)(?:denied|revoked)$/.test(verdictOn(h, r) ?? '')).map((h) => h.sourceId));
}

/**
 * Brings the research index in line with one manifest. Withdrawals go first, then whatever is no longer approved or has
 * changed, and only then is anything read. Each source is stored in one step, so a run that breaks off leaves whole
 * sources behind, and the next run reads only what is missing.
 */
export async function syncResearch(o: {
  store: EvidenceStore; manifest: Manifest; /** A function is asked again for every file, so a denial made during the run counts. */ decisions: RightsDecision[] | (() => RightsDecision[]); revocations: () => LedgerEntry[]; reader: ContentReader; now: () => string; scope: string;
  /** Reviews of uncertain pairs that are out of force now, asked again for every file. A source that one of them joined counts as missing from the manifest. */ withdrawnReviews?: () => ReadonlySet<string>;
  /** Largest part of the index that one run may remove because the manifest no longer lists it. An empty or half-read register looks just like that. */
  maxRemovedShare?: number;
  /** Files without a single usable page. The index does not know them, so the reviewer hears of them here. Private. */ onHeld?: (x: { sourceId: string; revision: string; contentDigest: string; parser: string; pages: HeldPage[] }) => void;
}): Promise<SyncReceipt> {
  const { store, manifest: m } = o;
  // Withdrawals need nothing else to be in order, so they are carried out before anything can fail.
  let done = store.purge(o.revocations(), o.now());
  const purge = () => { const p = store.purge(o.revocations(), o.now()); done = { ...p, sources: done.sources + p.sources, chunks: done.chunks + p.chunks, vectors: done.vectors + p.vectors, cachedAnswers: done.cachedAnswers + p.cachedAnswers }; };
  // A source that a review joined is approved no longer than that review. Written into the approvals, the end counts for every read, also if no import runs any more.
  const ends = new Map(m.entries.flatMap((e) => (e.linkedUntil ? [[e.sourceKey, e.linkedUntil] as const] : [])));
  const decided = (): RightsDecision[] => (typeof o.decisions === 'function' ? o.decisions() : o.decisions).map((d) => { const end = ends.get(d.sourceKey); return end && d.verdict === 'allow' && utcMs(d.expiresAt) > utcMs(end) ? { ...d, id: `${d.id} until ${end}`, expiresAt: end } : d; });
  const rights = (): Rights => ({ decisions: decided(), revocations: o.revocations(), purpose: m.purpose, now: o.now() });
  verifyManifest(m);
  if (utcMs(m.asOf) > utcMs(o.now())) throw new RetrievalError('the manifest is from the future');
  const mark = { asOf: m.asOf, digest: m.digest, seq: m.revocationHead.seq };
  const all = store.holding('research'), unlinked = o.withdrawnReviews?.(), checkedAt = o.now();
  const listed = m.entries.filter((e) => !linkRefusal(e, checkedAt, unlinked ? () => unlinked : undefined)), entries = new Map(listed.map((e) => [e.sourceKey, e]));
  const verdict = (h: { rightsKey: string; revision: string; digest?: string }) => verdictOn(h, rights());
  // The text goes before anything about the decisions themselves can fail.
  const { decisions } = rights();
  removeDenied(store, rights());
  store.putDecisions(decisions.filter((d) => d.verdict !== 'allow'));
  // An older manifest says nothing about what is missing now.
  store.assertNewest(mark);
  // An entry or approval that is merely missing may as well come from an empty or half-read file, so many of them stop the run.
  const here = new Set(store.holding('research').map((h) => h.sourceId)), held = all.filter((h) => here.has(h.sourceId)), gone = held.filter((h) => { const e = entries.get(h.sourceId); return !e || verdict({ rightsKey: h.rightsKey, revision: e.revision }) !== null; });
  // What an earlier run shut away is not dropped bit by bit either. Its removal has to be allowed in so many words.
  const shut = new Set(store.suspended), still = o.maxRemovedShare === undefined && gone.some((h) => shut.has(h.sourceId));
  if (still || ((o.maxRemovedShare !== undefined || gone.length > 1 || !listed.length) && gone.length > held.length * (o.maxRemovedShare ?? 0.2))) {
    // Nothing is deleted and no old approval is trusted: what is missing is kept shut until a complete register confirms it.
    store.suspend(gone.map((h) => h.sourceId), m.asOf);
    throw new RetrievalError(`the manifest would remove ${gone.length} of ${held.length} sources; they are kept but not served until a complete register confirms them; check the register and the approvals, or allow the removal explicitly`);
  }
  store.setDecisions(decisions, all.map((h) => h.rightsKey), mark);
  const same = held.filter((h) => { const e = entries.get(h.sourceId); return e && !gone.includes(h) && !h.outdated && e.revision === h.revision && e.title === h.title && h.scope === o.scope && (e.contentDigest === null || e.contentDigest === h.digest); }), keep = new Set(same.map((h) => h.sourceId));
  const changed = new Set(held.filter((h) => !gone.includes(h) && !keep.has(h.sourceId)).map((h) => h.sourceId));
  store.setApplied(mark, held.filter((h) => !gone.includes(h)).map((h) => h.sourceId));
  // An old revision goes before the new one is read. If the read fails, there is a gap, which is better than an outdated answer.
  store.remove('research', [...gone.map((h) => h.sourceId), ...changed]);

  const out: SyncReceipt = { status: 'complete', stoppedBy: null, manifest: m.digest, asOf: m.asOf, added: 0, replaced: 0, unchanged: keep.size, removed: 0, failed: {}, notReached: 0, withdrawn: done, warnings: {}, heldPages: {}, links: { approved: 0, heldBack: 0, unknown: 0 } };
  const count = (t: Record<string, number>, k: string) => { t[k] = (t[k] ?? 0) + 1; };
  const todo = listed.filter((e) => !keep.has(e.sourceKey)), heldBack = new Set(m.quarantine.map((q) => q.sourceKey));
  let silent = 0;
  for (const [i, e] of todo.entries()) {
    // Text that nobody may retrieve has no business in the index.
    const no = verdict({ rightsKey: e.sourceKey, revision: e.revision });
    if (no) { count(out.failed, `rights_${no}`); continue; }
    const { sources: [s], outcomes: [r] } = await ingest({ manifest: m, decisions: decided, revocations: o.revocations, reader: o.reader, now: o.now, ...(o.withdrawnReviews ? { withdrawnReviews: o.withdrawnReviews } : {}), only: new Set([e.sourceKey]) });
    if (!s) {
      count(out.failed, r?.reason ?? 'unreadable');
      if (r?.held) { for (const p of r.held.pages) for (const w of p.reasons) count(out.heldPages, w); o.onHeld?.({ sourceId: e.sourceKey, ...r.held }); }
      silent = r && SILENT.test(r.reason) ? silent + 1 : 0;
      if (r && (STOPS.test(r.reason) || silent >= IN_A_ROW)) { Object.assign(out, { status: 'interrupted', stoppedBy: r.reason, notReached: todo.length - i - 1 }); break; }
      continue;
    }
    silent = 0;
    const late = linkRefusal(e, o.now(), o.withdrawnReviews) ?? verdict({ rightsKey: e.sourceKey, revision: e.revision, digest: s.contentDigest });
    if (late) { count(out.failed, `rights_${late}`); continue; }
    try { store.putSource(sourceFromIngest(s, o.scope, o.now()), { purpose: m.purpose, now: o.now(), ledger: o.revocations(), manifest: m.digest }); } catch (x) {
      // The store asks for rights itself. If they ended in the last moment, this source is refused and the run goes on.
      if (!(x instanceof RetrievalError) || !x.message.startsWith('indexing refused')) throw x;
      count(out.failed, 'rights_ended_during_the_run'); continue;
    }
    if (changed.has(e.sourceKey)) out.replaced++; else out.added++;
    for (const w of s.warnings) count(out.warnings, w);
    for (const p of s.held ?? []) for (const w of p.reasons) count(out.heldPages, w);
    for (const l of s.links) { const k = sourceKeyOf(l, { tab: '', entryId: '' }); out.links[entries.has(k) ? 'approved' : heldBack.has(k) ? 'heldBack' : 'unknown']++; }
  }
  // Files that gave no answer are worth another run, and nobody may take this one for finished.
  const quiet = Object.keys(out.failed).find((k) => SILENT.test(k));
  if (quiet && out.status === 'complete') Object.assign(out, { status: 'interrupted', stoppedBy: quiet });
  // Reading takes time. Whatever was withdrawn meanwhile goes before the run is called done.
  purge();
  removeDenied(store, rights());
  const current = rights(), withdrawn = o.withdrawnReviews?.();
  const ended = store.holding('research').filter((h) => {
    const entry = entries.get(h.sourceId);
    return entry && (linkRefusal(entry, current.now, withdrawn ? () => withdrawn : undefined) || verdictOn(h, current));
  });
  if (ended.length) {
    store.remove('research', ended.map((h) => h.sourceId));
    out.failed['rights_ended_during_the_run'] = (out.failed['rights_ended_during_the_run'] ?? 0) + ended.length;
    if (out.status === 'complete') Object.assign(out, { status: 'interrupted', stoppedBy: 'rights_ended_during_the_run' });
  }
  out.withdrawn = done;
  // Counted at the end, so it means: was here before, and is not here now.
  const left = new Set(store.holding('research').map((h) => h.sourceId));
  out.removed = all.filter((h) => !left.has(h.sourceId)).length;
  return out;
}

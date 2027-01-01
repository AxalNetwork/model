import { IntakeError, byText, digestOf, utcMs } from './canonical.ts';
import { classify, scoreReliability, type Reliability, type SourceClass } from './classify.ts';
import { canonicalLocator, sourceKeyOf } from './locator.ts';
import { verifyProvenance, type Scope } from './provenance.ts';
import { earliest, type Reconciliation } from './reconcile.ts';
import { ledgerHead, verifyLedger, type LedgerEntry } from './revocations.ts';
import { evaluateRights, isRevoked, type RightsVerdict } from './rights.ts';
import { replacedFiles } from './supersession.ts';
import { USES, type Observation, type RegisterRow, type RightsDecision, type RowRef, type Use } from './types.ts';

export type ManifestEntry = {
  sourceKey: string; entryId: string; locator: string; title: string; mimeType: string;
  revision: string; contentDigest: string | null;
  resourceRef: RowRef; evidenceRefs: RowRef[];
  /** Digests of the reviews that joined rows with different ids. Left out if every id is the same. */ linkedBy?: string[];
  /** When the first of these reviews ends. After that nothing says that this file is the one in the register. */ linkedUntil?: string;
  sourceClass: SourceClass; reliability: Reliability;
  grants: Record<Use, RightsVerdict>;
};

/** Review authority to join a row can end independently of rights to the file. */
export function linkRefusal(entry: Pick<ManifestEntry, 'linkedBy' | 'linkedUntil'>, now: string, withdrawn?: () => ReadonlySet<string>): string | null {
  if (!entry.linkedBy?.length) return null;
  if (!entry.linkedUntil || !withdrawn) return 'link_unverified';
  if (utcMs(entry.linkedUntil) <= utcMs(now)) return 'link_expired';
  const unavailable = withdrawn();
  return entry.linkedBy.some((digest) => unavailable.has(digest)) ? 'link_withdrawn' : null;
}
/** Metadata only: no title, locator or excerpt, so a quarantine list can be handled without the rights it says are missing. */
export type QuarantineEntry = { sourceKey: string; refs: RowRef[]; reasons: string[] };
export type DuplicateGroup = { basis: 'same_locator' | 'same_content' | 'same_title'; canonical: string | null; members: string[] };
export type DeletionItem = { sourceKey: string; contentDigest: string | null; seq: number; uses: Use[]; targets: string[] };
export type Manifest = {
  schemaVersion: 'intake-manifest/1'; purpose: string; asOf: string;
  entries: ManifestEntry[]; quarantine: QuarantineEntry[]; duplicates: DuplicateGroup[];
  revocationHead: { seq: number; digest: string }; deletions: DeletionItem[];
  digest: string;
};

/** What each use keeps. A withdrawal reaches the copies of every use that it blocks, as `isRevoked` decides. */
const TARGETS: Record<Use, string[]> = {
  storage: ['private_original', 'parsed_text'],
  indexing: ['chunk', 'lexical_index', 'embedding'],
  retrieval: ['answer_cache', 'memory_evidence', 'reader_snapshot'],
  commercial_use: [], training: ['training_set'], redistribution: ['published_copy'],
};

export function deletionManifest(ledger: readonly LedgerEntry[]): DeletionItem[] {
  verifyLedger(ledger);
  return ledger.map((r) => {
    const blocked = USES.filter((use) => isRevoked([r], { sourceKey: r.sourceKey, use }));
    const uses = r.uses === 'all' || r.uses.some((u) => !USES.includes(u)) ? [...USES] : r.uses;
    return { sourceKey: r.sourceKey, contentDigest: r.contentDigest ?? null, seq: r.seq, uses, targets: [...new Set(blocked.flatMap((u) => TARGETS[u]))].sort(byText) };
  });
}

export function buildManifest(input: {
  reconciliation: Reconciliation; observations: Observation[]; scope: Scope; decisions: RightsDecision[];
  revocations: LedgerEntry[]; purpose: string; asOf: string;
  /** For the first of two steps, which decides what may be opened: a file whose digest nobody has taken yet is no fault. */ beforeReading?: boolean;
}): Manifest {
  const { reconciliation: rec, scope, decisions, revocations, purpose, asOf } = input;
  verifyLedger(revocations);
  const observed = new Map<string, Observation>();
  for (const o of input.observations) {
    const k = canonicalLocator(o.locator);
    if (!k) throw new IntakeError('observation without a usable locator');
    if (observed.has(k)) throw new IntakeError('two observations for one source');
    observed.set(k, o);
  }
  const keyOf = (r: RegisterRow) => sourceKeyOf(r.locator, { tab: r.ref.tab, entryId: r.entryId || r.rowDigest });

  const quarantined = new Map<string, QuarantineEntry>();
  const hold = (key: string, refs: RowRef[], reasons: string[]) => {
    const q = quarantined.get(key) ?? { sourceKey: key, refs: [], reasons: [] };
    for (const r of refs) if (!q.refs.some((x) => x.tab === r.tab && x.row === r.row)) q.refs.push(r);
    q.reasons = [...new Set([...q.reasons, ...reasons])].sort(byText);
    quarantined.set(key, q);
  };
  for (const o of rec.outcomes) if (o.disposition !== 'exact_match' && o.disposition !== 'adjudicated_match') hold(keyOf(o.row), [o.row.ref], [o.disposition]);

  const reviewsOf = new Map<RegisterRow, Set<string>>(), untilOf = new Map<RegisterRow, string>();
  for (const l of rec.links) if (l.until) untilOf.set(l.resource, earliest([l.until, untilOf.get(l.resource) ?? l.until]));
  for (const l of rec.links) for (const r of l.reviews ?? []) reviewsOf.set(l.resource, (reviewsOf.get(l.resource) ?? new Set()).add(r));
  const byResource = new Map<RegisterRow, RegisterRow[]>();
  for (const l of rec.links) byResource.set(l.resource, [...(byResource.get(l.resource) ?? []), l.evidence]);
  const linkedKeys = new Map<string, number>();
  for (const r of byResource.keys()) linkedKeys.set(keyOf(r), (linkedKeys.get(keyOf(r)) ?? 0) + 1);

  const replaced = replacedFiles(rec);
  let entries: ManifestEntry[] = [];
  for (const [resource, evidence] of byResource) {
    const key = keyOf(resource);
    const refs = [resource.ref, ...evidence.map((e) => e.ref)];
    const checks = evidence.map((e) => verifyProvenance({ resource, evidence: e, basis: 'exact' }, observed, scope));
    const reasons = checks.flatMap((c) => c.reasons).filter((r) => !input.beforeReading || r !== 'content_digest_missing');
    // Two IDs claiming one file is a register conflict for a person to settle.
    if (linkedKeys.get(key)! > 1) reasons.push('locator_shared_by_ids');
    // One row says that another file took its place, and this row offers it as current. Only a person can tell which is out of date.
    if (replaced.has(canonicalLocator(resource.locator) ?? '')) reasons.push('replaced_by_other_source');
    const o = checks[0]!.observation;
    // A file that nobody may store was rightly never opened, so it has no digest. The right that is missing is the reason, and not the digest.
    if (o && reasons.length === evidence.length && reasons.every((r) => r === 'content_digest_missing')) {
      const v = evaluateRights(decisions, revocations, { sourceKey: key, revision: o.revision, purpose, now: asOf, use: 'storage' });
      if (!v.allowed) { hold(key, refs, [`rights_${v.reason}`]); continue; }
    }
    if (reasons.length || !o) { hold(key, refs, reasons.length ? reasons : ['origin_not_observed']); continue; }
    const q = { sourceKey: key, revision: o.revision, ...(o.contentDigest ? { contentDigest: o.contentDigest } : {}), purpose, now: asOf };
    const grants = Object.fromEntries(USES.map((use) => [use, evaluateRights(decisions, revocations, { ...q, use })])) as Record<Use, RightsVerdict>;
    if (!grants.storage.allowed) { hold(key, refs, [`rights_${grants.storage.reason}`]); continue; }
    const linkedBy = [...(reviewsOf.get(resource) ?? [])].sort(byText);
    const sourceClass = classify(canonicalLocator(resource.locator));
    entries.push({
      sourceKey: key, entryId: resource.entryId, locator: canonicalLocator(resource.locator)!, title: resource.title, mimeType: o.mimeType,
      revision: o.revision, contentDigest: o.contentDigest ?? null, resourceRef: resource.ref, evidenceRefs: evidence.map((e) => e.ref),
      ...(linkedBy.length ? { linkedBy } : {}), ...(untilOf.has(resource) ? { linkedUntil: untilOf.get(resource)! } : {}),
      sourceClass, reliability: scoreReliability({ sourceClass, provenance: 'verified', observedAt: o.capturedAt, asOf }), grants,
    });
  }
  // A source with any unresolved row, such as an ambiguous or superseded spelling, still shows it. Exact repeats do not block.
  const blocking = (q: QuarantineEntry) => q.reasons.some((r) => !['duplicate_row', 'superseded'].includes(r));
  for (const e of entries) { const q = quarantined.get(e.sourceKey); if (q && blocking(q)) hold(e.sourceKey, [e.resourceRef, ...e.evidenceRefs], []); }
  entries = entries.filter((e) => { const q = quarantined.get(e.sourceKey); return !q || !blocking(q); }).sort((a, b) => byText(a.sourceKey, b.sourceKey));

  const body = {
    schemaVersion: 'intake-manifest/1' as const, purpose, asOf, entries,
    quarantine: [...quarantined.values()].sort((a, b) => byText(a.sourceKey, b.sourceKey)),
    duplicates: findDuplicates(rec, observed, entries, keyOf, revocations),
    revocationHead: ledgerHead(revocations), deletions: deletionManifest(revocations),
  };
  return { ...body, digest: digestOf(body) };
}

export function verifyManifest(m: Manifest): void {
  const { digest, ...body } = m;
  if (m.schemaVersion !== 'intake-manifest/1') throw new IntakeError('unknown manifest version');
  if (digestOf(body) !== digest) throw new IntakeError('manifest digest mismatch');
}

/** Groups are reported, never merged: rights reviewed for one copy do not carry to another. */
function findDuplicates(rec: Reconciliation, observed: Map<string, Observation>, entries: ManifestEntry[], keyOf: (r: RegisterRow) => string, revocations: LedgerEntry[]): DuplicateGroup[] {
  const groups = new Map<string, Set<string>>();
  const rowsPerKey = new Map<string, Set<string>>();
  const add = (k: string, m: string) => groups.set(k, (groups.get(k) ?? new Set()).add(m));
  for (const { row, side } of rec.outcomes) {
    if (side !== 'resource') continue;
    const key = keyOf(row), loc = canonicalLocator(row.locator);
    if (loc) rowsPerKey.set(key, (rowsPerKey.get(key) ?? new Set()).add(row.entryId));
    const digest = loc && observed.get(loc)?.contentDigest;
    if (digest) add(`same_content|${digest}`, key);
    const t = row.title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (t.length >= 8) add(`same_title|${t}`, key);
  }
  const rank = new Map(entries.map((e) => [e.sourceKey, e.reliability.score]));
  const out: DuplicateGroup[] = [];
  for (const [k, members] of groups) {
    if (members.size < 2) continue;
    const basis = k.split('|')[0] as DuplicateGroup['basis'];
    const list = [...members].sort(byText);
    // Same bytes have a canonical copy only among sources that already passed every gate. Same titles never do.
    const live = basis === 'same_content' ? list.filter((m) => rank.has(m) && !isRevoked(revocations, { sourceKey: m, use: 'storage' })) : [];
    live.sort((a, b) => rank.get(b)! - rank.get(a)! || byText(a, b));
    out.push({ basis, canonical: live[0] ?? null, members: list });
  }
  for (const [key, ids] of rowsPerKey) if (ids.size > 1) out.push({ basis: 'same_locator', canonical: null, members: [key, ...[...ids].sort(byText)] });
  return out.sort((a, b) => byText(a.basis, b.basis) || byText(a.members.join(), b.members.join()));
}

/** Counts and digests only. This is the one output meant to leave the private folder. */
export function sanitizedSummary(rec: Reconciliation, m: Manifest) {
  const count = (xs: string[]) => { const t: Record<string, number> = {}; for (const x of [...xs].sort(byText)) t[x] = (t[x] ?? 0) + 1; return t; };
  const total = (t: Record<string, number>) => Object.values(t).reduce((a, b) => a + b, 0);
  const { resourceByDisposition, evidenceByDisposition } = rec.counts;
  return {
    schemaVersion: 'intake-summary/1', asOf: m.asOf, counts: rec.counts,
    everyRowHasOneDisposition: total(resourceByDisposition) === rec.counts.resourceRows && total(evidenceByDisposition) === rec.counts.evidenceRows,
    rejectedAdjudications: count(rec.rejectedAdjudications.map((r) => r.reason)),
    approvedSources: m.entries.length, quarantinedSources: m.quarantine.length, quarantineReasons: count(m.quarantine.flatMap((q) => q.reasons)),
    grantsByUse: Object.fromEntries(USES.map((u) => [u, m.entries.filter((e) => e.grants[u].allowed).length])),
    sourceClasses: count(m.entries.map((e) => e.sourceClass)), duplicateGroups: count(m.duplicates.map((d) => d.basis)),
    revocations: m.revocationHead.seq, manifestDigest: m.digest,
  };
}

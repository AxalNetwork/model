import { byText, utcMs } from './canonical.ts';
import { canonicalLocator } from './locator.ts';
import type { Adjudication, RegisterRow } from './types.ts';

export type Disposition =
  | 'exact_match' | 'adjudicated_match' | 'candidate_only' | 'unmatched'
  | 'duplicate_row' | 'ambiguous_id' | 'superseded' | 'invalid_id';

export type Link = { resource: RegisterRow; evidence: RegisterRow; basis: 'exact' | 'adjudicated' };
export type Candidate = {
  resource: RegisterRow; evidence: RegisterRow;
  /** For a reviewer to read. No combination of signals ever turns a candidate into a link. */
  signals: { sameLocator: boolean; sameTitle: boolean; sameRevision: boolean };
};
export type RowOutcome = { row: RegisterRow; side: 'resource' | 'evidence'; disposition: Disposition };
export type Reconciliation = {
  outcomes: RowOutcome[]; links: Link[]; candidates: Candidate[];
  rejectedAdjudications: { index: number; reason: string }[];
  counts: {
    resourceRows: number; evidenceRows: number; resourceIds: number; evidenceIds: number; exactIds: number;
    resourceByDisposition: Record<string, number>; evidenceByDisposition: Record<string, number>;
    candidatePairs: number; candidateIds: number;
  };
};

/** The trailing number, which is what numeric and E-prefixed spellings of an ID share. */
const suffix = (id: string): string | null => /(\d+)\s*$/.exec(id)?.[1]?.replace(/^0+(?=\d)/, '') ?? null;
const isSuperseded = (r: RegisterRow) => /^superseded$/i.test(r.status) || r.supersededBy !== '';
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const same = (a: string, b: string) => a !== '' && a === b;

export function reconcile(resources: RegisterRow[], evidence: RegisterRow[], adjudications: Adjudication[] = [], asOf?: string): Reconciliation {
  const state = new Map<RegisterRow, Disposition>();
  const group = (rows: RegisterRow[]) => {
    const m = new Map<string, RegisterRow[]>();
    for (const r of rows) { const g = m.get(r.entryId); if (g) g.push(r); else m.set(r.entryId, [r]); }
    return m;
  };

  /** Repeated identical rows collapse to the first; the rest are kept as duplicates. */
  const prepare = (rows: RegisterRow[]) => {
    const seen = new Set<string>();
    const live: RegisterRow[] = [];
    for (const r of rows) {
      if (!r.entryId.trim()) state.set(r, 'invalid_id');
      else if (seen.has(r.rowDigest)) state.set(r, 'duplicate_row');
      else { seen.add(r.rowDigest); if (isSuperseded(r)) state.set(r, 'superseded'); else live.push(r); }
    }
    return live;
  };
  const liveRes = prepare(resources);
  const liveEv = prepare(evidence);

  // Two different live resources under one ID: neither may be picked. Many evidence rows for one resource are fine.
  const byId = new Map<string, RegisterRow>();
  const ambiguous = new Set<string>();
  for (const [id, g] of group(liveRes)) {
    if (g.length === 1) byId.set(id, g[0]!);
    else { ambiguous.add(id); for (const r of g) state.set(r, 'ambiguous_id'); }
  }

  const links: Link[] = [];
  for (const e of liveEv) {
    if (ambiguous.has(e.entryId)) { state.set(e, 'ambiguous_id'); continue; }
    const r = byId.get(e.entryId);
    if (r) { links.push({ resource: r, evidence: e, basis: 'exact' }); state.set(e, 'exact_match'); state.set(r, 'exact_match'); }
  }

  const freeRes = liveRes.filter((r) => !state.has(r));
  const freeEv = liveEv.filter((e) => !state.has(e));
  const bySuffix = new Map<string, RegisterRow[]>();
  for (const r of freeRes) { const s = suffix(r.entryId); if (s) bySuffix.set(s, [...(bySuffix.get(s) ?? []), r]); }
  const candidates: Candidate[] = [];
  for (const e of freeEv) {
    const s = suffix(e.entryId);
    for (const r of s ? bySuffix.get(s) ?? [] : []) {
      const lr = canonicalLocator(r.locator);
      candidates.push({ resource: r, evidence: e, signals: { sameLocator: lr !== null && lr === canonicalLocator(e.locator), sameTitle: same(norm(r.title), norm(e.title)), sameRevision: same(r.revision, e.revision) } });
    }
  }

  // Only a named reviewer, other than the preparer, can accept a pair, and only for the exact rows that were read.
  const rejectedAdjudications: Reconciliation['rejectedAdjudications'] = [];
  const pairKey = (r: string, e: string) => `${r}|${e}`;
  const byPair = new Map(candidates.map((c) => [pairKey(c.resource.rowDigest, c.evidence.rowDigest), c]));
  const usable = adjudications.filter((a, index) => {
    const reject = (reason: string) => { rejectedAdjudications.push({ index, reason }); return false; };
    if (a.verdict !== 'accept' && a.verdict !== 'reject') return reject('unknown_verdict');
    if (!a.reviewer?.trim() || !a.preparedBy?.trim()) return reject('missing_reviewer');
    if (a.reviewer.trim().toLowerCase() === a.preparedBy.trim().toLowerCase()) return reject('self_approved');
    if (!Array.isArray(a.evidence) || !a.evidence.some((x) => x.trim())) return reject('missing_evidence');
    try { if (asOf && utcMs(a.decidedAt) > utcMs(asOf)) return reject('not_yet_effective'); utcMs(a.decidedAt); } catch { return reject('bad_time'); }
    if (!byPair.has(pairKey(a.resourceRow, a.evidenceRow))) return reject('no_such_candidate');
    return true;
  });
  const refused = new Set(usable.filter((a) => a.verdict === 'reject').map((a) => pairKey(a.resourceRow, a.evidenceRow)));
  const accepted = new Map<string, Set<string>>();
  for (const a of usable) if (a.verdict === 'accept' && !refused.has(pairKey(a.resourceRow, a.evidenceRow))) accepted.set(a.evidenceRow, (accepted.get(a.evidenceRow) ?? new Set()).add(a.resourceRow));
  for (const [ev, res] of accepted) {
    if (res.size !== 1) continue; // Reviewers disagree on which resource it is: it stays a candidate.
    const c = byPair.get(pairKey([...res][0]!, ev))!;
    links.push({ resource: c.resource, evidence: c.evidence, basis: 'adjudicated' });
    state.set(c.resource, 'adjudicated_match'); state.set(c.evidence, 'adjudicated_match');
  }

  const open = candidates.filter((c) => !refused.has(pairKey(c.resource.rowDigest, c.evidence.rowDigest)) && !state.has(c.resource) && !state.has(c.evidence));
  for (const c of open) { state.set(c.resource, 'candidate_only'); state.set(c.evidence, 'candidate_only'); }

  const outcomes: RowOutcome[] = [
    ...resources.map((row) => ({ row, side: 'resource' as const, disposition: state.get(row) ?? 'unmatched' as Disposition })),
    ...evidence.map((row) => ({ row, side: 'evidence' as const, disposition: state.get(row) ?? 'unmatched' as Disposition })),
  ];
  const tally = (side: string) => {
    const t: Record<string, number> = {};
    for (const o of outcomes) if (o.side === side) t[o.disposition] = (t[o.disposition] ?? 0) + 1;
    return t;
  };
  const ids = (rows: RegisterRow[]) => new Set(rows.filter((r) => r.entryId.trim()).map((r) => r.entryId));
  const rid = ids(resources), eid = ids(evidence);
  links.sort((a, b) => byText(a.resource.entryId, b.resource.entryId) || byText(a.evidence.entryId, b.evidence.entryId) || byText(a.evidence.rowDigest, b.evidence.rowDigest));
  return {
    outcomes, links, candidates: open, rejectedAdjudications,
    counts: {
      resourceRows: resources.length, evidenceRows: evidence.length, resourceIds: rid.size, evidenceIds: eid.size,
      exactIds: [...rid].filter((i) => eid.has(i)).length,
      resourceByDisposition: tally('resource'), evidenceByDisposition: tally('evidence'),
      candidatePairs: open.length, candidateIds: new Set(open.map((c) => c.resource.entryId)).size,
    },
  };
}

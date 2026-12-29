import { byText } from './canonical.ts';
import { canonicalLocator } from './locator.ts';
import type { Reconciliation } from './reconcile.ts';
import type { RegisterRow, RowRef } from './types.ts';

export type SuccessionReason =
  /** Called superseded, and nothing says by what. */ 'successor_not_named'
  /** Names an id that no row has. */ | 'successor_missing'
  /** Names an id that several different rows have. */ | 'successor_ambiguous'
  /** The rows replace each other in a circle, so none of them is the last. */ | 'succession_loop'
  /** The last one in the line is held back. Nobody can read either version. */ | 'successor_not_approved'
  /** Another row still offers the replaced file as current. */ | 'replaced_but_listed';
/** For the private folder: it says where to look, in rows and not in titles. */
export type SuccessionIssue = { reason: SuccessionReason; row: RowRef; successor: RowRef | null };
export type Succession = { end: RegisterRow | null; reason: SuccessionReason | null };

/** Follows `supersededBy` to the row that counts today. Ids are compared as written: a similar one is no successor. */
export function successors(rec: Reconciliation): Map<RegisterRow, Succession> {
  const byId = new Map<string, { row: RegisterRow; live: boolean }[]>(), replaced: RegisterRow[] = [];
  for (const o of rec.outcomes) {
    if (o.side !== 'resource' || o.disposition === 'duplicate_row') continue;
    byId.set(o.row.entryId, [...(byId.get(o.row.entryId) ?? []), { row: o.row, live: o.disposition !== 'superseded' }]);
    if (o.disposition === 'superseded') replaced.push(o.row);
  }
  const follow = (start: RegisterRow): Succession => {
    const seen = new Set<RegisterRow>();
    for (let at = start; ;) {
      if (seen.has(at)) return { end: null, reason: 'succession_loop' };
      seen.add(at);
      if (!at.supersededBy) return { end: null, reason: 'successor_not_named' };
      const all = byId.get(at.supersededBy) ?? [], live = all.filter((x) => x.live);
      if (!all.length) return { end: null, reason: 'successor_missing' };
      if (live.length === 1) return { end: live[0]!.row, reason: null };
      // Without a current row the line goes on, and only along the one row that there is.
      if (live.length || all.length > 1) return { end: null, reason: 'successor_ambiguous' };
      at = all[0]!.row;
    }
  };
  return new Map(replaced.map((r) => [r, follow(r)]));
}

/** Files that one row calls replaced by another file. No other row may offer them as current until a person has settled which is right. */
export function replacedFiles(rec: Reconciliation): Map<string, { row: RegisterRow; end: RegisterRow }> {
  const out = new Map<string, { row: RegisterRow; end: RegisterRow }>();
  for (const [row, { end }] of successors(rec)) {
    const from = canonicalLocator(row.locator), to = end && canonicalLocator(end.locator);
    // The same file under a new id is no contradiction.
    if (from && end && from !== to && !out.has(from)) out.set(from, { row, end });
  }
  return out;
}

/** What a person has to look at. `approved` tells whether the manifest lists the file at this locator. */
export function successionIssues(rec: Reconciliation, approved: (locator: string) => boolean): SuccessionIssue[] {
  const out: SuccessionIssue[] = [];
  for (const [row, { end, reason }] of successors(rec)) {
    if (reason) { out.push({ reason, row: row.ref, successor: null }); continue; }
    const at = canonicalLocator(end!.locator);
    if (!at || !approved(at)) out.push({ reason: 'successor_not_approved', row: row.ref, successor: end!.ref });
  }
  const replaced = replacedFiles(rec);
  for (const o of rec.outcomes) {
    if (o.side !== 'resource' || ['superseded', 'duplicate_row', 'invalid_id'].includes(o.disposition)) continue;
    const at = canonicalLocator(o.row.locator), by = at && replaced.get(at);
    if (by) out.push({ reason: 'replaced_but_listed', row: o.row.ref, successor: by.end.ref });
  }
  return out.sort((a, b) => a.row.row - b.row.row || byText(a.row.tab, b.row.tab) || byText(a.reason, b.reason));
}

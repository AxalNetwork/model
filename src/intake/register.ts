import { IntakeError, digestOf } from './canonical.ts';
import type { RegisterRow } from './types.ts';

export type Tab = { name: string; rows: string[][]; ambiguousColumns?: boolean };
export type Field = 'entryId' | 'locator' | 'title' | 'revision' | 'status' | 'supersededBy';
export type TabConfig = { tab: string; headerRow?: number; columns: Partial<Record<Field, string>> & { entryId: string } };

const FIELDS: Field[] = ['entryId', 'locator', 'title', 'revision', 'status', 'supersededBy'];

/** Reads the approved columns of one tab. Any other column is dropped here and only counted. */
export function readTab(tabs: readonly Tab[], cfg: TabConfig): { rows: RegisterRow[]; blankRows: number; unapprovedColumns: number } {
  const found = tabs.filter((t) => t.name === cfg.tab);
  if (found.length !== 1) throw new IntakeError(`expected exactly one tab for the configured name, found ${found.length}`);
  const all = found[0]!.rows;
  const h = (cfg.headerRow ?? 1) - 1;
  const header = all[h];
  if (!header) throw new IntakeError('header row is missing');
  const at = {} as Record<Field, number>;
  for (const f of FIELDS) {
    const name = cfg.columns[f];
    if (name === undefined) { at[f] = -1; continue; }
    const hits = header.flatMap((c, i) => (c.trim() === name ? [i] : []));
    if (hits.length !== 1) throw new IntakeError(`column for ${f}: expected one match, found ${hits.length}`);
    at[f] = hits[0]!;
  }
  const rows: RegisterRow[] = [];
  let blankRows = 0;
  for (let i = h + 1; i < all.length; i++) {
    const cells = all[i]!;
    // A row is blank only when nothing at all is in it. A row whose approved cells are empty is kept and gets a disposition.
    if (cells.every((c) => !c.trim())) { blankRows++; continue; }
    const v = Object.fromEntries(FIELDS.map((f) => [f, at[f] < 0 ? '' : cells[at[f]] ?? ''])) as Record<Field, string>;
    // Entry ID stays exactly as written: trimming it would be a normalisation.
    for (const f of FIELDS) if (f !== 'entryId') v[f] = v[f].trim();
    rows.push({ ref: { tab: cfg.tab, row: i + 1 }, ...v, rowDigest: digestOf({ tab: cfg.tab, ...v }) });
  }
  const approved = new Set(Object.values(at).filter((i) => i >= 0));
  return { rows, blankRows, unapprovedColumns: header.filter((c, i) => c.trim() && !approved.has(i)).length };
}

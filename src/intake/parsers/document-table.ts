import { GAP, MAX_COLUMN_COUNT, MAX_COLUMN_HEADER, type Locator, type TableColumns, type TableRow } from './types.ts';

export type TableHeader = { values: string[]; locator: Locator };

/** Use the explicit header and native cells of a rectangular document table. */
export function projectDocumentRow(header: TableHeader | undefined, values: string[], at: TableRow, locator: Locator, rectangular: boolean): TableColumns | undefined {
  if (!rectangular) return { kind: 'unavailable' };
  if (!header) return;
  const names = header.values;
  if (names.length !== values.length || names.length > MAX_COLUMN_COUNT || names.join(' | ').length > MAX_COLUMN_HEADER || names.some((n) => !n || n.includes(GAP))
    || new Set(names.map((n) => n.toLowerCase())).size !== names.length) return { kind: 'unavailable' };
  if (values.every((value, i) => value === names[i])) return { kind: 'header' };
  const line = values.join(' | '), after = line.trim().length;
  let offset = -(line.length - line.trimStart().length);
  return { kind: 'cells', ...at, cells: values.map((value, i) => {
    const start = value ? offset : Math.max(0, Math.min(offset, after)), end = start + value.length;
    offset += value.length + 3;
    return { column: i + 1, header: names[i]!, headerLocator: header.locator, locator, start, end };
  }) };
}

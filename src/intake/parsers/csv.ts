import { IntakeError } from '../canonical.ts';
import { parseSheet } from './google.ts';
import type { Parsed } from './types.ts';

/** More cells than this are no table that a person reviewed. */
export const MAX_CELLS = 5_000_000;

/**
 * Rows of a comma- or tab-separated file, with quoted fields as in RFC 4180. A file whose rows disagree about their length, or with a quote in an odd
 * place, was cut or written with other rules. Which value belongs to which column is then a guess, so the file is refused.
 */
export function readRows(text: string, separator: ',' | '\t'): string[][] {
  const rows: string[][] = [], t = text;
  let row: string[] = [], cells = 0, at = 0, blank = -1, width = 0;
  const plain = new RegExp(`[^${separator}"\r\n]*`, 'y');
  while (at < t.length) {
    let value = '';
    if (t[at] === '"') {
      for (at++; ;) {
        const end = t.indexOf('"', at);
        if (end < 0) throw new IntakeError('csv: a quoted field is not closed');
        value += t.slice(at, end); at = end + 1;
        if (t[at] !== '"') break;
        value += '"'; at++;
      }
      if (at < t.length && t[at] !== separator && t[at] !== '\r' && t[at] !== '\n') throw new IntakeError('csv: text after a quoted field');
    } else {
      plain.lastIndex = at; value = plain.exec(t)![0]; at += value.length;
      if (t[at] === '"') throw new IntakeError('csv: a quote inside a field without quotes');
    }
    row.push(value);
    if (++cells > MAX_CELLS) throw new IntakeError('csv: too many cells');
    if (t[at] === separator) { at++; if (at < t.length) continue; row.push(''); }
    else at += t.startsWith('\r\n', at) ? 2 : 1;
    // An empty line is a gap, so the numbers of the rows after it hold.
    if (row.length === 1 && row[0] === '') { if (blank < 0) blank = rows.length; rows.push([]); }
    else { if (width && row.length !== width) throw new IntakeError('csv: the rows have different numbers of cells'); rows.push(row); width = row.length; blank = -1; }
    row = [];
  }
  return blank < 0 ? rows : rows.slice(0, blank);
}

/** One block for each row, each value beside the name of its column, addressed as in a sheet named `table`. */
export function parseCsv(text: string, separator: ',' | '\t', captureColumns = false): Parsed {
  const rows = readRows(text, separator), header = rows[0] ?? [];
  if (rows.length && !header.length) throw new IntakeError('csv: the first line is empty, so the columns have no names');
  // Spreadsheets in many countries write semicolons. Then every row looks like one cell.
  if (header.length === 1 && /[;\t,|]/.test(header[0]!)) throw new IntakeError('csv: another separator than the type of the file says');
  const names = header.map((h) => h.trim().toLowerCase());
  if (names.some((h) => !h) || new Set(names).size !== names.length) throw new IntakeError('csv: a column has no name of its own');
  return parseSheet([{ name: 'table', rows }], false, captureColumns);
}

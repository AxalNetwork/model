import { IntakeError, digestOf, sha256 } from './canonical.ts';
import { GoogleReader, revisionOf, type DriveFile } from './drive.ts';
import type { ManifestEntry } from './manifest.ts';
import { parseCsv } from './parsers/csv.ts';
import { parseDocx } from './parsers/docx.ts';
import { parseGoogleDoc, parseSheet } from './parsers/google.ts';
import { parseMarkdown } from './parsers/markdown.ts';
import { parsePdf } from './parsers/pdf.ts';
import type { Parsed } from './parsers/types.ts';
import { decodeText } from './text.ts';
import { readBook } from './xlsx.ts';

export const GDOC = 'application/vnd.google-apps.document', GSHEET = 'application/vnd.google-apps.spreadsheet';
export type Content = { revision: string; trashed: boolean; mimeType: string; body: Uint8Array | object };
/** Implementations read one approved entry. They never write, search or follow links. */
/** `still` throws once the source may no longer be read. A reader calls it right before it asks for contents, and again while a long read runs. */
export interface ContentReader { read(entry: ManifestEntry, still: () => void): Promise<Content> }

/** The digest that pins what was read: the bytes of a file, or the contents of a Google document. */
export const contentDigest = (body: Uint8Array | object): string => (body instanceof Uint8Array ? sha256(body) : digestOf(body));

/** Far above any document that people wrote. A file beyond it is damaged, or made to fill the machine. */
const MAX_BLOCKS = 250_000, MAX_TEXT = 40_000_000;
const KIND: Record<string, string> = { [GDOC]: 'google doc', [GSHEET]: 'google sheet', 'application/pdf': 'pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx' };

/** The blocks of one document. Whatever goes wrong is said in fixed words, with the kind of file, and never quotes the file. */
export function parseContent(c: Content, captureColumns = false): Parsed {
  let parsed: Parsed;
  try { parsed = parse(c, captureColumns); } catch (e) {
    if (e instanceof IntakeError) throw e;
    // A parser met something that it was not written for. The original message could quote the file.
    throw new IntakeError(`${KIND[c.mimeType] ?? 'file'}: damaged, or not what its type says`);
  }
  if (parsed.blocks.length > MAX_BLOCKS || parsed.blocks.reduce((n, b) => n + b.text.length, 0) > MAX_TEXT) throw new IntakeError('too much text for one document');
  return parsed;
}

function parse(c: Content, captureColumns: boolean): Parsed {
  if (!(c.body instanceof Uint8Array)) {
    if (c.mimeType === GDOC) return parseGoogleDoc(c.body, captureColumns);
    if (c.mimeType === GSHEET) { const b = c.body as { tabs: Parameters<typeof parseSheet>[0]; hiddenDropped?: boolean }; return parseSheet(b.tabs, b.hiddenDropped, captureColumns); }
    throw new IntakeError('unsupported type');
  }
  switch (c.mimeType) {
    case 'text/markdown': case 'text/plain': return parseMarkdown(decodeText(c.body));
    case 'text/csv': return parseCsv(decodeText(c.body), ',', captureColumns);
    case 'text/tab-separated-values': return parseCsv(decodeText(c.body), '\t', captureColumns);
    case 'application/pdf': return parsePdf(c.body);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return parseDocx(c.body, captureColumns);
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { const b = readBook(c.body, 'drop', captureColumns); const p = parseSheet(b.tabs, b.dropped, captureColumns); return { ...p, warnings: [...p.warnings, ...b.notes] }; }
    default: throw new IntakeError('unsupported type');
  }
}

/** Reads metadata before and after the content, so an edit in between is caught. */
export class GoogleContentReader implements ContentReader {
  readonly #g: GoogleReader;
  constructor(g: GoogleReader) { this.#g = g; }

  async read(entry: ManifestEntry, still: () => void): Promise<Content> {
    const id = /^drive:([\w-]{10,})$/.exec(entry.locator)?.[1];
    if (!id) throw new IntakeError('no reader for this origin');
    const before = await this.#meta(id);
    if (before.trashed || revisionOf(before) !== entry.revision) return { revision: revisionOf(before), trashed: !!before.trashed, mimeType: before.mimeType, body: {} };
    still();
    const body = await this.#body(id, before.mimeType, still);
    still();
    const after = await this.#meta(id);
    if (revisionOf(after) !== revisionOf(before)) throw new IntakeError('source changed while it was read');
    return { revision: revisionOf(after), trashed: !!after.trashed, mimeType: after.mimeType, body };
  }
  #meta(id: string): Promise<DriveFile> { return this.#g.json(new URL(`https://www.googleapis.com/drive/v3/files/${id}?supportsAllDrives=true&fields=id,name,mimeType,trashed,version,headRevisionId,modifiedTime,sha256Checksum`)); }
  async #body(id: string, mime: string, still: () => void): Promise<Uint8Array | object> {
    if (mime === GDOC) {
      const { title: _t, revisionId: _r, documentId: _d, ...doc } = await this.#g.json(new URL(`https://docs.googleapis.com/v1/documents/${id}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`));
      return doc;
    }
    if (mime === GSHEET) {
      const meta = await this.#g.json(new URL(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets(properties(title,hidden,sheetType),merges,data(rowMetadata(hiddenByUser,hiddenByFilter),columnMetadata(hiddenByUser,hiddenByFilter)))`));
      const grids = (meta.sheets ?? []).filter((s: any) => s.properties.sheetType === 'GRID'), shown = grids.filter((s: any) => !s.properties.hidden);
      const names: string[] = shown.map((s: any) => s.properties.title), off = (m: any) => !!(m?.hiddenByUser || m?.hiddenByFilter);
      let hiddenDropped = grids.length > shown.length;
      if (!names.length) return { tabs: [], hiddenDropped };
      const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchGet`);
      for (const n of names) url.searchParams.append('ranges', `'${n.replace(/'/g, "''")}'`);
      still();
      const got = await this.#g.json(url);
      if (!Array.isArray(got.valueRanges) || got.valueRanges.length !== names.length) throw new IntakeError('sheet: incomplete values response');
      // Hidden rows and columns become gaps, so the addresses of the others hold.
      const tabs = names.map((name, i) => {
        const { rowMetadata = [], columnMetadata = [] } = shown[i].data?.[0] ?? {};
        const range = got.valueRanges[i], values = range?.values === undefined ? [] : range.values;
        if (!range || !Array.isArray(values) || values.some((r) => !Array.isArray(r) || r.some((v) => !['boolean', 'number', 'string'].includes(typeof v)))) throw new IntakeError('sheet: incomplete values response');
        return { name, ...(shown[i].merges?.length ? { ambiguousColumns: true } : {}), rows: values.map((r: unknown[], y: number) => {
          if (off(rowMetadata[y])) { hiddenDropped = true; return []; }
          return r.map((v, x) => { if (!off(columnMetadata[x])) return String(v); hiddenDropped = true; return ''; });
        }) };
      });
      return { tabs, hiddenDropped };
    }
    if (mime.startsWith('application/vnd.google-apps.')) throw new IntakeError('unsupported type');
    return this.#g.bytes(new URL(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`));
  }
}

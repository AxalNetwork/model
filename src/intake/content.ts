import { IntakeError, digestOf, sha256 } from './canonical.ts';
import { GoogleReader, revisionOf, type DriveFile } from './drive.ts';
import type { ManifestEntry } from './manifest.ts';
import { parseDocx } from './parsers/docx.ts';
import { parseGoogleDoc, parseSheet } from './parsers/google.ts';
import { parseMarkdown } from './parsers/markdown.ts';
import { parsePdf } from './parsers/pdf.ts';
import type { Parsed } from './parsers/types.ts';
import { readXlsx } from './xlsx.ts';

export const GDOC = 'application/vnd.google-apps.document', GSHEET = 'application/vnd.google-apps.spreadsheet';
export type Content = { revision: string; trashed: boolean; mimeType: string; body: Uint8Array | object };
/** Implementations read one approved entry. They never write, search or follow links. */
export interface ContentReader { read(entry: ManifestEntry): Promise<Content> }

/** The digest that pins what was read: the bytes of a file, or the contents of a Google document. */
export const contentDigest = (body: Uint8Array | object): string => (body instanceof Uint8Array ? sha256(body) : digestOf(body));

export function parseContent(c: Content): Parsed {
  if (!(c.body instanceof Uint8Array)) {
    if (c.mimeType === GDOC) return parseGoogleDoc(c.body);
    if (c.mimeType === GSHEET) return parseSheet((c.body as { tabs: Parameters<typeof parseSheet>[0] }).tabs);
    throw new IntakeError('unsupported type');
  }
  switch (c.mimeType) {
    case 'text/markdown': case 'text/plain': return parseMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(c.body));
    case 'application/pdf': return parsePdf(c.body);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return parseDocx(c.body);
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return parseSheet(readXlsx(c.body));
    default: throw new IntakeError('unsupported type');
  }
}

/** Reads metadata before and after the content, so an edit in between is caught. */
export class GoogleContentReader implements ContentReader {
  readonly #g: GoogleReader;
  constructor(g: GoogleReader) { this.#g = g; }

  async read(entry: ManifestEntry): Promise<Content> {
    const id = /^drive:([\w-]{10,})$/.exec(entry.locator)?.[1];
    if (!id) throw new IntakeError('no reader for this origin');
    const before = await this.#meta(id);
    if (before.trashed || revisionOf(before) !== entry.revision) return { revision: revisionOf(before), trashed: !!before.trashed, mimeType: before.mimeType, body: {} };
    const body = await this.#body(id, before.mimeType);
    const after = await this.#meta(id);
    if (revisionOf(after) !== revisionOf(before)) throw new IntakeError('source changed while it was read');
    return { revision: revisionOf(after), trashed: !!after.trashed, mimeType: after.mimeType, body };
  }
  #meta(id: string): Promise<DriveFile> { return this.#g.json(new URL(`https://www.googleapis.com/drive/v3/files/${id}?supportsAllDrives=true&fields=id,name,mimeType,trashed,version,headRevisionId,modifiedTime,sha256Checksum`)); }
  async #body(id: string, mime: string): Promise<Uint8Array | object> {
    if (mime === GDOC) {
      const { title: _t, revisionId: _r, documentId: _d, ...doc } = await this.#g.json(new URL(`https://docs.googleapis.com/v1/documents/${id}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`));
      return doc;
    }
    if (mime === GSHEET) {
      const meta = await this.#g.json(new URL(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets.properties(title,hidden,sheetType)`));
      const names: string[] = (meta.sheets ?? []).filter((s: any) => !s.properties.hidden && s.properties.sheetType === 'GRID').map((s: any) => s.properties.title);
      if (!names.length) return { tabs: [] };
      const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchGet`);
      for (const n of names) url.searchParams.append('ranges', `'${n.replace(/'/g, "''")}'`);
      const got = await this.#g.json(url);
      return { tabs: names.map((name, i) => ({ name, rows: (got.valueRanges?.[i]?.values ?? []).map((r: unknown[]) => r.map(String)) })) };
    }
    if (mime.startsWith('application/vnd.google-apps.')) throw new IntakeError('unsupported type');
    return this.#g.bytes(new URL(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`));
  }
}

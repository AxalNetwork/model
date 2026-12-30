import { compileSchema } from '#shared';
import { deriveId, digestOf, IntakeError, sha256 } from './canonical.ts';
import { chunkBlocks, type Chunk } from './chunk.ts';
import { contentDigest, parseContent, type Content } from './content.ts';
import { readRows } from './parsers/csv.ts';
import type { HeldPage, Locator } from './parsers/types.ts';
import { decodeText } from './text.ts';

export const DOCUMENT_FORMAT = 'intake-document/1';
export type DocumentIdentity = { sourceKey: string; revision: string; project: string; effectiveState: 'draft' | 'final' | 'unknown'; supersedes: string | null };
const identitySchema = compileSchema({ type: 'object', additionalProperties: false, required: ['sourceKey', 'revision', 'project', 'effectiveState', 'supersedes'], properties: {
  sourceKey: { type: 'string', minLength: 1, maxLength: 200 }, revision: { type: 'string', minLength: 1, maxLength: 200 }, project: { type: 'string', minLength: 1, maxLength: 200 },
  effectiveState: { enum: ['draft', 'final', 'unknown'] }, supersedes: { type: ['string', 'null'], minLength: 1, maxLength: 200 },
} });
/** Offsets are half-open UTF-16 offsets into a verified parser block, never PDF byte offsets. */
export type DocumentSpan = { id: string; parent: string; start: number; end: number; text: string; locator: Locator; heading: string[]; page: number | null; kind: 'text' | 'row'; table: number | null; row: number | null; cells: DocumentCell[] };
export type DocumentCell = { column: number; header: string; headerLocator: Locator; start: number; end: number; text: string; missing: boolean; entity: string | null; period: string | null; unit: string | null };
export type DocumentParent = { id: string; text: string; locator: Locator; heading: string[] };
export type StructuredDocument = {
  schemaVersion: typeof DOCUMENT_FORMAT; identity: DocumentIdentity; contentDigest: string; parser: string | null;
  parents: DocumentParent[]; spans: DocumentSpan[]; current: Chunk[]; warnings: string[]; heldPages: HeldPage[];
  unavailable: { parent: string; reason: 'ambiguous_table' | 'cell_coordinates_unavailable' | 'oversized_row' | 'incomplete_text' }[]; digest: string;
};
const MAX_ROW = 2400, MAX_SPANS = 50_000;
const MAX_HEADER = 400, MAX_COLUMNS = 64;
const tableRule = (s: string) => s.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(s);
/** Pipes inside values need a richer source adapter. Never guess which column they belong to. */
function pipeCells(text: string): { start: number; end: number; text: string }[] | null {
  if (!text.includes('|') || /\\|`/.test(text)) return null;
  const cuts = [-1, ...[...text.matchAll(/\|/g)].map((m) => m.index), text.length];
  const cells = cuts.slice(0, -1).map((from, i) => {
    let start = from + 1, end = cuts[i + 1]!;
    while (start < end && /\s/.test(text[start]!)) start++;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    return { start, end, text: text.slice(start, end) };
  });
  if (text.trimStart().startsWith('|')) cells.shift();
  if (text.trimEnd().endsWith('|')) cells.pop();
  return cells;
}
const column = (n: number): string => { let out = ''; for (n++; n; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out; return out; };
const context = (headers: string[], values: string[]) => {
  const at = (name: string) => { const i = headers.findIndex((h) => h.trim().toLowerCase() === name); return i < 0 || !values[i] ? null : values[i]!; };
  return { entity: at('entity'), period: at('period'), unit: at('unit') };
};

/** Reuses the bounded, visibility-aware intake readers. Metadata is supplied by the approved adapter and is not inferred authority. */
export function segmentDocument(content: Content, identity: DocumentIdentity): StructuredDocument {
  if (identitySchema(identity).length || identity.revision !== content.revision || content.trashed || identity.supersedes === identity.revision) throw new IntakeError('document identity is invalid');
  let csvRows: string[][] | null = null;
  if (content.body instanceof Uint8Array && ['text/csv', 'text/tab-separated-values'].includes(content.mimeType)) {
    csvRows = readRows(decodeText(content.body), content.mimeType === 'text/csv' ? ',' : '\t');
    const header = csvRows[0] ?? [];
    if (header.length > MAX_COLUMNS || header.join(' | ').length > MAX_HEADER) throw new IntakeError('document table header exceeds structure limit');
  }
  const parsed = parseContent(content), parents: DocumentParent[] = [], spans: DocumentSpan[] = [], unavailable: StructuredDocument['unavailable'] = [];
  const add = (parent: DocumentParent, start: number, end: number, locator: Locator, extra: Partial<Pick<DocumentSpan, 'kind' | 'table' | 'row' | 'cells'>> = {}) => {
    if (spans.length >= MAX_SPANS) throw new IntakeError('too many structured document spans');
    if (end - start > MAX_ROW) { unavailable.push({ parent: parent.id, reason: 'oversized_row' }); return; }
    spans.push({ id: deriveId('dsp', identity.sourceKey, identity.revision, parent.id, start, end), parent: parent.id, start, end, text: parent.text.slice(start, end), locator, heading: parent.heading, page: locator.kind === 'page' ? locator.page : null, kind: 'text', table: null, row: null, cells: [], ...extra });
  };
  let table = 0;
  for (const [ord, block] of parsed.blocks.entries()) {
    if (block.heading.join(' / ').length > MAX_HEADER) throw new IntakeError('document heading exceeds structure limit');
    const sourceLines = block.text.split('\n');
    if (block.locator.kind === 'lines' && tableRule(sourceLines[1] ?? '') && sourceLines[0]!.length > MAX_HEADER) throw new IntakeError('document table header exceeds structure limit');
    const parent: DocumentParent = { id: deriveId('dpa', identity.sourceKey, identity.revision, ord, block.locator, sha256(block.text)), text: block.text, locator: block.locator, heading: [...block.heading] };
    parents.push(parent);
    if (block.text.includes('\uFFFD')) { unavailable.push({ parent: parent.id, reason: 'incomplete_text' }); continue; }
    const lines = block.text.split('\n'), headers = pipeCells(lines[0] ?? '');
    if (block.locator.kind === 'lines' && tableRule(lines[1] ?? '')) {
      table++;
      const names = headers?.map((c) => c.text) ?? [];
      const rows = lines.map(pipeCells);
      if (!names.length || names.length > MAX_COLUMNS || names.some((n) => !n) || new Set(names.map((n) => n.toLowerCase())).size !== names.length || rows.slice(2).some((r) => !r || r.length !== names.length)) {
        unavailable.push({ parent: parent.id, reason: 'ambiguous_table' }); continue;
      }
      let offset = lines[0]!.length + lines[1]!.length + 2;
      for (let i = 2; i < lines.length; i++) {
        const values = rows[i]!, line = lines[i]!, start = offset; offset += line.length + 1;
        // A repeated header is context, never a business observation. Physical row numbers remain unchanged.
        if (values.every((v, j) => v.text === names[j]) || tableRule(line)) continue;
        const locator: Locator = { kind: 'lines', start: block.locator.start + i, end: block.locator.start + i };
        const headerLocator: Locator = { kind: 'lines', start: block.locator.start, end: block.locator.start };
        const metadata = context(names, values.map((v) => v.text));
        add(parent, start, start + line.length, locator, { kind: 'row', table, row: i + 1, cells: values.map((v, j) => ({ column: j + 1, header: names[j]!, headerLocator, start: start + v.start, end: start + v.end, text: v.text, missing: !v.text, ...metadata })) });
      }
    } else if (csvRows && block.locator.kind === 'range') {
      const y = Number(/^A(\d+):/.exec(block.locator.range)?.[1]), values = csvRows[y - 1], names = csvRows[0]!;
      if (!values) throw new IntakeError('csv row binding is invalid');
      const pieces = values.flatMap((v, i) => v.trim() ? [{ label: names[i]!.trim(), value: v.trim(), column: i + 1 }] : []);
      if (pieces.map((p) => `${p.label}: ${p.value}`).join(' | ') !== block.text) throw new IntakeError('csv row binding is invalid');
      let offset = 0;
      const metadata = context(names, values.map((v) => v.trim()));
      const cells = pieces.map((p): DocumentCell => {
        const start = offset + p.label.length + 2, end = start + p.value.length; offset = end + 3;
        return { column: p.column, header: p.label, headerLocator: { kind: 'range', tab: block.locator.kind === 'range' ? block.locator.tab : '', range: `${column(p.column - 1)}1:${column(p.column - 1)}1` }, start, end, text: p.value, missing: false, ...metadata };
      });
      add(parent, 0, block.text.length, block.locator, { kind: 'row', table: 1, row: y, cells });
    } else {
      if (block.locator.kind === 'range' || (block.locator.kind === 'section' && block.locator.rows)) unavailable.push({ parent: parent.id, reason: 'cell_coordinates_unavailable' });
      let cursor = 0;
      for (const part of chunkBlocks([block], identity)) {
        const start = block.text.indexOf(part.text, cursor);
        if (start < 0) throw new IntakeError('document span binding is invalid');
        add(parent, start, start + part.text.length, part.locator); cursor = start + part.text.length;
      }
    }
  }
  const result = { schemaVersion: DOCUMENT_FORMAT as typeof DOCUMENT_FORMAT, identity: { ...identity }, contentDigest: contentDigest(content.body), parser: parsed.parser ?? null, parents, spans,
    current: chunkBlocks(parsed.blocks, identity), warnings: [...new Set([...parsed.warnings, ...unavailable.map((u) => `structured_${u.reason}`)])].sort(), heldPages: (parsed.held ?? []).map(({ text: _text, ...p }) => p), unavailable };
  return { ...result, digest: digestOf(result) };
}

export function assertDocument(document: StructuredDocument): void {
  const { digest, ...body } = document;
  if (document.schemaVersion !== DOCUMENT_FORMAT || digestOf(body) !== digest || identitySchema(document.identity).length) throw new IntakeError('document receipt is invalid');
}
/** Existing chunking is the default everywhere. Row chunks are an explicit experiment using the same index and ranking. */
export function documentChunks(document: StructuredDocument, mode: 'current' | 'rows'): Chunk[] {
  assertDocument(document);
  if (mode === 'current') return document.current;
  return document.spans.map((s, ord) => ({ id: deriveId('chk', DOCUMENT_FORMAT, document.digest, s.id), ord, text: s.text, heading: [...s.heading, ...new Set(s.cells.map((c) => c.header))], locator: s.locator, digest: sha256(s.text) }));
}
export type CellReference = { documentDigest: string; spanId: string; column: number; quote: string; entity: string | null; period: string | null; unit: string | null };
/** Checks a structured extraction against one exact cell and its same-row semantics. Adjacent-row quotes cannot satisfy it. */
export function verifyDocumentCell(document: StructuredDocument, reference: CellReference): boolean {
  assertDocument(document);
  const span = document.spans.find((s) => s.id === reference.spanId), cell = span?.cells.find((c) => c.column === reference.column), parent = document.parents.find((p) => p.id === span?.parent);
  return reference.documentDigest === document.digest && !!span && !!cell && !!parent && !cell.missing && !!cell.text && parent.text.slice(cell.start, cell.end) === reference.quote && cell.text === reference.quote
    && cell.entity === reference.entity && cell.period === reference.period && cell.unit === reference.unit;
}

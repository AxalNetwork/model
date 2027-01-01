import { compileSchema } from '#shared';
import { assertDocument, canonicalJson, digestOf, documentChunks, type DocumentSpan, type Locator, type StructuredDocument } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { find, STRATEGIES } from './find.ts';
import { looksLikeInstruction } from './text.ts';
import type { EvidenceStore, Filter } from './store.ts';

export type SpanKey = { documentDigest: string; spanId: string };
export type DocumentContextRequest = {
  question: string; project: string; mode: 'rows' | 'parents'; maxChars: number; maxTokens: number; limit: number;
  /** Source-reviewed contradiction/correction groups. Every member is required if any is selected. */
  relationships: SpanKey[][];
  /** Explicit critical evidence, e.g. both versions of a reviewed conflict. */ required: SpanKey[];
};
const keyShape = { type: 'object', additionalProperties: false, required: ['documentDigest', 'spanId'], properties: { documentDigest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, spanId: { type: 'string', minLength: 1, maxLength: 200 } } };
const shape = compileSchema({ type: 'object', additionalProperties: false, required: ['question', 'project', 'mode', 'maxChars', 'maxTokens', 'limit', 'relationships', 'required'], properties: {
  question: { type: 'string', minLength: 1, maxLength: 2000 }, project: { type: 'string', minLength: 1, maxLength: 200 }, mode: { enum: ['rows', 'parents'] },
  maxChars: { type: 'integer', minimum: 1, maximum: 24000 }, limit: { type: 'integer', minimum: 1, maximum: 20 },
  maxTokens: { type: 'integer', minimum: 1, maximum: 24000 },
  relationships: { type: 'array', maxItems: 64, items: { type: 'array', minItems: 2, maxItems: 8, uniqueItems: true, items: keyShape } },
  required: { type: 'array', maxItems: 64, uniqueItems: true, items: keyShape },
} });
export type ContextFragment = { key: SpanKey; chunkId: string; sourceKey: string; revision: string; contentDigest: string; documentState: StructuredDocument['identity']['effectiveState']; supersedes: string | null; warnings: string[]; evidence: DocumentSpan };
export type ContextTokenBudget = { limit: number; used: number | null; method: 'tokenizer' | 'utf8_byte_upper_bound'; tokenizer: string | null };
export type DocumentContext = { schemaVersion: 'document-context/1'; status: 'ready' | 'withheld'; reason: 'complete' | 'no_verified_evidence' | 'critical_evidence_unavailable' | 'budget_exceeded' | 'evidence_changed'; fragments: ContextFragment[]; chars: number; tokenBudget: ContextTokenBudget; digest: string; qualifies: false };
export type ContextTokenizer = { id: string; count: (serializedFragments: string) => number };
export type CellSelection = { header: string; entity: string; period: string | null; unit: string | null };
const selectionShape = compileSchema({ type: 'object', additionalProperties: false, required: ['header', 'entity', 'period', 'unit'], properties: {
  header: { type: 'string', minLength: 1, maxLength: 200 }, entity: { type: 'string', minLength: 1, maxLength: 200 }, period: { type: ['string', 'null'], maxLength: 200 }, unit: { type: ['string', 'null'], maxLength: 200 },
} });
const keyOf = (k: SpanKey) => `${k.documentDigest}/${k.spanId}`;

/** Experimental context selection over EvidenceStore/find. It neither writes the store nor changes default ranking or answer release. */
export async function assembleDocumentContext(request: DocumentContextRequest, options: { store: EvidenceStore; documents: StructuredDocument[]; fresh: () => Filter; tokenizer?: ContextTokenizer }): Promise<DocumentContext> {
  if (shape(request).length) throw new RetrievalError('document context request is invalid');
  const spanCount = options.documents.reduce((n, d) => n + d.spans.length, 0);
  const textChars = options.documents.reduce((n, d) => n + d.parents.reduce((size, p) => size + p.text.length, 0), 0);
  if (options.documents.length > 32 || spanCount > 20_000 || textChars > 2_000_000) throw new RetrievalError('document context input exceeds structure limit');
  if (options.tokenizer && !/^[a-zA-Z0-9._/-]{1,200}$/.test(options.tokenizer.id)) throw new RetrievalError('document context tokenizer is invalid');
  const first = options.fresh(), principal = digestOf(first.reader);
  if (!first.reader.scopes.includes(request.project)) throw new RetrievalError('document context is outside caller scope');
  const fresh = () => {
    const f = options.fresh();
    if (digestOf(f.reader) !== principal) throw new RetrievalError('document context caller changed');
    return { ...f, reader: { ...f.reader, scopes: [request.project] } };
  };
  const result = (reason: DocumentContext['reason'], fragments: ContextFragment[] = [], used: number | null = null): DocumentContext => {
    const tokenBudget: ContextTokenBudget = { limit: request.maxTokens, used, method: options.tokenizer ? 'tokenizer' : 'utf8_byte_upper_bound', tokenizer: options.tokenizer?.id ?? null };
    const body = { schemaVersion: 'document-context/1' as const, status: reason === 'complete' ? 'ready' as const : 'withheld' as const, reason, fragments, chars: canonicalJson(fragments).length, tokenBudget, qualifies: false as const };
    return { ...body, digest: digestOf(body) };
  };
  const known = new Map<string, { document: StructuredDocument; span: DocumentSpan; chunkId: string }>();
  const byChunk = new Map<string, string>();
  for (const input of options.documents) {
    const document = structuredClone(input);
    assertDocument(document);
    if (document.identity.project !== request.project) continue;
    const chunks = documentChunks(document, 'rows');
    for (const [i, span] of document.spans.entries()) {
      const key = keyOf({ documentDigest: document.digest, spanId: span.id });
      if (known.has(key)) throw new RetrievalError('duplicate document context binding');
      known.set(key, { document, span, chunkId: chunks[i]!.id }); byChunk.set(chunks[i]!.id, key);
    }
  }
  const live = (key: string, f: Filter): ContextFragment | null => {
    const entry = known.get(key);
    if (!entry) return null;
    const { document, span, chunkId } = entry, hit = options.store.recheck(chunkId, f);
    if (!hit || hit.lane !== 'research' || hit.sourceId !== document.identity.sourceKey || hit.rightsKey !== document.identity.sourceKey || hit.revision !== document.identity.revision || hit.fileDigest !== document.contentDigest || hit.text !== span.text || canonicalJson(hit.locator) !== canonicalJson(span.locator)) return null;
    const expected = [...span.heading, ...new Set(span.cells.map((c) => c.header))];
    if (canonicalJson(hit.heading) !== canonicalJson(expected) || looksLikeInstruction(span.text) || looksLikeInstruction(expected.join('\n'))) return null;
    return { key: { documentDigest: document.digest, spanId: span.id }, chunkId, sourceKey: hit.sourceId, revision: hit.revision, contentDigest: hit.fileDigest, documentState: document.identity.effectiveState, supersedes: document.identity.supersedes, warnings: document.warnings, evidence: span };
  };
  // Limit candidates before expansion. Every expanded child is independently rechecked, including rights, revision and visibility parser.
  const found = await find(request.question, fresh(), { store: options.store, strategy: STRATEGIES.words }, request.limit);
  const selected = new Set<string>();
  for (const candidate of found.candidates) {
    const key = byChunk.get(candidate.hit.chunkId);
    if (!key || !live(key, fresh())) continue;
    selected.add(key);
    const entry = known.get(key)!;
    if (request.mode === 'parents' && entry.span.kind === 'text') for (const [other, e] of known) if (e.document.digest === entry.document.digest && e.span.parent === entry.span.parent) selected.add(other);
  }
  if (!selected.size) return result(request.required.length ? 'critical_evidence_unavailable' : 'no_verified_evidence');
  for (const key of request.required) selected.add(keyOf(key));
  // Connected groups are closed to a fixpoint, so overlapping correction groups cannot hide their last member.
  for (let changed = true; changed;) {
    changed = false;
    for (const group of request.relationships) if (group.some((k) => selected.has(keyOf(k)))) for (const k of group) if (!selected.has(keyOf(k))) { selected.add(keyOf(k)); changed = true; }
  }
  const fragments: ContextFragment[] = [];
  for (const key of selected) {
    const fragment = live(key, fresh());
    if (!fragment) return result('critical_evidence_unavailable');
    fragments.push(fragment);
  }
  // Whole fragments and mandatory companions either fit together or yield no released text. No character/token truncation can drop negation.
  const serialized = canonicalJson(fragments);
  let tokenCount: number;
  try { tokenCount = options.tokenizer ? options.tokenizer.count(serialized) : Buffer.byteLength(serialized, 'utf8'); } catch { throw new RetrievalError('document context tokenizer is unavailable'); }
  if (!Number.isSafeInteger(tokenCount) || tokenCount < 1) throw new RetrievalError('document context tokenizer returned an invalid count');
  if (serialized.length > request.maxChars || tokenCount > request.maxTokens) return result('budget_exceeded');
  const last = fresh();
  if (selected.size !== fragments.length || [...selected].some((key) => !live(key, last))) return result('evidence_changed');
  return result('complete', fragments, tokenCount);
}

/** An explicit extraction contract, independent of natural-language wording. Every matching revision remains visible. This does no arithmetic. */
export function extractContextCells(context: DocumentContext, selection: CellSelection): { status: 'matched' | 'conflict' | 'unavailable'; values: { text: string; sourceKey: string; revision: string; documentState: ContextFragment['documentState']; reference: SpanKey & { column: number; start: number; end: number; locator?: Locator } }[] } {
  const { digest, ...body } = context;
  if (selectionShape(selection).length || digestOf(body) !== digest || context.schemaVersion !== 'document-context/1') throw new RetrievalError('document extraction request is invalid');
  if (context.status !== 'ready') return { status: 'unavailable', values: [] };
  const values = context.fragments.flatMap((f) => f.evidence.cells.flatMap((c) => {
    if (c.missing || !c.text || c.header !== selection.header || c.entity !== selection.entity || c.period !== selection.period || c.unit !== selection.unit) return [];
    if (f.evidence.text.slice(c.start - f.evidence.start, c.end - f.evidence.start) !== c.text) throw new RetrievalError('document cell span changed');
    return [{ text: c.text, sourceKey: f.sourceKey, revision: f.revision, documentState: f.documentState, reference: { ...f.key, column: c.column, start: c.start, end: c.end, ...(c.locator ? { locator: c.locator } : {}) } }];
  }));
  return { status: !values.length ? 'unavailable' : new Set(values.map((v) => v.text)).size > 1 ? 'conflict' : 'matched', values };
}

/** Public synthetic development replay. No model, network, private research or qualification. */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { canonicalJson, deriveId, digestOf, documentChunks, segmentDocument, sha256, type Chunk, type DocumentIdentity, type StructuredDocument } from '../../intake/index.ts';
import { assembleDocumentContext, extractContextCells, type CellSelection, type SpanKey } from '../document-context.ts';
import { find, STRATEGIES } from '../find.ts';
import { EvidenceStore, type Filter, type Hit } from '../store.ts';
import { decide, PURPOSE } from './corpus.ts';

type Golden = { sourceKey: string; revision: string; quote: string };
type Query = { id: string; question: string; expected: Golden[]; selection: CellSelection | null; noAnswer: boolean; expectedValues: string[] | null };
type Pack = { documents: (DocumentIdentity & { file: string; mimeType: string })[]; queries: Query[]; relationships: Golden[][] };
const root = new URL('../../../fixtures/intake/long-documents/', import.meta.url);
export const pack = JSON.parse(readFileSync(new URL('pack.json', root), 'utf8')) as Pack;
export const NOW = '2026-01-20T00:00:00Z';
const reader = { principal: 'synthetic-reviewer', purpose: PURPOSE, scopes: ['venture-test'], lanes: ['research' as const] };
const filter = (): Filter => ({ reader, now: NOW, ledger: [] });
export function longDocuments(): StructuredDocument[] {
  return pack.documents.map(({ file, mimeType, ...identity }) => segmentDocument({ body: readFileSync(new URL(file, root)), mimeType, revision: identity.revision, trashed: false }, identity));
}
const relevant = (hit: Hit, g: Golden) => hit.sourceId === g.sourceKey && hit.revision === g.revision && hit.text.includes(g.quote);
const covered = (hits: Hit[], expected: Golden[]) => expected.filter((g) => hits.some((h) => relevant(h, g))).length;
const pct = (numerator: number, denominator: number) => ({ numerator, denominator, value: denominator ? numerator / denominator : null });
const p95 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? null;
function fixedChunks(d: StructuredDocument): Chunk[] {
  return d.parents.flatMap((p) => Array.from({ length: Math.ceil(p.text.length / 1200) }, (_, i) => {
    const text = p.text.slice(i * 1200, (i + 1) * 1200);
    return { id: deriveId('fixed', d.digest, p.id, i), ord: i, text, heading: [], locator: p.locator, digest: sha256(text) };
  }));
}
const bind = (documents: StructuredDocument[], golden: Golden): SpanKey => {
  const d = documents.find((d) => d.identity.sourceKey === golden.sourceKey && d.identity.revision === golden.revision), span = d?.spans.find((s) => s.text.includes(golden.quote));
  if (!d || !span) throw new Error('frozen relationship does not bind to a span');
  return { documentDigest: d.digest, spanId: span.id };
};

export async function replayLongDocuments(repeats = 3, measuredAt = NOW) {
  if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('invalid benchmark repeats');
  const documents = longDocuments(), relationships = pack.relationships.map((group) => group.map((g) => bind(documents, g)));
  const inputDigest = digestOf({ pack, documents: documents.map((d) => ({ identity: d.identity, contentDigest: d.contentDigest, digest: d.digest })) });
  const positive = pack.queries.filter((q) => !q.noAnswer), relevantTotal = positive.reduce((n, q) => n + q.expected.length, 0), cellCases = pack.queries.filter((q) => q.selection);
  const arms = [];
  for (const mode of ['fixed', 'current', 'rows', 'parents'] as const) {
    const store = new EvidenceStore(':memory:');
    try {
      let chunks = 0, recall5 = 0, recall20 = 0, precisionHits = 0, returnedHits = 0, ndcg = 0;
      let accurateCells = 0, cellSpans = 0, correctSpans = 0, falseSupport = 0, missingContradictions = 0, contextWithheld = 0;
      const retrievalMs: number[] = [], contextMs: number[] = [], cases = [], indexed: { sourceId: string; revision: string; text: string }[] = [];
      const setup = performance.now();
      for (const d of documents) {
        const parts = mode === 'fixed' ? fixedChunks(d) : documentChunks(d, mode === 'current' ? 'current' : 'rows'); chunks += parts.length;
        indexed.push(...parts.map((p) => ({ sourceId: d.identity.sourceKey, revision: d.identity.revision, text: p.text })));
        store.putDecisions(decide(d.identity.sourceKey, d.identity.revision));
        store.putSource({ sourceId: d.identity.sourceKey, rightsKey: d.identity.sourceKey, lane: 'research', scope: d.identity.project, revision: d.identity.revision, contentDigest: d.contentDigest, title: 'Synthetic diligence pack', reliability: 70, observedAt: NOW, chunks: parts }, { purpose: PURPOSE, now: NOW, ledger: [] });
      }
      const indexingMs = performance.now() - setup;
      for (const q of pack.queries) {
        let hits: Hit[] = [];
        for (let run = 0; run < repeats; run++) {
          const start = performance.now();
          hits = (await find(q.question, filter(), { store, strategy: STRATEGIES.words }, 20)).candidates.map((c) => c.hit);
          retrievalMs.push(performance.now() - start);
        }
        const r5 = covered(hits.slice(0, 5), q.expected), r20 = covered(hits, q.expected);
        if (!q.noAnswer) {
          recall5 += r5; recall20 += r20;
          const gains = hits.map((h) => q.expected.some((g) => relevant(h, g)) ? 1 : 0);
          const dcg = gains.reduce<number>((sum, gain, i) => sum + gain / Math.log2(i + 2), 0);
          const available = indexed.filter((h) => q.expected.some((g) => h.sourceId === g.sourceKey && h.revision === g.revision && h.text.includes(g.quote))).length;
          const ideal = Array.from({ length: Math.min(20, available) }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
          ndcg += ideal ? dcg / ideal : 0;
        }
        precisionHits += hits.slice(0, 5).filter((h) => q.expected.some((g) => relevant(h, g))).length;
        returnedHits += hits.slice(0, 5).length;
        let extraction: 'not_run' | 'correct' | 'incorrect' = 'not_run';
        if (mode === 'rows' || mode === 'parents') {
          let context;
          for (let run = 0; run < repeats; run++) {
            const start = performance.now();
            context = await assembleDocumentContext({ question: q.question, project: 'venture-test', mode, maxChars: 24000, maxTokens: 24000, limit: 5, required: [], relationships }, { store, documents, fresh: filter });
            contextMs.push(performance.now() - start);
          }
          if (context!.status !== 'ready') contextWithheld++;
          for (const fragment of context!.fragments) {
            const d = documents.find((d) => d.digest === fragment.key.documentDigest)!, span = fragment.evidence, parent = d.parents.find((p) => p.id === span.parent)!;
            cellSpans++;
            if (parent.text.slice(span.start, span.end) === span.text) correctSpans++;
          }
          if (q.selection) {
            const output = extractContextCells(context!, q.selection), actual = [...new Set(output.values.map((v) => v.text))].sort(), expected = [...new Set(q.expectedValues!)].sort();
            const correct = canonicalJson(actual) === canonicalJson(expected) && output.status === (q.noAnswer ? 'unavailable' : expected.length > 1 ? 'conflict' : 'matched');
            extraction = correct ? 'correct' : 'incorrect'; if (correct) accurateCells++;
            if (actual.some((v) => !expected.includes(v))) falseSupport++;
            if (expected.length > 1 && actual.length < expected.length) missingContradictions++;
          }
        }
        cases.push({ id: q.id, goldSpans: q.expected.length, recall5: r5, recall20: r20, extraction });
      }
      arms.push({ mode, chunks, indexBytes: store.bytes, indexingMs, retrievalP95Ms: p95(retrievalMs), retrievalSamples: retrievalMs.length, contextP95Ms: p95(contextMs), contextSamples: contextMs.length,
        recall5: pct(recall5, relevantTotal), recall20: pct(recall20, relevantTotal), precision5: pct(precisionHits, returnedHits), ndcg20: pct(ndcg, positive.length),
        cellExtraction: mode === 'fixed' || mode === 'current' ? { status: 'not_run', reason: 'baseline has no structured cell extraction contract' } : { status: 'measured', accuracy: pct(accurateCells, cellCases.length), exactSpan: pct(correctSpans, cellSpans), falseCriticalSupport: falseSupport, missingDeclaredContradictions: missingContradictions, contextWithheld }, cases });
    } finally { store.close(); }
  }
  return { schemaVersion: 'document-development-report/1', inputDigest, measuredAt, runtime: { node: process.version, platform: process.platform, arch: process.arch }, evaluator: 'deterministic lexical/span/cell replay v1', config: { ranking: 'STRATEGIES.words', repeats, replayClock: NOW, topK: [5, 20], contextChars: 24000, contextMaxTokens: 24000, tokenAccounting: 'utf8_byte_upper_bound', contextCandidates: 5 },
    documents: documents.length, queries: pack.queries.length, positiveQueries: positive.length, noAnswerQueries: pack.queries.filter((q) => q.noAnswer).length, goldSpans: relevantTotal,
    inputBytes: pack.documents.reduce((n, d) => n + readFileSync(new URL(d.file, root)).length, 0), structuredArtifactBytes: Buffer.byteLength(canonicalJson(documents)), arms,
    modelCalls: 0, semanticRerank: 'not_run_no_approved_model', independentReview: 'not_run', realDocumentMeasurements: 'not_run', qualifies: false, defaultChanged: false };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await replayLongDocuments(3, new Date().toISOString()), null, 2));

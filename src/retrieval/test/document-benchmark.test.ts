import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { digestOf, documentChunks } from '../../intake/index.ts';
import { longDocuments, pack, replayLongDocuments } from './document-benchmark.ts';

test('frozen pack binds source revisions, golden queries and explicit contradiction groups', () => {
  const documents = longDocuments();
  assert.equal(documents.length, 8);
  assert.equal(pack.queries.length, 39);
  assert.equal(new Set(pack.queries.map((q) => q.id)).size, 39);
  assert.equal(digestOf({ pack, documents: documents.map((d) => ({ identity: d.identity, contentDigest: d.contentDigest, digest: d.digest })) }), 'sha256:5ca84bf3a5ac39a728b33503428d643a9ce38bfd581a3e4936681a115f4eb277');
  for (const q of pack.queries) for (const expected of q.expected) {
    const d = documents.find((d) => d.identity.sourceKey === expected.sourceKey && d.identity.revision === expected.revision)!;
    assert.ok(d.spans.some((s) => s.text.includes(expected.quote)), q.id);
  }
  assert.ok(documents.every((d) => documentChunks(d, 'rows').every((c) => c.text.length <= 2400)));
});

test('replay reports actual retrieval denominators, no-answer cells, byte overhead and unrun model/review gates', async () => {
  const report = await replayLongDocuments(1);
  assert.deepEqual([report.queries, report.positiveQueries, report.noAnswerQueries, report.goldSpans], [39, 33, 6, 34]);
  assert.deepEqual([report.modelCalls, report.independentReview, report.qualifies, report.defaultChanged], [0, 'not_run', false, false]);
  assert.equal(report.semanticRerank, 'not_run_no_approved_model');
  assert.ok(report.structuredArtifactBytes > report.inputBytes);
  for (const arm of report.arms) {
    assert.equal(arm.retrievalSamples, 39);
    assert.equal(arm.recall20.denominator, 34);
    assert.ok(arm.ndcg20.value! >= 0 && arm.ndcg20.value! <= 1);
    assert.ok(arm.indexBytes > 0 && arm.chunks > 0);
    if (arm.cellExtraction.status === 'measured') {
      assert.deepEqual(arm.cellExtraction.accuracy, { numerator: 27, denominator: 27, value: 1 });
      assert.equal(arm.cellExtraction.falseCriticalSupport, 0);
      assert.equal(arm.cellExtraction.missingDeclaredContradictions, 0);
      assert.equal(arm.cellExtraction.exactSpan!.value, 1);
    } else assert.equal(arm.cellExtraction.status, 'not_run');
  }
  const stored = JSON.parse(readFileSync(new URL('../../../fixtures/intake/long-documents/development-report.json', import.meta.url), 'utf8'));
  assert.equal(stored.inputDigest, report.inputDigest);
  for (const arm of report.arms) {
    const old = stored.arms.find((a: { mode: string }) => a.mode === arm.mode);
    for (const field of ['recall5', 'recall20', 'precision5', 'ndcg20', 'cases'] as const) assert.deepEqual(old[field], arm[field], `${arm.mode}/${field}`);
  }
});

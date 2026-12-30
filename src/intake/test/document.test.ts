import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { assertDocument, documentChunks, segmentDocument, verifyDocumentCell, type DocumentIdentity } from '../document.ts';
import { PDF_PARSER } from '../parsers/pdf.ts';
import { bytes, pdf, say, stream } from './pdf-maker.ts';
import { writeZip } from './zip-writer.ts';
import { runIntake } from '../cli.ts';
import { ingest } from '../ingest.ts';
import { sha256 } from '../canonical.ts';
import { allowRag, AS_OF, config, keyOf, observe, tabsOf } from './synthetic.ts';

const identity: DocumentIdentity = { sourceKey: 'synthetic', revision: 'r1', project: 'p', effectiveState: 'unknown', supersedes: null };
const read = (text: string, mimeType = 'text/markdown') => segmentDocument({ body: Buffer.from(text), mimeType, revision: 'r1', trashed: false }, identity);
const HEADER = '| Entity | Period | Unit | Metric | Value |\n|---|---|---|---|---|';

test('table extraction binds exact UTF-16 cell offsets, physical row, columns, semantics and revision', () => {
  const source = `# Revenue\n\n${HEADER}\n| Aster 🚀 | 2026-Q3 | EUR thousands | Estimated sales | 0 |\n| Birch | 2026-Q3 | USD | Estimated sales | 999 |`;
  const d = read(source), first = d.spans[0]!, cell = first.cells[4]!;
  assert.deepEqual([first.locator, first.table, first.row, cell.column, cell.entity, cell.period, cell.unit, cell.text], [{ kind: 'lines', start: 5, end: 5 }, 1, 3, 5, 'Aster 🚀', '2026-Q3', 'EUR thousands', '0']);
  const reference = { documentDigest: d.digest, spanId: first.id, column: 5, quote: '0', entity: cell.entity, period: cell.period, unit: cell.unit };
  assert.ok(verifyDocumentCell(d, reference));
  for (const change of [{ quote: '999' }, { spanId: d.spans[1]!.id }, { column: 4 }, { unit: 'USD' }, { period: '2025' }, { entity: 'Birch' }, { documentDigest: 'sha256:wrong' }]) assert.equal(verifyDocumentCell(d, { ...reference, ...change }), false);
  assert.equal(d.parents[0]!.text.slice(cell.start, cell.end), '0');
  assert.deepEqual(read(source), d);
  assert.notEqual(segmentDocument({ body: Buffer.from(source), mimeType: 'text/markdown', revision: 'r2', trashed: false }, { ...identity, revision: 'r2' }).spans[0]!.id, first.id);
});

test('repeated headers are never data, malformed columns are withheld and empty differs from zero', () => {
  const d = read(`${HEADER}\n| A | 2026 | USD | cost | 0 |\n${HEADER}\n| B | 2026 | USD | cost | |`);
  assert.equal(d.spans.length, 2);
  assert.deepEqual(d.spans.map((s) => [s.row, s.cells[4]!.text, s.cells[4]!.missing]), [[3, '0', false], [6, '', true]]);
  for (const bad of [HEADER + '\n| too | few |', HEADER.replace('Metric', 'Unit') + '\n| A | B | C | D | E |', HEADER + '\n| A | B | C | D | value\\|pipe |']) {
    const held = read(bad);
    assert.deepEqual(held.unavailable.map((x) => x.reason), ['ambiguous_table']);
    assert.deepEqual(documentChunks(held, 'rows'), []);
  }
});

test('CSV source cells retain embedded separators, newlines and exact range/header addresses', () => {
  const d = read(' Entity , Period , Unit , Value \n"A | 🚀",2026,EUR,"1,000\nproposed"\nB,2026,EUR,0\n', 'text/csv');
  const span = d.spans[0]!, cell = span.cells[3]!;
  assert.equal(cell.text, '1,000\nproposed');
  assert.equal(cell.entity, 'A | 🚀');
  assert.deepEqual([span.locator, cell.headerLocator], [{ kind: 'range', tab: 'table', range: 'A2:D2' }, { kind: 'range', tab: 'table', range: 'D1:D1' }]);
  assert.ok(verifyDocumentCell(d, { documentDigest: d.digest, spanId: span.id, column: 4, quote: cell.text, entity: cell.entity, period: '2026', unit: 'EUR' }));
  assert.equal(d.spans[1]!.cells[3]!.text, '0');
  assert.throws(() => read('A,B\n"unfinished', 'text/csv'), /not closed/);
});

test('no column semantics are invented from Word, sheet or PDF flattened text', () => {
  const word = writeZip({ 'word/document.xml': '<w:document><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A | B</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>' });
  const d = segmentDocument({ body: word, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', revision: 'r1', trashed: false }, identity);
  assert.equal(d.spans[0]!.cells.length, 0);
  assert.deepEqual(d.unavailable.map((u) => u.reason), ['cell_coordinates_unavailable']);
  const sheet = segmentDocument({ body: { tabs: [{ name: 'Budget', rows: [['Entity', 'Value'], ['A', '20']] }] }, mimeType: 'application/vnd.google-apps.spreadsheet', revision: 'r1', trashed: false }, identity);
  assert.equal(sheet.spans[0]!.cells.length, 0);
  assert.equal(sheet.unavailable[0]!.reason, 'cell_coordinates_unavailable');
});

test('uncertain, scanned and missing PDF text never becomes a document span or review text', () => {
  const covered = `${say('UNVERIFIED 999')}1 g 40 690 300 30 re f`;
  const body = bytes(pdf([say('Verified 25'), covered]));
  const d = segmentDocument({ body, mimeType: 'application/pdf', revision: 'r1', trashed: false }, identity);
  assert.equal(d.parser, PDF_PARSER);
  assert.deepEqual(d.spans.map((s) => [s.text, s.page, s.locator]), [['Verified 25', 1, { kind: 'page', page: 1 }]]);
  assert.deepEqual(d.heldPages.map((h) => [h.page, h.disposition, h.reasons]), [[2, 'uncertain_visibility', ['text_painted_over']]]);
  assert.ok(!JSON.stringify(d).includes('UNVERIFIED'));
  assert.throws(() => segmentDocument({ body: bytes(pdf('')), mimeType: 'application/pdf', revision: 'r1', trashed: false }, identity), /no text layer/);
  const image = segmentDocument({ body: bytes(pdf('q 600 0 0 800 0 0 cm /X Do Q', { resources: '/XObject<</X 9 0 R>>', extra: stream(9, '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'x') })), mimeType: 'application/pdf', revision: 'r1', trashed: false }, identity);
  assert.equal(image.spans.length, 0);
  assert.equal(image.heldPages[0]!.disposition, 'image_only');
  assert.throws(() => segmentDocument({ body: Buffer.from('not a PDF'), mimeType: 'application/pdf', revision: 'r1', trashed: false }, identity), /pdf/i);
});

test('bounded prose segmentation keeps negation and does not pretend a cut row is complete', () => {
  const d = read('Not approved. ' + 'This remains a hypothetical plan. '.repeat(200));
  assert.ok(d.spans.length > 1);
  assert.ok(d.spans[0]!.text.startsWith('Not approved.'));
  for (const span of d.spans) assert.equal(d.parents[0]!.text.slice(span.start, span.end), span.text);
  const big = read(`${HEADER}\n| A | 2026 | USD | Cost | ${'x'.repeat(2500)} |`);
  assert.equal(big.spans.length, 0);
  assert.equal(big.unavailable[0]!.reason, 'oversized_row');
});

test('closed source contract and receipt integrity reject wrong identity and tampering', () => {
  const content = { body: Buffer.from('hello'), mimeType: 'text/plain', revision: 'r1', trashed: false };
  for (const change of [{ project: '' }, { revision: 'r2' }, { supersedes: 'r1' }, { extra: 'untrusted' }]) assert.throws(() => segmentDocument(content, { ...identity, ...change }), /identity/);
  assert.throws(() => segmentDocument({ ...content, trashed: true }, identity), /identity/);
  const d = read('hello'); d.spans[0]!.text = 'changed';
  assert.throws(() => assertDocument(d), /receipt/);
});

test('500 generated rows conserve cell identity and offsets across Unicode, zero and row order', () => {
  for (let seed = 0; seed < 100; seed++) {
    const rows = Array.from({ length: 5 }, (_, i) => [`Entity-${seed}-${i} 🚀`, '2026-Q3', i % 2 ? 'EUR' : 'USD', 'Estimate', String(seed * 101 + i)]);
    const text = HEADER + '\n' + rows.map((r) => '| ' + r.join(' | ') + ' |').join('\n');
    const d = read(text), reversed = read(HEADER + '\n' + [...rows].reverse().map((r) => '| ' + r.join(' | ') + ' |').join('\n'));
    assert.equal(d.spans.length, 5);
    for (const [i, span] of d.spans.entries()) {
      assert.deepEqual(span.cells.map((c) => c.text), rows[i]);
      for (const cell of span.cells) assert.equal(d.parents[0]!.text.slice(cell.start, cell.end), cell.text);
    }
    assert.deepEqual(d.spans.map((s) => s.cells.map((c) => c.text)), reversed.spans.map((s) => s.cells.map((c) => c.text)).reverse());
    assert.equal(digestOf(d), digestOf(read(text)));
  }
});

test('existing ingest explicitly opts in, reuses rights and quarantines unverified spans', async () => {
  for (const [text, status] of [[`${HEADER}\n| A | 2026 | EUR | Revenue | 0 |`, 'ingested'], [`${HEADER}\n| broken | row |`, 'quarantined']] as const) {
    const body = Buffer.from(text), decisions = allowRag(1);
    const { manifest } = runIntake(tabsOf([['A-1', 1]], [['A-1', 1]]), config({ observations: [observe(1, { contentDigest: sha256(body) })], decisions }));
    const options = { manifest, decisions, revocations: () => [], now: () => AS_OF, reader: { read: async () => ({ body, revision: 'r1', mimeType: 'text/markdown', trashed: false }) }, experimentalDocument: () => ({ project: 'p', effectiveState: 'unknown' as const, supersedes: null }) };
    const result = await ingest(options);
    assert.equal(result.outcomes[0]!.status, status);
    if (status === 'ingested') {
      assert.equal(result.sources[0]!.document!.identity.sourceKey, keyOf(1));
      assert.deepEqual(result.sources[0]!.chunks, documentChunks(result.sources[0]!.document!, 'rows'));
      const current = await ingest({ ...options, experimentalDocument: undefined } as Omit<typeof options, 'experimentalDocument'>);
      assert.ok(!current.sources[0]!.document);
      assert.notEqual(current.sources[0]!.chunks[0]!.id, result.sources[0]!.chunks[0]!.id);
    } else assert.deepEqual([result.outcomes[0]!.reason, result.sources], ['no_verified_span', []]);
    const noRights = await ingest({ ...options, decisions: [] });
    assert.equal(noRights.sources.length, 0);
  }
});

test('incomplete visible text stays unavailable to structured evidence', () => {
  const d = read('The limit is \uFFFD 5 seats.');
  assert.deepEqual(documentChunks(d, 'rows'), []);
  assert.equal(d.unavailable[0]!.reason, 'incomplete_text');
  assert.ok(d.warnings.includes('structured_incomplete_text'));
});

test('structured heading and table metadata have explicit independent work limits', () => {
  assert.throws(() => read('# ' + 'h'.repeat(401) + '\n\nBody'), /heading exceeds structure limit/);
  assert.throws(() => read('| ' + 'h'.repeat(401) + ' |\n|---|\n| value |'), /table header exceeds structure limit/);
  assert.throws(() => read('h'.repeat(401) + '\nvalue\n', 'text/csv'), /table header exceeds structure limit/);
  assert.throws(() => read(Array.from({ length: 65 }, (_, i) => `h${i}`).join(',') + '\n' + Array(65).fill('x').join(','), 'text/csv'), /table header exceeds structure limit/);
});

test('long-line child boundaries preserve complete Unicode and exact source coverage', () => {
  const text = 'a'.repeat(1199) + '🚀' + 'b'.repeat(1198) + '🪴' + 'c'.repeat(1000);
  const d = read(text);
  assert.ok(d.spans.length > 1);
  assert.ok(d.spans.every((s) => s.text.isWellFormed()));
  assert.equal(d.spans.map((s) => s.text).join(''), text);
  assert.equal(d.current.map((c) => c.text).join(''), text);
  for (const [i, span] of d.spans.entries()) {
    assert.equal(d.parents[0]!.text.slice(span.start, span.end), span.text);
    if (i) assert.equal(span.start, d.spans[i - 1]!.end);
  }
});

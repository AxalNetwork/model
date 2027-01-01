import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalJson, digestOf } from '../canonical.ts';
import { contentDigest, parseContent, type Content } from '../content.ts';
import { segmentDocument, verifyDocumentCell } from '../document.ts';
import type { Locator } from '../parsers/types.ts';
import { bytes, pdf, say } from './pdf-maker.ts';
import { writeXlsx, writeZip } from './zip-writer.ts';

const HEADER = ['Entity', 'Period', 'Unit', 'Value'];
const ROW_COUNT = 120;
const MIME = {
  sheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', word: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  csv: 'text/csv', markdown: 'text/markdown', pdf: 'application/pdf', googleSheet: 'application/vnd.google-apps.spreadsheet', googleDoc: 'application/vnd.google-apps.document',
};
type Mode = 'current' | 'structured';
type ByCell = { entity: string; value: string; locator?: Locator };
type Gold = { needle: string; locator: Locator | null; cell?: ByCell };
type Fixture = { key: string; content: Content; gold: Gold[] };
const fixture = (key: string, mimeType: string, body: Content['body'], gold: Gold[]): Fixture => ({ key, content: { revision: 'r1', mimeType, body, trashed: false }, gold });
const numberOf = (i: number) => i * 17 + 401;
const tab = (name: string, range: string): Locator => ({ kind: 'range', tab: name, range });
const row = (i: number): Locator => ({ kind: 'section', heading: '', start: i, end: i, rows: { from: { table: 1, row: i }, to: { table: 1, row: i } } });
const page = (i: number): Locator => ({ kind: 'page', page: i });
const lines = (i: number): Locator => ({ kind: 'lines', start: i, end: i });

function fixtures(): Fixture[] {
  const rows = (name: string) => Array.from({ length: ROW_COUNT }, (_, i) => [`${name}-${i + 1}-group`, '2027-Q1', 'USD', String(numberOf(i))]);
  const tableGold = (body: string[][], locate: (i: number) => Locator, address?: (i: number) => Locator): Gold[] => body.map(([entity, , , value], i) => ({
    needle: entity!, locator: locate(i + 2), cell: { entity: entity!, value: value!, ...(address ? { locator: address(i + 2) } : {}) },
  }));
  const csv = rows('Budget'), shares = rows('Holder'), memo = rows('Memo'), googleSheet = rows('Forecast'), googleDoc = rows('Plan');
  const word = [HEADER, ...memo].map((r, i) => `<w:tr>${i ? '' : '<w:trPr><w:tblHeader/></w:trPr>'}${r.map((v) => `<w:tc><w:p><w:r><w:t>${v}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('');
  const gdoc = [HEADER, ...googleDoc].map((r, i) => ({ tableRowStyle: { tableHeader: i === 0 }, tableCells: r.map((v) => ({ content: [{ paragraph: { elements: [{ textRun: { content: v } }] } }] })) }));
  const transcript = Array.from({ length: ROW_COUNT }, (_, i) => `Speaker ${i + 1}: Clause-${i + 1}-record remains a proposal and is not approved.`);
  const pageText = Array.from({ length: 32 }, (_, i) => `Contract exhibit-${i + 1}-record lists a limit of ${numberOf(i)} seats.`);
  const hidden = 'Unverified outdated binding limit of 987654321 seats.';
  const encodedPdf = bytes(pdf([...pageText.map((value) => say(value)), `${say(hidden)}1 g 40 690 550 30 re f`]));
  const formula = writeZip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="Calc" r:id="r0"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r0" Target="worksheets/sheet.xml"/></Relationships>', 'xl/worksheets/sheet.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Value</t></is></c></row><row r="2"><c r="A2"><f>1+2</f><v>987654321</v></c></row></sheetData></worksheet>' });
  return [
    fixture('budget', MIME.csv, Buffer.from([HEADER, ...csv].map((r) => r.join(',')).join('\n')), tableGold(csv, (i) => tab('table', `A${i}:D${i}`))),
    fixture('cap-table', MIME.sheet, writeXlsx([{ name: 'Capital', rows: [HEADER, ...shares] }]), tableGold(shares, (i) => tab('Capital', `A${i}:D${i}`), (i) => tab('Capital', `D${i}:D${i}`))),
    fixture('investment-memo', MIME.word, writeZip({ 'word/document.xml': `<w:document><w:body><w:tbl>${word}</w:tbl></w:body></w:document>` }), tableGold(memo, row, row)),
    fixture('forecast-sheet', MIME.googleSheet, { tabs: [{ name: 'Forecast', rows: [HEADER, ...googleSheet] }] }, tableGold(googleSheet, (i) => tab('Forecast', `A${i}:D${i}`), (i) => tab('Forecast', `D${i}:D${i}`))),
    fixture('business-plan', MIME.googleDoc, { body: { content: [{ table: { tableRows: gdoc } }] } }, tableGold(googleDoc, row, row)),
    fixture('diligence-transcript', MIME.markdown, Buffer.from(transcript.join('\n\n')), transcript.map((needle, i) => ({ needle, locator: lines(i * 2 + 1) }))),
    fixture('contract-exhibits', MIME.pdf, encodedPdf, [...pageText.map((needle, i) => ({ needle, locator: page(i + 1) })), { needle: hidden, locator: null }]),
    fixture('unverified-formula', MIME.sheet, formula, [{ needle: '987654321', locator: null }]),
  ];
}

const fraction = (numerator: number, denominator: number) => ({ numerator, denominator });
export function measure(mode: Mode) {
  const samples = fixtures(), p95: number[] = [];
  let inputBytes = 0, outputBytes = 0, predicted = 0, recovered = 0, exact = 0, eligible = 0, falseSupport = 0, cellEligible = 0, boundCells = 0;
  const extracted = samples.map((sample) => {
    const source = sample.content;
    inputBytes += source.body instanceof Uint8Array ? source.body.byteLength : Buffer.byteLength(canonicalJson(source.body));
    const start = performance.now();
    const document = mode === 'structured' ? segmentDocument(source, { sourceKey: sample.key, project: 'synthetic', revision: source.revision, supersedes: null, effectiveState: 'unknown' }) : null;
    const passages = document?.spans ?? parseContent(source).blocks;
    p95.push(performance.now() - start);
    outputBytes += Buffer.byteLength(canonicalJson(document ?? passages));
    return { sample, document, passages };
  });
  const peakRssKiB = process.resourceUsage().maxRSS;
  for (const { sample, document, passages } of extracted) {
    for (const want of sample.gold) {
      const hits = passages.filter((s) => s.text.includes(want.needle));
      predicted += hits.length;
      if (!want.locator) { falseSupport += hits.length; continue; }
      eligible++;
      if (hits.length) recovered++;
      if (hits.length === 1 && digestOf(hits[0]!.locator) === digestOf(want.locator)) exact++;
      if (!want.cell) continue;
      cellEligible++;
      if (!document || hits.length !== 1) continue;
      const span = document.spans.find((s) => s === hits[0]), cell = span?.cells.find((c) => c.header === 'Value');
      if (!span || !cell) continue;
      if (verifyDocumentCell(document, { documentDigest: document.digest, spanId: span.id, column: 4, quote: want.cell.value, entity: want.cell.entity, period: '2027-Q1', unit: 'USD', ...(want.cell.locator ? { locator: want.cell.locator } : {}) })) boundCells++;
    }
  }
  p95.sort((a, b) => a - b);
  return {
    mode, inputs: samples.length, inputBytes, outputBytes, fixtureDigest: digestOf(samples.map((f) => [f.key, contentDigest(f.content.body), f.gold])),
    precision: fraction(recovered, predicted), completeness: fraction(recovered, eligible), citationAccuracy: fraction(exact, eligible),
    falseSupport, cells: mode === 'structured' ? fraction(boundCells, cellEligible) : 'not_run_no_cell_contract',
    processingMs: Math.round(p95.reduce((a, b) => a + b, 0) * 100) / 100, p95Ms: Math.round(p95[Math.ceil(p95.length * 0.95) - 1]! * 100) / 100,
    peakRssKiB, qualification: 'synthetic_development_only',
  };
}

if (import.meta.main) {
  const [mode] = process.argv.slice(2);
  if (mode === 'current' || mode === 'structured') console.log(JSON.stringify(measure(mode)));
  else if (mode === undefined) {
    const here = fileURLToPath(import.meta.url), offline = fileURLToPath(new URL('../../../test/support/offline.ts', import.meta.url));
    const runs = ['current', 'structured'].map((arm) => JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', offline, here, arm], { encoding: 'utf8', timeout: 45_000 })));
    console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, runs }, null, 2));
  } else process.exitCode = 2;
}

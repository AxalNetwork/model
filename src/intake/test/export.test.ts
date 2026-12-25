import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GDOC } from '../content.ts';
import { openExport } from '../export.ts';
import { linksOf } from '../links.ts';
import { ROOT, url } from './synthetic.ts';
import { writeZip } from './zip-writer.ts';

const entry = (over: object = {}) => ({ file: 'a.md', locator: url(1), revision: 'r1', mimeType: 'text/markdown', parents: [ROOT], isShortcut: false, trashed: false, ...over });
function folder(files: object[], over: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'export-')); writeFileSync(join(dir, 'a.md'), 'text');
  writeFileSync(join(dir, 'export.json'), JSON.stringify({ schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files, ...over }));
  return dir;
}

test('an export stands in for Drive, and a removed file is listed without being read', async () => {
  const e = openExport(folder([entry(), entry({ locator: url(2), file: 'gone.md', trashed: true })]));
  assert.deepEqual(e.observations.map((o) => [o.trashed, typeof o.contentDigest]), [[false, 'string'], [true, 'undefined']]);
  await assert.rejects(e.reader.read({ locator: 'drive:SYNTHETIC-file-9' } as never), /no reader/);
});

test('nothing outside the folder, and nothing but regular files, is opened', () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'other-')), 's.md'); writeFileSync(outside, 'secret');
  const dir = folder([entry({ file: 'link.md' })]); symlinkSync(outside, join(dir, 'link.md'));
  assert.throws(() => openExport(dir), /leaves the folder/);
  // Even when the way back in ends at a file of the export.
  const named = folder([]); writeFileSync(join(named, 'export.json'), JSON.stringify({ schemaVersion: 'intake-export/1', capturedAt: '2026-01-14T00:00:00Z', files: [entry({ file: `../${named.split('/').at(-1)}/a.md` })] }));
  assert.throws(() => openExport(named), /leaves the folder/);
  const pipe = folder([entry({ file: 'pipe' })]); execFileSync('mkfifo', [join(pipe, 'pipe')]);
  assert.throws(() => openExport(pipe), /not a regular file/);
});

test('an index of another version, with a repeated source or an incomplete entry is refused', () => {
  assert.throws(() => openExport(folder([entry()], { schemaVersion: 'intake-export/2' })), /unknown index version/);
  assert.throws(() => openExport(folder([entry(), entry({ locator: `${url(1)}?usp=sharing` })])), /listed twice/);
  for (const over of [{ revision: '' }, { parents: 'x' }, { trashed: undefined }, { locator: 'nowhere' }]) assert.throws(() => openExport(folder([entry(over)])), /incomplete/);
});

test('links are found in text, in a Google document and in a Word file, each in one spelling', () => {
  const c = (body: Uint8Array | object, mimeType: string) => ({ revision: 'r', trashed: false, mimeType, body }), block = (text: string) => ({ blocks: [{ text, heading: [], locator: { kind: 'lines' as const, start: 1, end: 1 } }], warnings: [] });
  assert.deepEqual(linksOf(c(new Uint8Array(), 'text/markdown'), block(`See (https://arxiv.org/abs/2401.00001v2), and ${url(3)}.`)), ['arxiv:2401.00001', 'drive:SYNTHETIC-file-3']);
  assert.deepEqual(linksOf(c({ body: [{ textRun: { textStyle: { link: { url: url(4) } } } }, { richLink: { richLinkProperties: { uri: url(4) } } }] }, GDOC), block('no link here')), ['drive:SYNTHETIC-file-4']);
  const rels = `<Relationships><Relationship Id="a" Target="${url(5)}?a=1&amp;b=2" TargetMode="External"/><Relationship Id="b" Target="https://internal.example/styles.xml"/></Relationships>`;
  assert.deepEqual(linksOf(c(new Uint8Array(writeZip({ 'word/_rels/document.xml.rels': rels })), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), block('none')), ['drive:SYNTHETIC-file-5']);
});

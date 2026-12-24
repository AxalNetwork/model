import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runIntake } from '../cli.ts';
import { parseXml } from '../xml.ts';
import { readXlsx } from '../xlsx.ts';
import { readZip } from '../zip.ts';
import { config, tabsOf } from './synthetic.ts';
import { writeXlsx, writeZip } from './zip-writer.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = (n: string) => JSON.parse(readFileSync(join(root, 'fixtures/intake/basic', n), 'utf8'));
const tmp = () => mkdtempSync(join(tmpdir(), 'intake-test-'));

test('the frozen synthetic register reconciles to the frozen summary', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(runIntake(fixture('register.json').tabs, fixture('config.json')).summary)), fixture('expected-summary.json'));
});

test('XLSX cells survive, including gaps, and the result matches the same rows given as JSON', () => {
  const tabs = tabsOf([['A-1', 1], ['A & <2>', 2]], [['A-1', 1]]);
  assert.deepEqual(runIntake(readXlsx(writeXlsx(tabs)), config()).summary, runIntake(tabs, config()).summary);
  const gap = readXlsx(writeXlsx([{ name: 'g', rows: [['a', '', 'c'], [], ['', 'z']] }]))[0]!;
  assert.deepEqual(gap.rows, [['a', '', 'c'], [], ['', 'z']]);
});

test('XLSX error cells and formulas without a value are refused, not guessed', () => {
  const book = (cell: string) => writeZip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="s" r:id="r0"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r0" Target="worksheets/s.xml"/></Relationships>', 'xl/worksheets/s.xml': `<worksheet><sheetData><row r="1">${cell}</row></sheetData></worksheet>` });
  assert.throws(() => readXlsx(book('<c r="A1" t="e"><v>#REF!</v></c>')), /error value/);
  assert.throws(() => readXlsx(book('<c r="A1"><f>A2</f></c>')), /cached/);
  assert.throws(() => readXlsx(book('<c r="A1" t="s"><v>9</v></c>')), /shared string/);
});

test('damaged, oversized and entity-bearing files are refused', () => {
  const z = writeZip({ a: 'hello hello hello' });
  const flipped = Buffer.from(z); flipped[14]! ^= 0xff; flipped[z.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 16]! ^= 0xff;
  assert.throws(() => readZip(flipped, () => true));
  assert.throws(() => readZip(z.subarray(0, 40), () => true));
  assert.throws(() => readZip(z, () => true, { maxEntries: 9, maxEntryBytes: 5, maxTotalBytes: 99 }), /too large/);
  assert.throws(() => parseXml('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'), /document types/);
  assert.throws(() => parseXml('<a>&x;</a>'), /unknown entity/);
  for (const bad of ['<a>', '<a></b>', '<a/><b/>', '', '<a b=1/>']) assert.throws(() => parseXml(bad), Error, bad);
});

const cli = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src/intake/cli.ts'), ...args], { encoding: 'utf8' });

test('the command writes private files outside Git with owner-only access, and prints no record', () => {
  const dir = tmp(), reg = join(root, 'fixtures/intake/basic/register.json'), cfg = join(root, 'fixtures/intake/basic/config.json');
  const ok = cli('reconcile', '--register', reg, '--config', cfg, '--private-out', join(dir, 'out'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!/SYNTHETIC|SYN-/.test(ok.stdout));
  assert.equal(statSync(join(dir, 'out/manifest.json')).mode & 0o777, 0o600);
  const inside = cli('reconcile', '--register', reg, '--config', cfg, '--private-out', join(root, 'private-out-test'));
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /outside every Git checkout/);
  assert.ok(!existsSync(join(root, 'private-out-test')));
});

test('a syntax error in private input is not quoted back', () => {
  const p = join(tmp(), 'r.json');
  writeFileSync(p, 'PRIVATE-TITLE');
  const r = cli('count', '--register', p, '--config', p);
  assert.equal(r.status, 1);
  assert.ok(!`${r.stdout}${r.stderr}`.includes('PRIVATE'));
});

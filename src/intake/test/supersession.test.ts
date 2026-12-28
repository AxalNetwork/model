import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runIntake } from '../cli.ts';
import { privateFolder } from './private-folder.ts';
import { allowRag, config, keyOf, observe, tabsOf, type Row } from './synthetic.ts';

const old = (id: string, n: number | string, by: string): Row => [id, n, 'r1', 'superseded', by];
/** Every file is observed and allowed, so that only the register decides. */
const run = (resources: Row[], evidence: Row[] = resources.filter((r) => r[3] !== 'superseded')) => {
  const files = [...new Set(resources.map((r) => r[1]))].filter((n) => n !== '');
  return runIntake(tabsOf(resources, evidence), config({ observations: files.map((n) => observe(n)), decisions: files.flatMap(allowRag) }));
};
const found = (r: ReturnType<typeof run>) => r.succession.map((i) => [i.row.row, i.reason, i.successor?.row ?? null]);
const served = (r: ReturnType<typeof run>) => r.manifest.entries.map((e) => e.entryId).sort();

test('a replaced document leads to the one that counts today, also over several steps', () => {
  const r = run([old('A-1', 1, 'A-2'), old('A-2', 2, 'A-3'), ['A-3', 3]]);
  assert.deepEqual([served(r), found(r)], [['A-3'], []]);
  // The same id with a newer row is the usual way to write a new version down.
  const same = run([old('A-1', 1, 'A-1'), ['A-1', 2]]);
  assert.deepEqual([served(same), found(same)], [['A-1'], []]);
});

test('a successor that is missing, unclear, in a circle or not approved is reported', () => {
  const r = run([old('A-1', 1, 'A-9'), old('A-2', 2, 'a-3'), ['A-3', 3], old('A-4', 4, ''), old('A-5', 5, 'A-6'), old('A-6', 6, 'A-5'), old('A-7', 7, 'A-7'), old('A-8', 8, 'B-1'), ['B-1', 9], ['B-1', 10]]);
  assert.deepEqual(found(r), [[2, 'successor_missing', null], [3, 'successor_missing', null], [5, 'successor_not_named', null], [6, 'succession_loop', null], [7, 'succession_loop', null], [8, 'succession_loop', null], [9, 'successor_ambiguous', null]]);
  const two = run([old('A-1', 1, 'A-2'), old('A-2', 2, 'A-3'), old('A-2', 3, 'A-3'), ['A-3', 4]]);
  assert.deepEqual(found(two), [[2, 'successor_ambiguous', null]]);
  const held = run([old('A-1', 1, 'A-2'), ['A-2', 2]], []);
  assert.deepEqual([served(held), found(held)], [[], [[2, 'successor_not_approved', 3]]]);
  const nowhere = run([old('A-1', 1, 'A-2'), ['A-2', '']]);
  assert.deepEqual(found(nowhere), [[2, 'successor_not_approved', 3]]);
});

test('a file that one row calls replaced is not served under another id until a person has settled it', () => {
  const r = run([old('A-1', 1, 'A-2'), ['A-2', 2], ['C-7', 1]]);
  assert.deepEqual([served(r), found(r)], [['A-2'], [[4, 'replaced_but_listed', 3]]]);
  assert.deepEqual(r.manifest.quarantine.find((q) => q.sourceKey === keyOf(1))?.reasons, ['replaced_by_other_source', 'superseded']);
  // The same file under a new id is only a new name.
  const renamed = run([old('A-1', 1, 'C-7'), ['C-7', 1]]);
  assert.deepEqual([served(renamed), found(renamed)], [['C-7'], []]);
  // A repeated row says nothing new.
  assert.deepEqual(found(run([old('A-1', 1, 'A-2'), old('A-1', 1, 'A-2'), ['A-2', 2], ['A-2', 2]])), []);
});

test('the command prints counts, and keeps the rows in the private folder', () => {
  const home = mkdtempSync(join(tmpdir(), 'axal-succession-')), dir = privateFolder(home, 'private'), at = (f: string) => join(dir, f);
  try {
    writeFileSync(at('register.json'), JSON.stringify({ tabs: tabsOf([old('A-1', 1, 'A-9')], []) })); writeFileSync(at('config.json'), JSON.stringify(config()));
    const out = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../cli.ts', import.meta.url)), 'reconcile', '--register', at('register.json'), '--config', at('config.json'), '--private-out', at('out')], { encoding: 'utf8' })) as { succession: object };
    assert.deepEqual(out.succession, { successor_missing: 1 });
    assert.ok(!JSON.stringify(out).includes('SYNTHETIC') && !JSON.stringify(out).includes('A-9'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'out', 'succession.json'), 'utf8')), [{ reason: 'successor_missing', row: { tab: 'Resources', row: 2 }, successor: null }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

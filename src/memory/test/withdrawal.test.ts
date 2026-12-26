/** Withdrawal defects that another session found and reproduced, kept so that they cannot come back. */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ManualClock, sha256 } from '#shared';
import { PROJECT } from '#test-support/records';
import { appendRevocation, type LedgerEntry } from '../../intake/index.ts';
import { ACTIVATE, buildGeneration, GenerationStore, HoldoutGuard, holdoutFile, Memory, STORES, type Bundle } from '../index.ts';
import { admit, code, decisionOn, FILE, KEY, lesson, NOW, OTHER, reviewOf, store, throwsCode, trust, guard, withdraw } from './support.ts';

const dir = (f: (d: string) => void) => { const d = mkdtempSync(join(tmpdir(), 'zz-')); try { f(d); } finally { rmSync(d, { recursive: true, force: true }); } };
const bundle = (x = lesson()): Bundle => ({ lesson: x.lesson, records: x.records, review: reviewOf(x.lesson), decision: decisionOn(x.lesson) });
const other = () => bundle(lesson({ tag: 'two', key: 'src_two', topic: 'relay/other', change: OTHER }));
const gen = (sequence: number, bundles: Bundle[]) => buildGeneration(bundles, { project: PROJECT, sequence, createdBy: 'agent:publisher-1', createdAt: '2026-12-24T14:30:00.000Z', activateAt: NOW, ledger: [] });
const yes = (g: ReturnType<typeof gen>) => decisionOn(g.manifest, ACTIVATE);
const op = (root: string) => new Memory({ root, role: 'operator', clock: new ManualClock(NOW), trust: trust(), guard: guard() });

// F1. src_copy holds the same bytes as src_original. The owner withdraws the original and names the bytes.
const bytes = sha256('same bytes');
const byBytes = () => appendRevocation([], { sourceKey: 'src_original', contentDigest: bytes, uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW });
test('F1a a note from a copy with the withdrawn bytes is not served from the task cache', () => dir((root) => {
  const m = op(root), c = m.taskCache('task_aaaaaaaa');
  try {
    c.put('k', 'SECRET PASSAGE', { sources: ['src_copy'], lessons: [] }, 60_000);
    assert.equal(c.get('k', byBytes, () => true), null);
  } finally { m.close(); }
}));
test('F1b a note from a copy with the withdrawn bytes is purged, or the purge says it is not complete', () => dir((root) => {
  const m = op(root), c = m.taskCache('task_aaaaaaaa');
  c.put('k', 'SECRET PASSAGE', { sources: ['src_copy'], lessons: [] }, 60_000);
  const r = m.purge(byBytes); m.close();
  const left = readdirSync(root).filter((f) => readFileSync(join(root, f)).includes('SECRET PASSAGE'));
  assert.ok(!r.complete || !left.length, JSON.stringify({ complete: r.complete, cache: r.stores['task_cache'], left }));
}));

// F2. Generation 2 is found to be bad and is rolled back. A purge or damage must not bring it back.
const rolled = (root: string) => {
  const s = new GenerationStore({ root, clock: new ManualClock(NOW), trust: trust(), allowedSources: [KEY, 'src_two'] }), g1 = gen(1, [bundle()]), bad = gen(2, [other()]);
  s.activate(g1, yes(g1), () => []); s.activate(bad, yes(bad), () => []); s.rollback(g1.manifest.id, yes(g1), () => []);
  return { s, g1, bad };
};
test('F2a a purge does not reactivate the generation that was rolled back', () => dir((root) => {
  const { s, bad } = rolled(root), ledger = withdraw();
  s.purge(() => ledger);
  const r = s.lookup({ paths: [FILE], code: code(), ledger: () => ledger });
  assert.notEqual(r.generation, bad.manifest.id, `served: ${JSON.stringify([r.status, r.lessons.length])}`);
}));
test('F2b damage does not fall back to the generation that was rolled back', () => dir((root) => {
  const { s, g1, bad } = rolled(root);
  writeFileSync(join(root, `${g1.manifest.id}.json`), '{');
  const r = s.lookup({ paths: [FILE], code: code(), ledger: () => [] });
  assert.notEqual(r.generation, bad.manifest.id, `served: ${JSON.stringify([r.status, r.lessons.length])}`);
}));

// F3. Names of a sealed case inside a sentence.
test('F3 a sealed fix commit named inside the guidance is refused', () => {
  const { s } = store(), x = lesson({ guidance: `Do what commit ${'c'.repeat(40)} does.` });
  assert.throws(() => s.stage(x.lesson, x.records, []), throwsCode('HOLDOUT_OVERLAP'));
});

// F4. Another process (a backup, a slow reader) holds a read snapshot while the purge runs.
test('F4 a purge that could not clear the write-ahead log does not report success', () => dir((root) => {
  const m = op(root), x = lesson({ guidance: 'Zanzibar marmalade stops the relay.' });
  admit(m.experience(), x);
  const reader = new DatabaseSync(join(root, 'experience.sqlite'), { readOnly: true });
  reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM lessons').get();
  const ledger: LedgerEntry[] = withdraw(), r = m.purge(() => ledger);
  const left = readdirSync(root).filter((f) => readFileSync(join(root, f)).includes('marmalade'));
  reader.exec('COMMIT'); reader.close(); m.close();
  assert.ok(!r.complete || !left.length, JSON.stringify({ complete: r.complete, experience: r.stores['experience'], left }));
}));

// F5. A fresh ledger is used, then an older one.
test('F5 the experience store refuses a ledger older than one it was given', () => {
  const { s } = store(), x = lesson(), y = lesson({ tag: 'two', key: 'src_two', topic: 'relay/other', change: OTHER }), ledger = withdraw();
  admit(s, x);
  s.stage(y.lesson, y.records, ledger);
  assert.throws(() => s.lookup({ paths: [FILE], code: code(), ledger: () => [] }), throwsCode('REVOCATIONS_BEHIND'));
});
// F6. Retention
test('F6 a purge removes cache entries past their lifetime', () => dir((root) => {
  const clock = new ManualClock(NOW), m = new Memory({ root, role: 'operator', clock, trust: trust(), guard: guard() });
  m.taskCache('task_aaaaaaaa').put('k', 'EXPIRED NOTE', { sources: [], lessons: [] }, 1000);
  clock.advance(30 * 86_400_000);
  const r = m.purge(() => []); m.close();
  const left = readdirSync(root).filter((f) => readFileSync(join(root, f)).includes('EXPIRED NOTE'));
  assert.deepEqual(left, [], JSON.stringify(r.stores['task_cache']));
}));

test('a note that knows its bytes survives a withdrawal of other bytes, and one that does not is hidden', () => dir((root) => {
  const m = op(root), c = m.taskCache('task_aaaaaaaa'), all = () => true;
  c.put('known', 1, { sources: [{ key: 'src_copy', file: sha256('other bytes') }], lessons: [] }, 60_000);
  c.put('same', 1, { sources: [{ key: 'src_copy', file: bytes }], lessons: [] }, 60_000);
  c.put('unknown', 1, { sources: [{ key: 'src_copy', file: null }], lessons: [] }, 60_000);
  try {
    assert.deepEqual(['known', 'same', 'unknown'].map((k) => c.get(k, byBytes, all) !== null), [true, false, false]);
    // The ledger just seen is remembered, so an older one no longer works.
    assert.throws(() => c.get('known', () => [], all), throwsCode('REVOCATIONS_BEHIND'));
    assert.equal(m.purge(byBytes).stores['task_cache']!.removed, 2);
  } finally { m.close(); }
}));
test('a purge finishes once the other reader has gone', () => dir((root) => {
  const m = op(root), x = lesson({ guidance: 'Zanzibar marmalade stops the relay.' }), ledger = withdraw();
  admit(m.experience(), x);
  const reader = new DatabaseSync(join(root, 'experience.sqlite'), { readOnly: true });
  reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM lessons').get();
  const first = m.purge(() => ledger);
  assert.deepEqual([first.complete, first.stores['experience']!.code], [false, 'TEXT_STILL_IN_LOG']);
  reader.exec('COMMIT'); reader.close();
  assert.equal(m.purge(() => ledger).complete, true); m.close();
  assert.deepEqual(readdirSync(root).filter((n) => readFileSync(join(root, n)).includes('marmalade')), []);
}));
test('a purge removes lessons long out of service, and keeps the ones in use', () => dir((root) => {
  const clock = new ManualClock(NOW), m = new Memory({ root, role: 'operator', clock, trust: trust(), guard: guard() }), used = lesson(), idle = lesson({ tag: 'two', key: 'src_two', topic: 'relay/other', change: OTHER });
  const s = m.experience(); admit(s, used); s.stage(idle.lesson, idle.records, []);
  assert.equal(m.purge(() => []).stores['experience']!.removed, 0);
  clock.advance(STORES.experience.retentionMs! + 1);
  m.purge(() => []);
  // The lesson in use has now expired. Its own 180 days begin when that is noticed.
  assert.deepEqual([s.state(idle.lesson.id), s.state(used.lesson.id)], ['forgotten', 'stale']);
  clock.advance(STORES.experience.retentionMs! + 1);
  m.purge(() => []); assert.equal(s.state(used.lesson.id), 'forgotten'); m.close();
}));
test('names of sealed cases are found inside text, and a bare number is not a name', () => {
  const c = 'c'.repeat(40), g = new HoldoutGuard(holdoutFile([{ id: 'case-1', keys: [c, '#77', '12'], texts: [] }], 'salt'));
  for (const t of [`see ${c}.`, `https://example.test/commit/${c.toUpperCase()}/x`, 'closes (#77)', 'org/repo#77', 'Case-1: no']) assert.ok(g.overlaps([t], []), t);
  for (const t of ['12 retries', '77 retries', '#7', c.slice(1)]) assert.ok(!g.overlaps([t], []), t);
});

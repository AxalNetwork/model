import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock } from '#shared';
import { actor, PROJECT } from '#test-support/records';
import type { LedgerEntry } from '../../intake/index.ts';
import { ACTIVATE, buildGeneration, GenerationStore, type Bundle, type Generation, type Trust } from '../index.ts';
import { code, decisionOn, FILE, KEY, lesson, NOW, OTHER, reviewOf, throwsCode, trust, withdraw } from './support.ts';

const bundle = (x = lesson()): Bundle => ({ lesson: x.lesson, records: x.records, review: reviewOf(x.lesson), decision: decisionOn(x.lesson) });
const other = () => bundle(lesson({ tag: 'two', key: 'src_two', topic: 'relay/other', change: OTHER }));
const gen = (sequence: number, bundles: Bundle[], over: { ledger?: LedgerEntry[]; activateAt?: string } = {}) =>
  buildGeneration(bundles, { project: PROJECT, sequence, createdBy: 'agent:publisher-1', createdAt: '2026-12-24T14:30:00.000Z', activateAt: NOW, ledger: [], ...over });
const yes = (g: Generation, over = {}) => decisionOn(g.manifest, ACTIVATE, over);
function world(over: { trust?: Trust; allowed?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'axal-gen-')), clock = new ManualClock(NOW), state = { ledger: [] as LedgerEntry[] };
  const s = new GenerationStore({ root, clock, trust: over.trust ?? trust(), allowedSources: over.allowed ?? [KEY, 'src_two'] });
  const look = () => { const r = s.lookup({ paths: [FILE], code: code(), ledger: () => state.ledger }); return [r.status, r.generation, r.lessons.length]; };
  return { root, clock, state, s, look, read: () => state.ledger, end: () => rmSync(root, { recursive: true, force: true }) };
}
const using = (over: Parameters<typeof world>[0], f: (w: ReturnType<typeof world>) => void) => { const w = world(over); try { f(w); } finally { w.end(); } };

test('every refused transfer leaves the active generation serving', () => using({}, (w) => {
  assert.deepEqual(w.look(), ['stopped', null, 0]);
  const g1 = gen(1, [bundle()]);
  w.s.activate(g1, yes(g1), w.read);
  const ok = ['ok', g1.manifest.id, 1];
  assert.deepEqual(w.look(), ok);
  const g2 = gen(2, [bundle(), other()]);
  const refused = (code: string, g: Generation, d = yes(g)) => { assert.throws(() => w.s.activate(g, d, w.read), throwsCode(code)); assert.deepEqual(w.look(), ok, code); };
  refused('GENERATION_INCOMPLETE', { ...g2, payload: g2.payload.slice(0, -200) });
  refused('GENERATION_INCOMPLETE', { ...g2, payload: g2.payload.split('\n')[0]! + '\n' });
  refused('GENERATION_INVALID', { ...g2, manifest: { ...g2.manifest, sources: [] } });
  refused('GENERATION_OLDER', gen(1, [other()]));
  refused('GENERATION_NOT_ACTIVE_YET', gen(2, [bundle()], { activateAt: '2026-12-25T00:00:00.000Z' }));
  refused('GENERATION_SOURCE_NOT_ALLOWED', gen(2, [bundle(lesson({ key: 'src_unknown' }))]));
  // The sender had applied a withdrawal that this machine has not heard of.
  refused('REVOCATIONS_BEHIND', gen(2, [other()], { ledger: withdraw() }));
  refused('ADMISSION_REFUSED', g2, yes(g1));
  refused('ADMISSION_REFUSED', g2, yes(g2, { actor: actor('policy', 'sync') }));
  const b = bundle();
  refused('SELF_PROMOTION', gen(2, [{ ...b, review: reviewOf(b.lesson, { actor: actor('agent', 'writer-1') } as never) }]));
  assert.deepEqual(readdirSync(w.root).filter((f) => f.endsWith('.json')).length, 2);
  w.s.activate(g2, yes(g2), w.read);
  assert.deepEqual(w.look(), ['ok', g2.manifest.id, 2]);
}));

test('a restored generation that holds a withdrawn source is refused, and rollback to a clean one works', () => using({}, (w) => {
  const g1 = gen(1, [bundle()]), g2 = gen(2, [other()]), g3 = gen(3, [other(), bundle()]);
  for (const g of [g1, g2, g3]) w.s.activate(g, yes(g), w.read);
  w.state.ledger = withdraw();
  // The active set still serves its other lesson.
  assert.deepEqual(w.look(), ['ok', g3.manifest.id, 1]);
  assert.throws(() => w.s.rollback(g1.manifest.id, yes(g1), w.read), throwsCode('SOURCE_WITHDRAWN'));
  assert.throws(() => w.s.rollback(g2.manifest.id, yes(g3), w.read), throwsCode('ADMISSION_REFUSED'));
  w.s.rollback(g2.manifest.id, yes(g2), w.read);
  assert.deepEqual(w.look(), ['ok', g2.manifest.id, 1]);
  assert.throws(() => w.s.activate(g3, yes(g3), w.read), throwsCode('SOURCE_WITHDRAWN'));
  assert.deepEqual(w.s.purge(w.read), { removed: [g1.manifest.id, g3.manifest.id].sort(), active: g2.manifest.id });
  assert.ok(!readdirSync(w.root).some((f) => readFileSync(join(w.root, f), 'utf8').includes(KEY)));
  // A backup of the ledger from before the withdrawal cannot bring anything back.
  w.state.ledger = [];
  assert.deepEqual(w.look(), ['stopped', null, 0]);
}));

test('damage falls back to the previous safe generation, or stops', () => using({}, (w) => {
  const g1 = gen(1, [bundle()]), g2 = gen(2, [other()]);
  for (const g of [g1, g2]) w.s.activate(g, yes(g), w.read);
  const file = join(w.root, `${g2.manifest.id}.json`), whole = readFileSync(file, 'utf8');
  writeFileSync(file, whole.slice(0, 900));
  assert.deepEqual(w.look(), ['previous', g1.manifest.id, 1]);
  // The fallback holds a withdrawn source, so it is not safe.
  w.state.ledger = withdraw();
  assert.deepEqual(w.look(), ['stopped', null, 0]);
  writeFileSync(file, whole);
  assert.deepEqual(w.look(), ['ok', g2.manifest.id, 1]);
  // A crash while copying leaves only a partial file, which nothing reads.
  writeFileSync(join(w.root, 'active.json.partial'), '{');
  assert.deepEqual(w.look(), ['ok', g2.manifest.id, 1]);
  writeFileSync(join(w.root, 'active.json'), '{"active":"x"}');
  assert.deepEqual(w.look(), ['stopped', null, 0]);
}));

test('a purge keeps generations when only the identity check is unreachable', () => {
  let up = true;
  using({ trust: trust({ isAuthentic: () => { if (!up) throw new Error('down'); return true; } }) }, (w) => {
    const g = gen(1, [bundle()]);
    w.s.activate(g, yes(g), w.read);
    up = false;
    assert.deepEqual(w.look(), ['ok', g.manifest.id, 0]);
    assert.deepEqual(w.s.purge(w.read).removed, []);
    assert.ok(existsSync(join(w.root, `${g.manifest.id}.json`)));
    up = true;
    assert.deepEqual(w.look(), ['ok', g.manifest.id, 1]);
  });
});

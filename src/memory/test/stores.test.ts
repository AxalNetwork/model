import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock, sha256 } from '#shared';
import { chunkBlocks, parseMarkdown } from '../../intake/index.ts';
import { allowRag, AS_OF, keyOf, PURPOSE } from '../../intake/test/synthetic.ts';
import { Memory, STORES, type Role } from '../index.ts';
import { admit, find, KEY, lesson, NOW, guard, SEALED, throwsCode, trust, withdraw } from './support.ts';

const TASK_A = 'task_aaaaaaaa', TASK_B = 'task_bbbbbbbb';
function world() {
  const root = mkdtempSync(join(tmpdir(), 'axal-stores-')), clock = new ManualClock(NOW), open: Memory[] = [];
  const as = (role: Role) => { const m = new Memory({ root, role, clock, trust: trust(), guard: guard() }); open.push(m); return m; };
  return { root, clock, as, end: () => { for (const m of open) m.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('each role reaches only its own stores', () => {
  const w = world();
  try {
    const forbidden = throwsCode('STORE_FORBIDDEN');
    for (const role of ['reader', 'curator', 'reviewer', 'operator'] as const) assert.throws(() => w.as(role).evaluation(), forbidden, role);
    assert.throws(() => w.as('reader').experience(), forbidden);
    assert.throws(() => w.as('reader').research('write'), forbidden);
    assert.throws(() => w.as('curator').taskCache(TASK_A), forbidden);
    for (const f of [(m: Memory) => m.lessons(), (m: Memory) => m.research(), (m: Memory) => m.commitGraph(), (m: Memory) => m.taskCache(TASK_A)]) assert.throws(() => f(w.as('scorer')), forbidden);
    assert.equal(readdirSync(w.root).length, 0);
    assert.deepEqual(Object.entries(STORES).filter(([, s]) => s.access.scorer).map(([n]) => n), ['evaluation']);
  } finally { w.end(); }
});

test('five stores are five files, and the sealed text is in none but its own', () => {
  const w = world();
  try {
    const op = w.as('operator');
    op.research('write'); op.commitGraph('write'); op.taskCache(TASK_A); admit(op.experience(), lesson());
    const sealed = w.as('scorer').evaluation();
    sealed.put({ id: 'case-1', keys: [], texts: [SEALED] });
    assert.ok(!JSON.stringify(sealed.holdout('salt')).includes('nightly'));
    w.as('reader').lessons();
    const holds = readdirSync(w.root).filter((f) => readFileSync(join(w.root, f)).includes('nightly export'));
    assert.ok(holds.length > 0 && holds.every((f) => f.startsWith('evaluation.')), holds.join());
    assert.equal(new Set(readdirSync(w.root).map((f) => f.split('.')[0])).size, 5);
  } finally { w.end(); }
});

test('a reader handle cannot write, and a store refuses another kind of source', () => {
  const w = world();
  try {
    const op = w.as('operator'), blocks = parseMarkdown('# A\n\nThe relay queue holds jobs.\n').blocks, text = 'x';
    const src = (lane: 'research' | 'code') => ({ rightsKey: keyOf(1), sourceId: keyOf(1), lane, scope: 'engineering', revision: 'r1', contentDigest: sha256(text), title: 'A', reliability: 50, observedAt: AS_OF, chunks: chunkBlocks(blocks, { sourceKey: keyOf(1), revision: 'r1' }) });
    const store = op.research('write'), ctx = { purpose: PURPOSE, now: AS_OF, ledger: [] };
    store.putDecisions(allowRag(1));
    store.putSource(src('research'), ctx);
    assert.throws(() => store.putSource(src('code'), ctx), /does not hold/);
    const r = w.as('reader').research();
    assert.throws(() => r.putDecisions(allowRag(2)), /readonly/);
    assert.equal(r.search('relay queue', { reader: { principal: 'p', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research'] }, now: AS_OF, ledger: [] }).hits.length, 1);
    admit(op.experience(), lesson());
    const l = w.as('reader').lessons();
    assert.equal(find(l).length, 1);
    assert.ok(!('admit' in l) && !('stage' in l));
  } finally { w.end(); }
});

test('the task cache expires, keeps tasks apart and drops what was withdrawn', () => {
  const w = world();
  try {
    const m = w.as('reader'), a = m.taskCache(TASK_A), b = m.taskCache(TASK_B), yes = () => true;
    a.put('notes', { n: 1 }, { sources: [KEY], lessons: ['art_x'] }, 3_600_000);
    assert.deepEqual(a.get('notes', () => [], yes), { value: { n: 1 }, trust: 'unreviewed' });
    assert.equal(b.get('notes', () => [], yes), null);
    a.put('free', 1, { sources: ['src_other'], lessons: [] }, 3_600_000);
    assert.equal(a.get('notes', () => [], () => false), null);
    assert.equal(a.get('notes', () => withdraw(), yes), null);
    assert.notEqual(a.get('free', () => withdraw(), yes), null);
    assert.throws(() => a.get('notes', () => { throw new Error('offline'); }, yes), throwsCode('REVOCATIONS_UNAVAILABLE'));
    assert.throws(() => a.put('long', 1, { sources: [], lessons: [] }, 86_400_001), throwsCode('CACHE_LIFETIME'));
    w.clock.advance(3_600_000);
    assert.equal(a.get('free', () => withdraw(), yes), null);
    assert.equal(a.sweep(), 2);
  } finally { w.end(); }
});

test('one purge covers every store, and a store that fails is reported', () => {
  const w = world();
  try {
    const op = w.as('operator'), x = lesson();
    admit(op.experience(), x);
    const cache = op.taskCache(TASK_A);
    cache.put('by-source', 1, { sources: [KEY], lessons: [] }, 1000); cache.put('by-lesson', 1, { sources: [], lessons: [x.lesson.id] }, 1000); cache.put('kept', 1, { sources: ['src_other'], lessons: [] }, 1000);
    const ledger = withdraw(), r = op.purge(() => ledger);
    assert.equal(r.complete, true);
    assert.deepEqual([r.stores['experience']!.removed, r.stores['task_cache']!.removed], [1, 2]);
    assert.notEqual(cache.get('kept', () => ledger, () => true), null);
    // Every store now refuses a ledger from before the withdrawal.
    const behind = op.purge(() => []);
    assert.equal(behind.complete, false);
    assert.deepEqual(Object.values(behind.stores).map((s) => s.ok), [false, false, false, false]);
  } finally { w.end(); }
});

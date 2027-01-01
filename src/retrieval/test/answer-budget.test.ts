import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ANSWER_BUDGET, ask, EvidenceStore } from '../index.ts';
import { build, cases, corpus, rights, withdraw } from './corpus.ts';

const file = (t: TestContext) => { const d = mkdtempSync(join(tmpdir(), 'budget-')); t.after(() => rmSync(d, { recursive: true })); return join(d, 'e.db'); };
const one = (path: string, sql: string) => { const d = new DatabaseSync(path, { readOnly: true }); try { return Object.values(d.prepare(sql).get()!)[0]; } finally { d.close(); } };
const keys = (path: string) => { const d = new DatabaseSync(path, { readOnly: true }); try { return d.prepare('SELECT key FROM answer ORDER BY key').all().map((r) => r.key as string); } finally { d.close(); } };
/** Both limits hold, the totals are what a full count gives, and no row is left without its answer. */
function sound(path: string, s: EvidenceStore, entries: number, bytes: number) {
  assert.ok(s.cachedAnswers <= entries, `${s.cachedAnswers} answers`); assert.ok(s.cachedBytes <= bytes, `${s.cachedBytes} bytes`);
  assert.equal(s.cachedBytes, one(path, 'SELECT coalesce(sum(length(CAST(json AS BLOB))),0) FROM answer'));
  assert.equal(one(path, 'SELECT entries FROM answer_total'), s.cachedAnswers);
  assert.equal(one(path, 'SELECT count(*) FROM answer_order'), s.cachedAnswers);
  assert.equal(one(path, 'SELECT count(*) FROM answer_source WHERE key NOT IN (SELECT key FROM answer)'), 0);
}

test('both limits hold after every write, and the answer written longest ago goes first', (t) => {
  const path = file(t), s = new EvidenceStore(path, { answers: { entries: 3, bytes: 60 } }), put = (k: string, v: string) => { s.cache(k, v, ['r'], 0); sound(path, s, 3, 60); };
  for (const k of ['a', 'b', 'c', 'd']) put(k, 'x');
  assert.deepEqual(keys(path), ['b', 'c', 'd']);
  put('b', 'y'); put('e', 'x');
  assert.deepEqual([keys(path), s.cached('b')], [['b', 'd', 'e'], 'y'], 'a new answer to an old question counts as new');
  // 25 characters of three bytes each are 77 bytes with their quotes, 15 are 47.
  put('wide', '語'.repeat(25)); assert.deepEqual(keys(path), ['b', 'd', 'e'], 'too large to keep, and it pushes nothing out');
  put('fits', '語'.repeat(15)); assert.equal(s.cachedBytes, 47 + 3 + 3 + 0); assert.deepEqual(keys(path), ['b', 'e', 'fits']);
  put('b', '語'.repeat(25)); assert.equal(s.cached('b'), undefined, 'an old answer does not outlive a new one that is too large');
  s.close();
});
test('the same questions in the same order leave the same answers', (t) => {
  const run = () => { const path = file(t), s = new EvidenceStore(path, { answers: { entries: 7, bytes: 200 } }); for (let i = 0; i < 200; i++) { s.cache(`k${(i * 7919) % 31}`, 'z'.repeat((i * 31) % 50), ['r'], 0); sound(path, s, 7, 200); } s.close(); return keys(path); };
  assert.deepEqual(run(), run());
});
test('a budget of zero keeps nothing, and a wrong budget is refused', async (t) => {
  for (const answers of [{ entries: 0 }, { bytes: 0 }]) { const path = file(t), s = new EvidenceStore(path, { answers }), before = one(path, 'PRAGMA data_version'); s.cache('a', 'x', ['r'], 0); sound(path, s, 0, 0); assert.equal(one(path, 'PRAGMA data_version'), before); s.close(); }
  for (const entries of [-1, 1.5, NaN, Infinity]) assert.throws(() => new EvidenceStore(':memory:', { answers: { entries } }), /whole number/);
});
test('opening again keeps the order, and a smaller budget takes effect at once', (t) => {
  const path = file(t); let s = new EvidenceStore(path);
  for (const k of ['c', 'a', 'b']) s.cache(k, k, ['r'], 0); s.close();
  s = new EvidenceStore(path, { answers: { entries: 2 } }); sound(path, s, 2, ANSWER_BUDGET.bytes); assert.deepEqual(keys(path), ['a', 'b']); s.close();
  s = new EvidenceStore(path, { answers: { entries: 0 } }); sound(path, s, 0, 0); s.close();
});
test('a file from before the limit is taken over, and its answers are made again', (t) => {
  const path = file(t); new EvidenceStore(path).close();
  const old = new DatabaseSync(path); old.exec("DROP TRIGGER answer_in; DROP TRIGGER answer_out; DROP TABLE answer_order; DROP TABLE answer_total; INSERT INTO answer VALUES('old','\"x\"'); INSERT INTO answer_source VALUES('old','r');"); old.close();
  const s = new EvidenceStore(path); sound(path, s, 0, 0); s.cache('new', 'y', ['r'], 0); sound(path, s, 1, 3); s.close();
  // The version before writes two columns and knows nothing of an order. It still works on this file.
  const back = new DatabaseSync(path); back.exec("PRAGMA foreign_keys=ON; INSERT OR REPLACE INTO answer VALUES('new','\"z\"'); INSERT OR REPLACE INTO answer VALUES('more','\"z\"');"); back.close();
  const again = new EvidenceStore(path); sound(path, again, 0, 0); again.close();
});
test('two writers share the limits, and a busy file costs only the keeping', async (t) => {
  const path = file(t), a = new EvidenceStore(path, { answers: { entries: 5 } }), b = new EvidenceStore(path, { answers: { entries: 5 } });
  for (let i = 0; i < 30; i++) { (i % 3 ? a : b).cache(`k${i % 11}`, i, ['r'], 0); sound(path, i % 2 ? a : b, 5, ANSWER_BUDGET.bytes); }
  const other = new DatabaseSync(path); other.exec('BEGIN IMMEDIATE');
  a.cache('late', 'x', ['r'], 0); assert.equal(a.cached('late'), undefined);
  other.exec('ROLLBACK'); other.close();
  a.cache('late', 'x', ['r'], 0); assert.equal(b.cached('late'), 'x'); sound(path, b, 5, ANSWER_BUDGET.bytes); a.close(); b.close();
});
test('a process that is killed while it writes leaves the answers as they were', (t) => {
  const path = file(t), s = new EvidenceStore(path); for (const k of ['a', 'b']) s.cache(k, k, ['r'], 0); s.close();
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'; const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA foreign_keys=ON; PRAGMA cache_size=1; BEGIN IMMEDIATE; DELETE FROM answer WHERE key='a'; INSERT INTO answer VALUES('half','" + 'x'.repeat(200000) + "');"); process.kill(process.pid, 'SIGKILL');`, path]);
  assert.equal(r.signal, 'SIGKILL'); assert.ok(statSync(`${path}-journal`).size > 0, 'the write was under way');
  const again = new EvidenceStore(path); sound(path, again, 2, 6); assert.deepEqual(keys(path), ['a', 'b']); again.close();
});
test('answers with and without the cache agree, and a withdrawal removes what was kept', async (t) => {
  const path = file(t), b = build(path), small = new EvidenceStore(path, { answers: { entries: 4 } }), o = { ...b.options, store: small }; let answered = 0;
  for (let round = 0; round < 2; round++) for (const c of cases.cases) { const x = await ask(c.question, o); assert.deepEqual(x, await ask(c.question, { ...o, useCache: false }), c.id); assert.deepEqual(await ask(c.question, o), x, c.id); if (x.status === 'answered') answered++; sound(path, small, 4, ANSWER_BUDGET.bytes); }
  assert.ok(answered > 8 && small.cachedAnswers === 4);
  for (const d of corpus.documents) if (!d.rights) b.state.ledger = b.state.ledger.some((e) => JSON.stringify(e).includes(`"${rights(d)}"`)) ? b.state.ledger : withdraw(b.state.ledger, rights(d));
  for (const c of cases.cases) assert.equal((await ask(c.question, o)).status, 'abstained', c.id);
  small.purge(b.state.ledger, corpus.now); sound(path, small, 0, 0); assert.equal(one(path, 'SELECT count(*) FROM answer_source'), 0); assert.ok(one(path, 'SELECT count(*) FROM decision') as number > 0, 'decisions on rights stay'); small.close(); b.store.close();
});
test('a store that is only read writes nothing, also when its file is older', (t) => {
  const path = file(t), w = new EvidenceStore(path); w.cache('a', 'x', ['r'], 0); w.close();
  const old = new DatabaseSync(path); old.exec('DROP TRIGGER answer_in; DROP TRIGGER answer_out; DROP TABLE answer_order; DROP TABLE answer_total;'); old.close();
  const before = statSync(path).mtimeMs, r = new EvidenceStore(path, { readOnly: true, answers: { entries: 0 } });
  r.cache('b', 'x', ['r'], 0); assert.deepEqual([r.cachedAnswers, r.cachedBytes], [1, 3]); r.close();
  assert.equal(statSync(path).mtimeMs, before);
});

test('an expired or future-dated cache row stays unavailable after reopening', async (t) => {
  const { ManualClock } = await import('#shared'), clock = new ManualClock('2026-01-15T12:00:00.000Z');
  const path = file(t);
  const a = new EvidenceStore(path, { clock, answers: { ttlMs: 1000 } });
  a.cache('short', 'memo', ['source'], a.generation);
  assert.equal(a.cached('short'), 'memo');
  a.close();

  const before = new EvidenceStore(path, { readOnly: true, clock: new ManualClock('2026-01-15T11:59:59.000Z') });
  assert.equal(before.cached('short'), undefined);
  before.close();

  clock.advance(1000);
  const readOnly = new EvidenceStore(path, { readOnly: true, clock });
  assert.equal(readOnly.cached('short'), undefined);
  assert.equal(readOnly.cachedAnswers, 1, 'a read-only check leaves the file alone');
  readOnly.close();
  const writer = new EvidenceStore(path, { clock, answers: { ttlMs: 1000 } });
  sound(path, writer, 0, 0);
  writer.close();
});

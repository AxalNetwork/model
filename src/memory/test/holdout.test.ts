import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HoldoutGuard, holdoutFile } from '../index.ts';
import { digestOf } from '#shared';
import { throwsCode } from './support.ts';

const STORY = 'The nightly export stopped because the ledger worker kept a stale cursor after a restart. Rows written during the outage were skipped, so the finance report missed forty payouts. We reset the cursor from the last settled batch and added a check that compares the number of rows on both sides.';
const RETOLD = 'Forty payouts were absent from the finance report. After restarting, the worker for the ledger resumed with a cursor that was stale, and it passed over every row created while the outage lasted, which is what halted the export each night. The remedy: take the cursor from the batch settled last, then compare row counts on either side as a check.';
const OTHER = 'The ledger worker reads payouts in batches of two hundred and writes a receipt for each. A receipt holds the currency, the amount and the approving person. Batches run every ten minutes, and an operator can pause them from the console without losing any work in progress.';
const CODE = 'export async function pickNext(queue, limit) {\n  const out = [];\n  for (const job of queue) {\n    if (job.state !== "ready" || job.tries >= limit) continue;\n    if (await isLocked(job.id)) continue;\n    out.push({ id: job.id, at: job.dueAt });\n  }\n  return out.sort((a, b) => a.at - b.at)[0] ?? null;\n}\n';
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const guard = (texts: string[], keys: string[] = []) => new HoldoutGuard(holdoutFile([{ id: 'case-1', keys, texts }], 'salt'));
const hits = (g: HoldoutGuard, t: string) => g.overlaps([t], []);

test('a retelling in another order and other words is found, also inside a longer text and across small fields', () => {
  const g = guard([STORY]);
  assert.ok(hits(g, RETOLD));
  assert.ok(hits(g, `${OTHER}\n${RETOLD}\nCookies are stored in the pantry, next to the tea and the long spoons that nobody uses in the summer months.`));
  const filler = Array.from({ length: 400 }, (_, i) => `padding${i}`).join(' ');
  assert.ok(hits(g, `${filler} ${RETOLD} ${filler}`), 'lost in a long text');
  assert.ok(g.overlaps(RETOLD.split(/((?:\S+\s+){5})/), []), 'five words for each field');
});
test('another text about the same component is not a retelling', () => { assert.ok(!hits(guard([STORY]), OTHER)); assert.ok(!hits(guard([OTHER]), STORY)); });
test('code under other names is found, and other code is not', () => {
  const names: Record<string, string> = { pickNext: 'chooseOne', queue: 'items', limit: 'ceiling', out: 'found', job: 'entry', state: 'phase', ready: 'open', tries: 'count', isLocked: 'held', id: 'key', at: 'when', dueAt: 'time' };
  const renamed = CODE.replace(/[A-Za-z]+/g, (w) => names[w] ?? w), g = guard([CODE]);
  assert.ok(hits(g, renamed));
  assert.ok(!hits(g, 'export function total(rows) {\n  let sum = 0;\n  while (rows.length > 0) {\n    const r = rows.pop();\n    sum += r.price * r.count;\n  }\n  if (sum > MAX) {\n    throw new Error("too much");\n  }\n  return { sum, tax: sum * RATE };\n}\n'));
});
test('a shortened commit is found, and a date or a common word is not', () => {
  const g = guard([], [COMMIT]);
  for (const t of [`fixed in ${COMMIT.slice(0, 7)}`, `see ${COMMIT.slice(0, 12)}.`, COMMIT.toUpperCase()]) assert.ok(hits(g, t), t);
  for (const t of ['fixed on 20261103', 'the facade is defaced', COMMIT.slice(0, 6), 'f1b2c3d']) assert.ok(!hits(g, t), t);
});
test('the file shows none of the words, and a sketch depends on the salt', () => {
  const f = holdoutFile([{ id: 'case-1', keys: [COMMIT], texts: [STORY, CODE] }], 'salt'), text = JSON.stringify(f).toLowerCase();
  for (const w of ['cursor', 'payout', 'ledger', 'locked', COMMIT.slice(0, 7)]) assert.ok(!text.includes(w), w);
  assert.notDeepEqual(holdoutFile([{ id: 'case-1', keys: [], texts: [STORY] }], 'other').meaning, f.meaning);
});
test('a file of the older format, or with a short sketch, cannot clear a lesson', () => {
  const { digest: _d, ...f } = holdoutFile([{ id: 'case-1', keys: [], texts: [STORY] }], 'salt');
  for (const body of [{ ...f, format: 'holdout/1' }, { ...f, meaning: ['AAAA'] }]) assert.throws(() => new HoldoutGuard({ ...body, digest: digestOf(body) } as never), throwsCode('HOLDOUT_GUARD_UNAVAILABLE'));
});
test('a very long text is checked in reasonable time', () => {
  const start = performance.now(); hits(guard([STORY, CODE]), `${OTHER} `.repeat(200));
  assert.ok(performance.now() - start < 10_000);
});

test('short sealed texts, hidden characters and other ways to write an issue are found', () => {
  const g = new HoldoutGuard(holdoutFile([{ id: 'c1', keys: ['Org/Repo#412'], texts: ['How long do relay rows live?', 'if (age > 45) return expired;', 'Fix the tests'] }, { id: '1', keys: ['77'], texts: [] }], 'salt'));
  for (const t of ['We asked: how long do relay rows live? It said 5.', 'x; if (age > 45) return expired; y', 'https://github.com/org/repo/issues/412#issuecomment-9', 'ho\u00ADw lo\u200Bng do relay rows live', 'https://github.com/Org/Repo/issues/412', 'fixed in #412', 'see issue 77', 'issues 411 and 412', 'issue-412', 'Issue no. 412', 'GH-412', 'PRs 412', 'other/repo#77', 'how lo\uFE0Fng do rel\u3164ay ro\u034Fws live']) assert.ok(g.overlaps([t], []), t);
  for (const t of ['How long do relay jobs live?', 'if (age > 46) return expired;', '412 rows', 'Do not fix the tests first.', 'nodejs/node#412', 'https://github.com/nodejs/node/issues/412', 'issue 4120', 'since PR 1 changed it', 'issue 78']) assert.ok(!g.overlaps([t], []), t);
  assert.equal(g.keysOnly, 1);
});

test('a sealed link is found however it ends', () => {
  for (const k of ['https://github.com/o/r/issues/412/', 'https://github.com/o/r/pull/412/files', 'https://github.com/o/r/issues/412#issuecomment-9', 'PR 412', 'GH-412']) assert.ok(new HoldoutGuard(holdoutFile([{ id: 'c', keys: [k], texts: [] }], 's')).overlaps(['done in #412'], []), k);
});

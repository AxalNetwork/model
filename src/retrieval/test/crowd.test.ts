import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { EvidenceStore } from '../index.ts';
import { decide, reader, toSource, PURPOSE } from './corpus.ts';
import { holds, needsOf } from '../evaluate.ts';
import { crowd } from './crowd.ts';
import { questions } from './venture.ts';

test('the approvals of one source are looked up, not searched for, also in a file from before that', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crowd-')), path = join(dir, 'e.db');
  try {
    const s = new EvidenceStore(path), d = { id: 'plan', lane: 'research' as const, title: 'Plan', text: 'The fund keeps its logs for 30 days.\n' }, f = { reader, now: '2026-01-16T00:00:00Z', ledger: [] };
    s.putDecisions(decide('src_plan', 'r1')); s.putSource(toSource(d), { purpose: PURPOSE, now: '2026-01-15T00:00:00Z', ledger: [] }); s.close();
    const raw = (sql: string) => { const db = new DatabaseSync(path); try { return db.prepare(sql).all(); } finally { db.close(); } }, plan = () => String(raw("EXPLAIN QUERY PLAN SELECT json FROM decision WHERE rights_key='x' ORDER BY id")[0]!.detail);
    assert.match(plan(), /^SEARCH .*rights_key=/);
    raw('DROP INDEX decision_key'); assert.match(plan(), /^SCAN/);
    // A read-only store cannot add the index, and answers the same.
    const old = new EvidenceStore(path, { readOnly: true }); assert.equal(old.search('logs', f, 5).hits.length, 1); old.close();
    const again = new EvidenceStore(path); assert.equal(again.search('logs', f, 5).hits.length, 1); again.close(); assert.match(plan(), /^SEARCH/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the crowd is the same every time, has names of its own, and holds no answer of the set it surrounds', () => {
  const c = crowd('d', 400); assert.deepEqual(crowd('d', 400), c); assert.equal(new Set(c.map((d) => d.id)).size, c.length);
  const told = questions('d').cases.flatMap((x) => needsOf(x));
  assert.ok(told.length > 50);
  // Checked as the measurement checks it: a passage of the crowd never counts as the right one.
  for (const n of told) assert.ok(!c.some((d) => holds(n, { sourceId: d.id } as never, d.text)));
});

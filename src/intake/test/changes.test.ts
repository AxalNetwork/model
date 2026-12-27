import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeSummary, compareManifests } from '../changes.ts';
import { runIntake } from '../cli.ts';
import { appendRevocation } from '../revocations.ts';
import { allow, allowRag, config, keyOf, observe, tabsOf, url, type Row } from './synthetic.ts';

const LATER = '2026-01-20T00:00:00Z';
type Kind = { rows?: number[]; titles?: Record<number, string>; over?: Record<number, object>; asOf?: string; revoked?: number[]; more?: object[]; purpose?: string };
/** A manifest over the given files. `over` changes what Drive says about one of them. */
function manifest({ rows = [1, 2, 3, 4, 5, 6], titles = {}, over = {}, asOf, revoked = [], more = [], purpose }: Kind = {}) {
  const list = rows.map((n): Row => [`A-${n}`, n, String((over[n] as { revision?: string } | undefined)?.revision ?? 'r1'), 'active', '', titles[n] ?? `Synthetic study number ${n}`]);
  const decisions = [...rows.flatMap((n) => allowRag(n)), ...allowRag(2).map((d) => ({ ...d, id: `${d.id}-r2`, revision: 'r2' })), ...more] as never;
  const revocations = revoked.reduce((l, n) => appendRevocation(l, { sourceKey: keyOf(n), uses: 'all', reason: 'withdrawn', actor: 'owner', at: '2026-01-16T00:00:00Z' }), [] as ReturnType<typeof appendRevocation>);
  return runIntake(tabsOf(list, list), config({ observations: rows.map((n) => observe(n, over[n])), decisions, revocations, ...(asOf ? { asOf } : {}), ...(purpose ? { purpose } : {}) })).manifest;
}
const named = (a: ReturnType<typeof manifest>, b: ReturnType<typeof manifest>) => { const n = new Map([1, 2, 3, 4, 5, 6, 7].map((x) => [keyOf(x), x])); return compareManifests(a, b).map((c) => `${n.get(c.sourceKey)} ${c.change}${c.reasons.length ? ` ${c.reasons.join()}` : ''}`).sort(); };

test('every way a document can change is named: edited, renamed, moved, binned, withdrawn, dropped and new', () => {
  const before = manifest(), after = manifest({ asOf: LATER, rows: [1, 2, 3, 4, 5, 7], titles: { 1: 'Another title for it' }, over: { 2: { revision: 'r2', contentDigest: 'sha256:new' }, 3: { parents: ['SYNTHETIC-other'] }, 4: { trashed: true } }, revoked: [5] });
  assert.deepEqual(named(before, after), ['1 renamed', '2 edited', '3 held outside_scope', '4 held source_removed', '5 held rights_revoked', '6 gone', '7 added']);
  const s = changeSummary(before, after);
  assert.deepEqual([s.changes, s.heldBecause, s.unchanged, s.withdrawals], [{ added: 1, edited: 1, gone: 1, held: 3, renamed: 1 }, { outside_scope: 1, rights_revoked: 1, source_removed: 1 }, 0, 1]);
  // The summary may be shown to others. It names no source, title or address.
  const text = JSON.stringify(s); for (const x of [keyOf(1), 'SYNTHETIC', 'Synthetic', url(1), 'google']) assert.ok(!text.includes(x), x);
});

test('nothing changed says nothing, whatever the order, and a source that comes back is released', () => {
  assert.deepEqual(named(manifest(), manifest({ asOf: LATER, rows: [6, 5, 4, 3, 2, 1] })), []);
  assert.equal(changeSummary(manifest(), manifest({ asOf: LATER })).unchanged, 6);
  const away = manifest({ over: { 3: { parents: ['SYNTHETIC-other'] } } });
  assert.deepEqual(named(away, manifest({ asOf: LATER })), ['3 released']);
  assert.deepEqual(named(away, manifest({ asOf: LATER, over: { 3: { trashed: true } } })), ['3 still_held source_removed']);
  assert.deepEqual(named(away, manifest({ asOf: LATER, rows: [1, 2, 4, 5, 6] })), ['3 gone']);
});

test('new bytes under an old revision and a new right are changes', () => {
  assert.deepEqual(named(manifest(), manifest({ asOf: LATER, over: { 1: { contentDigest: 'sha256:other' } } })), ['1 edited']);
  assert.deepEqual(named(manifest(), manifest({ asOf: LATER, more: [allow(1, 'commercial_use')] })), ['1 regranted']);
});

test('manifests that were edited, swapped or made for another purpose are not compared', () => {
  const a = manifest(), b = manifest({ asOf: LATER });
  assert.throws(() => compareManifests({ ...a, entries: [] }, b), /digest/);
  assert.throws(() => compareManifests(a, { ...b, entries: [] }), /digest/);
  assert.throws(() => compareManifests(b, a), /wrong order/);
  assert.throws(() => compareManifests(a, manifest({ asOf: LATER, purpose: 'something_else' })), /different purposes/);
});

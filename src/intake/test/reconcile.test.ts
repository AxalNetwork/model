import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runIntake } from '../cli.ts';
import { canonicalLocator } from '../locator.ts';
import { reconcile } from '../reconcile.ts';
import { readTab } from '../register.ts';
import { allow, allowRag, config, EXCLUDED, keyOf, observe, tabsOf, url, type Row } from './synthetic.ts';

const rows = (resources: Row[], evidence: Row[]) => {
  const t = tabsOf(resources, evidence), c = config();
  return [readTab(t, c.resource).rows, readTab(t, c.evidence).rows] as const;
};
const of = (r: ReturnType<typeof reconcile>, side: string) => r.outcomes.filter((o) => o.side === side).map((o) => o.disposition);

test('exact IDs join; numeric and E-prefixed spellings only become candidates', () => {
  const r = reconcile(...rows([['AX-001', 1], ['AX-002', 2]], [['AX-001', 1], ['AX-E002', 2]]));
  assert.deepEqual(of(r, 'resource'), ['exact_match', 'candidate_only']);
  assert.equal(r.links.length, 1);
  assert.deepEqual(r.candidates[0]!.signals, { sameLocator: true, sameTitle: true, sameRevision: true });
});

test('spacing, case and zero padding are never normalised into a match', () => {
  for (const id of ['AX-001 ', ' AX-001', 'ax-001', 'AX-1', 'AX‑001', 'AX-0001']) {
    const r = reconcile(...rows([['AX-001', 1]], [[id, 1]]));
    assert.equal(r.links.length, 0, JSON.stringify(id));
  }
});

test('two different live resources under one ID are ambiguous, and so is their evidence', () => {
  const r = reconcile(...rows([['A-1', 1], ['A-1', 2]], [['A-1', 1]]));
  assert.deepEqual([...of(r, 'resource'), ...of(r, 'evidence')], ['ambiguous_id', 'ambiguous_id', 'ambiguous_id']);
  assert.equal(r.links.length, 0);
});

test('exact repeats collapse, superseded versions stay visible, many evidence rows may support one resource', () => {
  const r = reconcile(...rows([['A-1', 1], ['A-1', 1], ['A-1', 1, 'r0', 'superseded']], [['A-1', 1], ['A-1', 1, 'r2'], ['', 1]]));
  assert.deepEqual(of(r, 'resource'), ['exact_match', 'duplicate_row', 'superseded']);
  assert.deepEqual(of(r, 'evidence'), ['exact_match', 'exact_match', 'invalid_id']);
  assert.equal(r.links.length, 2);
});

test('an adjudication needs a second person, evidence and the exact rows that were read', () => {
  const [res, ev] = rows([['A-2', 2]], [['A-E2', 2]]);
  const base = { resourceRow: res[0]!.rowDigest, evidenceRow: ev[0]!.rowDigest, verdict: 'accept' as const, preparedBy: 'a', reviewer: 'b', evidence: ['note'], decidedAt: '2026-01-12T00:00:00Z' };
  assert.equal(reconcile(res, ev, [base]).links[0]!.basis, 'adjudicated');
  const reason = (over: object) => { const r = reconcile(res, ev, [{ ...base, ...over }], '2026-01-15T00:00:00Z'); assert.equal(r.links.length, 0); return r.rejectedAdjudications[0]!.reason; };
  assert.equal(reason({ reviewer: 'A ' }), 'self_approved');
  assert.equal(reason({ evidence: [' '] }), 'missing_evidence');
  assert.equal(reason({ decidedAt: '2027-01-01T00:00:00Z' }), 'not_yet_effective');
  const edited = rows([['A-2', 2, 'r2']], [['A-E2', 2]]);
  assert.equal(reconcile(...edited, [base]).rejectedAdjudications[0]!.reason, 'no_such_candidate');
  assert.equal(reconcile(res, ev, [base, { ...base, verdict: 'reject', reviewer: 'c' }]).links.length, 0, 'a refusal outweighs an acceptance');
});

test('one evidence row accepted for two resources stays a candidate', () => {
  const [res, ev] = rows([['A-2', 2], ['B-2', 3]], [['A-E2', 2]]);
  const adj = res.map((r) => ({ resourceRow: r.rowDigest, evidenceRow: ev[0]!.rowDigest, verdict: 'accept' as const, preparedBy: 'a', reviewer: 'b', evidence: ['n'], decidedAt: '2026-01-12T00:00:00Z' }));
  assert.equal(reconcile(res, ev, adj).links.length, 0);
});

test('property: every row gets one disposition, and no join is made on different IDs', () => {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const id = () => ['A-1', 'A-01', 'A-E1', '1', 'E1', 'A-2', 'A-E2', '', ' A-2'][rnd(9)]!;
  for (let i = 0; i < 400; i++) {
    const make = (): Row[] => Array.from({ length: rnd(9) }, () => [id(), rnd(4), `r${rnd(2)}`, rnd(6) ? 'active' : 'superseded']);
    const [res, ev] = rows(make(), make());
    const a = reconcile(res, ev);
    assert.equal(a.outcomes.length, res.length + ev.length);
    assert.ok(a.links.every((l) => l.resource.entryId === l.evidence.entryId));
    // Reordering rows changes no link and no count.
    const b = reconcile([...res].reverse(), [...ev].reverse());
    const ids = (r: typeof a) => r.links.map((l) => `${l.resource.rowDigest}|${l.evidence.rowDigest}`).sort();
    assert.deepEqual(ids(b), ids(a));
    assert.deepEqual(b.counts, a.counts);
  }
});

const run = (resources: Row[], evidence: Row[], over: Parameters<typeof config>[0]) => runIntake(tabsOf(resources, evidence), config(over)).manifest;
const reasons = (m: ReturnType<typeof run>, n: number | string) => m.quarantine.find((q) => q.sourceKey === keyOf(n))?.reasons;

test('only a matched, verified and permitted source is approved', () => {
  const good = run([['A-1', 1]], [['A-1', 1]], { observations: [observe(1)], decisions: allowRag(1) });
  assert.equal(good.entries.length, 1);
  assert.equal(good.entries[0]!.grants.retrieval.allowed, true);
  assert.equal(good.entries[0]!.grants.training.reason, 'unknown');
  const none = run([['A-1', 1]], [['A-1', 1]], { observations: [observe(1)] });
  assert.equal(none.entries.length, 0);
  assert.deepEqual(reasons(none, 1), ['rights_unknown']);
});

test('provenance failures quarantine a source whatever its rights say', () => {
  const cases: [string, object | null, Row?][] = [
    ['origin_not_observed', null], ['outside_scope', { parents: ['SYNTHETIC-other'] }],
    ['excluded_folder', { parents: [EXCLUDED, 'SYNTHETIC-root-folder'] }], ['shortcut_forbidden', { isShortcut: true }],
    ['source_removed', { trashed: true }], ['resource_revision_differs', { revision: 'r2' }],
    ['content_digest_missing', { contentDigest: undefined }],
    ['locator_conflict', {}, ['A-1', 2]], ['evidence_revision_missing', {}, ['A-1', 1, '']], ['evidence_locator_missing', {}, ['A-1', '']],
  ];
  for (const [want, over, ev] of cases) {
    const m = run([['A-1', 1]], [ev ?? ['A-1', 1]], { observations: over ? [observe(1, over)] : [], decisions: allowRag(1) });
    assert.equal(m.entries.length, 0, want);
    assert.ok(reasons(m, 1)!.includes(want), `${want}: ${reasons(m, 1)}`);
  }
});

test('a file claimed by two IDs is held, and a source with a clean row and an ambiguous row is held', () => {
  const two = run([['A-1', 1], ['B-7', 1]], [['A-1', 1], ['B-7', 1]], { observations: [observe(1)], decisions: allowRag(1) });
  assert.deepEqual(reasons(two, 1), ['locator_shared_by_ids']);
  assert.equal(two.duplicates.find((d) => d.basis === 'same_locator')!.members.length, 3);
  const mixed = run([['A-1', 1], ['B-7', 1]], [['A-1', 1]], { observations: [observe(1)], decisions: allowRag(1) });
  assert.equal(mixed.entries.length, 0);
});

test('identical bytes are grouped, but rights stay with the copy that was reviewed', () => {
  const m = run([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-2', 2]], { observations: [observe(1), observe(2, { contentDigest: observe(1).contentDigest! })], decisions: allowRag(1) });
  assert.deepEqual(m.entries.map((e) => e.sourceKey), [keyOf(1)]);
  assert.equal(m.duplicates.find((d) => d.basis === 'same_content')!.canonical, keyOf(1));
});

test('quarantine and summary carry no title, link, ID or unapproved column', () => {
  const { manifest, summary } = runIntake(tabsOf([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-E2', 2]]), config({ observations: [observe(1)], decisions: allowRag(1) }));
  for (const [name, text] of [['quarantine', JSON.stringify(manifest.quarantine)], ['summary', JSON.stringify(summary)]]) {
    for (const leak of ['Synthetic study', 'SYNTHETIC-file', 'SECRET', 'google', 'A-1', 'A-E2']) assert.ok(!text!.includes(leak), `${name} leaks ${leak}`);
  }
  assert.ok(!JSON.stringify(manifest).includes('SECRET'));
  assert.equal(summary.unapprovedColumnsDropped, 1);
});

test('reruns and row moves keep the same keys and entries', () => {
  const over = { observations: [observe(1), observe(2)], decisions: [...allowRag(1), ...allowRag(2)] };
  const a = run([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-2', 2]], over);
  assert.equal(a.digest, run([['A-1', 1], ['A-2', 2]], [['A-1', 1], ['A-2', 2]], over).digest);
  const b = run([['A-2', 2], ['A-1', 1]], [['A-2', 2], ['A-1', 1]], over);
  assert.deepEqual(b.entries.map((e) => e.sourceKey), a.entries.map((e) => e.sourceKey));
});

test('locators: one spelling per origin, and nothing for a non-source', () => {
  assert.equal(canonicalLocator(url(1)), canonicalLocator('https://drive.google.com/open?id=SYNTHETIC-file-1'));
  assert.equal(canonicalLocator('http://www.arxiv.org/pdf/2401.00001v2.pdf'), 'arxiv:2401.00001');
  assert.equal(canonicalLocator('https://Example.com/a/?utm_source=x&b=2&a=1#frag'), 'https://example.com/a?a=1&b=2');
  for (const bad of ['', 'n/a', 'javascript:alert(1)', 'file:///etc/passwd', ['https://user', 'pw@example.com/'].join(':'), 'https://drive.google.com/']) assert.equal(canonicalLocator(bad), null, bad);
});

test('a wrong or repeated column name stops the read', () => {
  const t = tabsOf([['A-1', 1]], []);
  assert.throws(() => readTab(t, { tab: 'Resources', columns: { entryId: 'Nope' } }));
  assert.throws(() => readTab([{ name: 'T', rows: [['ID', 'ID'], ['1', '2']] }], { tab: 'T', columns: { entryId: 'ID' } }));
});

test('an allow decision for another source does nothing', () => {
  assert.equal(run([['A-1', 1]], [['A-1', 1]], { observations: [observe(1)], decisions: [allow(2, 'storage')] }).entries.length, 0);
});

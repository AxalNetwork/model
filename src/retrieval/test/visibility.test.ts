import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendRevocation, evaluateRights, isRevoked, sha256, type LedgerEntry } from '../../intake/index.ts';
import { ask } from '../ask.ts';
import { EvidenceStore, type Filter, type Reader } from '../store.ts';
import { build, corpus, decide, PURPOSE, reader, withdraw } from './corpus.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), NOW = corpus.now, CTX = { purpose: PURPOSE, now: '2026-01-15T00:00:00Z', ledger: [] as LedgerEntry[] };
type Row = { id: string; key: string; scope: string; revision: string };
const row = (id: string, over: Partial<Row> = {}): Row => ({ id, key: 'src_repo', scope: 'engineering', revision: A, ...over });
const hidden = (n: number, from = 0) => Array.from({ length: n }, (_, i) => row(`secret/f${from + i}.ts`, { scope: 'board' }));
const digest = (r: Row) => sha256(r.id);
function index(rows: Row[]) {
  const store = new EvidenceStore(':memory:');
  store.putDecisions([...new Set(rows.map((r) => `${r.key} ${r.revision}`))].flatMap((x) => decide(...(x.split(' ') as [string, string]))));
  store.putSources(rows.map((r) => ({ rightsKey: r.key, sourceId: r.id, lane: 'code' as const, scope: r.scope, revision: r.revision, contentDigest: digest(r), title: r.id, reliability: 60, observedAt: CTX.now, chunks: [] })), CTX);
  return store;
}
const of = (o: { reader?: Partial<Reader>; ledger?: LedgerEntry[]; now?: string; commit?: string } = {}): Filter => ({ reader: { ...reader, ...o.reader }, now: o.now ?? NOW, ledger: o.ledger ?? [], commit: o.commit ?? A });
/** Looks at every row and shares no code with the store beyond the rights rules of the intake. */
const oracle = (rows: Row[], f: Filter, path?: string) => rows.filter((r) => r.revision === f.commit && (path === undefined || r.id === path || r.id.endsWith(`/${path}`))
  && f.reader.lanes.includes('code') && f.reader.scopes.includes(r.scope) && (!f.reader.paths || f.reader.paths.some((p) => r.id === p || (p.endsWith('/') && r.id.startsWith(p))))
  && evaluateRights(decide(r.key, r.revision), f.ledger, { sourceKey: r.key, revision: r.revision, use: 'retrieval', purpose: f.reader.purpose, now: f.now }).allowed && !isRevoked(f.ledger, { sourceKey: r.key, contentDigest: digest(r), use: 'retrieval' })).length > 0;

test('a file that this reader may see is found behind more than 50 hidden ones', () => {
  for (const n of [0, 49, 50, 51, 400]) assert.equal(index([...hidden(n), row('src/open.ts')]).hasCode(of()), true, `${n} hidden files first`);
  for (const n of [0, 49, 50, 51, 400]) assert.equal(index(hidden(n)).hasCode(of()), false, `${n} hidden files and nothing else`);
});

test('the check gives what a look at every single row gives, in any order', () => {
  const rows = [...hidden(60), row('src/open.ts'), row('pkg/src/open.ts', { key: 'src_other' }), row('src/later.ts', { revision: B }), row('docs/a.sql', { scope: 'docs' }), row('mysrc/open.ts', { scope: 'board' })];
  const one = appendRevocation([], { sourceKey: 'src_repo', contentDigest: digest(rows[60]!), uses: 'all', reason: 'withdrawn', actor: 'owner', at: '2026-01-15T11:59:00Z' });
  const filters = [of(), of({ commit: B }), of({ commit: 'c'.repeat(40) }), of({ reader: { scopes: ['docs'] } }), of({ reader: { scopes: ['board', 'docs'] } }), of({ reader: { lanes: ['research'] } }), of({ reader: { purpose: 'something else' } }),
    of({ reader: { paths: ['docs/'] } }), of({ reader: { paths: ['pkg/'] } }), of({ reader: { paths: ['src/open.ts'] } }), of({ now: '2027-01-01T00:00:00Z' }), of({ ledger: withdraw([], 'src_repo') }), of({ ledger: withdraw(withdraw([], 'src_repo'), 'src_other') }), of({ ledger: one })];
  let yes = 0, all = 0;
  // Fixed shuffles, so that a failure can be repeated.
  for (const step of [1, 7, 23, 64]) {
    const order = rows.map((_, i) => rows[(i * step + step) % rows.length]!);
    assert.equal(new Set(order).size, rows.length);
    const store = index(order);
    for (const f of filters) for (const path of [undefined, 'src/open.ts', 'open.ts', 'pen.ts', 'src/later.ts', 'docs/a.sql', 'secret/f3.ts', 'none.ts']) { const want = oracle(rows, f, path); all++; yes += +want; assert.equal(store.hasCode(f, path), want, `${step} ${path} ${JSON.stringify(f.reader)}`); }
  }
  assert.ok(yes > 60 && yes < all - 60, `${yes} of ${all}`);
});

test('a suspended file counts as hidden', () => {
  const s = index([...hidden(55), row('src/open.ts')]);
  s.suspend(['src/open.ts'], NOW);
  assert.equal(s.hasCode(of()), false);
});

const LIST = { commit: A, rightsKey: 'src_repo', scope: 'engineering' };
test('a file is missing only if every file is known and visible, and a hidden file looks like a missing one', () => {
  const rows = [row('src/a.ts'), row('src/b.ts')], all = [...rows.map((r) => r.id), 'assets/logo.py'], say = (s: EvidenceStore, f = of()) => ['src/a.ts', 'assets/logo.py', 'src/none.ts', 'secret/f0.ts'].map((p) => s.codePath(f, p));
  const s = index(rows);
  assert.deepEqual(say(s), ['present', 'unknown', 'unknown', 'unknown'], 'no list of files');
  s.putTree({ ...LIST, paths: all }, CTX);
  assert.deepEqual(say(s), ['present', 'present', 'missing', 'missing'], 'a file outside the index is there all the same');
  for (const over of [{ scopes: ['docs'] }, { lanes: ['research' as const] }, { purpose: 'something else' }]) assert.deepEqual(new Set(say(s, of({ reader: over }))), new Set(['unknown']));
  assert.deepEqual(say(s, of({ reader: { paths: ['src/'] } })), ['present', 'unknown', 'unknown', 'unknown']);
  assert.deepEqual(new Set(say(s, of({ commit: B }))), new Set(['unknown']));
  assert.deepEqual(new Set(say(s, of({ now: '2027-01-01T00:00:00Z' }))), new Set(['unknown']));
  assert.equal(s.codePath(of(), 'ogo.py'), 'missing', 'half a name is another name');
  // One hidden file in the commit is enough: the hidden and the invented name get the same answer.
  const h = index([...rows, ...hidden(1)]); h.putTree({ ...LIST, paths: [...all, 'secret/f0.ts'] }, CTX);
  assert.deepEqual(say(h), ['present', 'unknown', 'unknown', 'unknown']);
});

test('the list of files is refused without rights and goes with a file or with the repository', () => {
  const s = index([row('src/a.ts'), row('src/b.ts')]), put = () => s.putTree({ ...LIST, paths: ['src/a.ts', 'src/b.ts'] }, CTX), at = () => s.codePath(of(), 'src/none.ts');
  assert.throws(() => s.putTree({ ...LIST, rightsKey: 'src_none', paths: [] }, CTX), /indexing refused/);
  assert.throws(() => s.putTree({ ...LIST, commit: B, paths: [] }, CTX), /indexing refused/);
  put(); assert.equal(at(), 'missing');
  s.remove('code', ['src/b.ts']); assert.equal(at(), 'unknown');
  put(); assert.equal(at(), 'missing');
  const gone = withdraw([], 'src_repo');
  assert.equal(s.codePath(of({ ledger: gone }), 'src/a.ts'), 'unknown');
  s.purge(gone, NOW);
  assert.throws(() => at(), /ledger/i);
  // A list for a commit without a single file in the index goes as well.
  const e = index([row('src/a.ts')]); e.putDecisions(decide('src_repo', B)); e.putTree({ ...LIST, commit: B, paths: ['src/zzz.ts'] }, CTX);
  e.purge(gone, NOW);
  assert.equal(e.codePath(of({ commit: B, ledger: gone }), 'src/none.ts'), 'unknown');
});

test('after a purge the names of the files are gone from the disk', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'tree-')), 'e.db'), s = new EvidenceStore(path);
  s.putDecisions(decide('src_repo', A)); s.putTree({ ...LIST, paths: ['src/zzz-private-name.ts'] }, CTX);
  assert.ok(readFileSync(path).includes('zzz-private-name'));
  s.purge(withdraw([], 'src_repo'), NOW); s.close();
  assert.ok(!readFileSync(path).includes('zzz-private-name'));
});

test('with a list of files and nothing else in the index, only a reader of all code learns that a file is missing', () => {
  const s = index([]); s.putDecisions(decide('src_repo', A)); s.putTree({ ...LIST, paths: ['src/a.ts'] }, CTX);
  assert.equal(s.codePath(of(), 'src/none.ts'), 'missing');
  for (const f of [of({ reader: { lanes: ['research'] } }), of({ reader: { scopes: ['docs'] } }), of({ reader: { paths: ['src/'] } }), { ...of(), where: { lanes: ['research' as const] } }]) assert.equal(s.codePath(f, 'src/none.ts'), 'unknown');
});

test('the note about a missing file follows the rights of today, from the cache too, and names no file', async () => {
  const doc = { id: 'kiln', lane: 'research' as const, title: 'kiln', text: '# Kiln\n\nThe kiln timer in src/kiln.ts rings after 12 minutes.\n', observedAt: '2026-01-10T00:00:00Z' };
  const code = (id: string, scope = 'engineering') => ({ id, lane: 'code' as const, title: id, text: 'export const X = 1;\n', revision: corpus.commit, scope });
  const Q = 'After how many minutes does the kiln timer ring?', unsure = ['a_cited_document_names_a_file_that_could_not_be_checked'];
  // The same reader asks two indexes. One holds the file where this reader may not look, the other does not have it at all.
  const [has, lacks] = [[code('src/kiln.ts', 'board')], [code('src/other.ts', 'board')]].map((x) => build(':memory:', [...x, code('src/open.ts'), doc]));
  for (const b of [has!, lacks!]) b.store.putTree({ ...LIST, commit: corpus.commit, paths: ['src/kiln.ts', 'src/open.ts'] }, CTX);
  const [x, y] = [await ask(Q, has!.options), await ask(Q, lacks!.options)];
  assert.deepEqual([x.status, x.notes], ['answered', unsure]);
  assert.deepEqual(x, y);
  assert.ok(!JSON.stringify([x.notes, x.leads, x.conflicts]).includes('kiln.ts'));

  const b = build(':memory:', [code('src/open.ts'), doc]);
  b.store.putTree({ ...LIST, commit: corpus.commit, paths: ['src/open.ts'] }, CTX);
  assert.deepEqual((await ask(Q, b.options)).notes, ['a_cited_document_names_a_file_that_is_not_there']);
  // The code is withdrawn. The answer from the document may stay, and what it says about the code may not.
  b.state.ledger = withdraw(b.state.ledger, 'src_repo');
  assert.deepEqual((await ask(Q, b.options)).notes, unsure);
  b.state.ledger = withdraw(b.state.ledger, 'src_kiln');
  const last = await ask(Q, b.options);
  assert.deepEqual([last.status, last.claims, last.notes], ['abstained', [], []]);
});

test('an answer from the cache gets the note of now', async () => {
  const doc = { id: 'kiln', lane: 'research' as const, title: 'kiln', text: '# Kiln\n\nThe kiln timer in src/kiln.ts rings after 12 minutes.\n', observedAt: '2026-01-10T00:00:00Z' };
  const b = build(':memory:', [doc]), go = () => ask('After how many minutes does the kiln timer ring?', b.options);
  b.store.putDecisions(decide('src_repo', corpus.commit, '2026-01-20T00:00:00Z')); b.store.putTree({ ...LIST, commit: corpus.commit, paths: ['src/open.ts'] }, CTX);
  assert.deepEqual((await go()).notes, ['a_cited_document_names_a_file_that_is_not_there']);
  b.state.now = '2026-01-21T00:00:00Z';
  assert.deepEqual((await go()).notes, ['a_cited_document_names_a_file_that_could_not_be_checked']);
  // The other way round: an approval that starts later ends the doubt, and the old note does not stay beside the new one.
  const c = build(':memory:', [doc]), later = () => ask('After how many minutes does the kiln timer ring?', c.options), from = decide('src_repo', corpus.commit).map((d) => ({ ...d, decidedAt: d.use === 'retrieval' ? '2026-01-18T00:00:00Z' : d.decidedAt }));
  c.store.putDecisions(from); c.store.putTree({ ...LIST, commit: corpus.commit, paths: ['src/open.ts'] }, { ...CTX, now: '2026-01-19T00:00:00Z' });
  assert.deepEqual((await later()).notes, ['a_cited_document_names_a_file_that_could_not_be_checked']);
  c.state.now = '2026-01-19T00:00:00Z';
  assert.deepEqual((await later()).notes, ['a_cited_document_names_a_file_that_is_not_there']);
});

test('ten thousand files are looked at in well under a second', () => {
  const s = index([...hidden(10_000), row('src/open.ts')]), t = performance.now();
  assert.equal(s.hasCode(of()), true); assert.equal(s.hasCode(of(), 'src/none.ts'), false);
  const ms = performance.now() - t; assert.ok(ms < 1000, `${Math.round(ms)} ms`);
});

test('a tree does not disclose suspended or potentially withdrawn files outside the index', () => {
  const rows = [row('src/open.ts')];
  const paths = ['src/open.ts', 'assets/held.py'];
  const suspended = index(rows);
  suspended.putTree({ ...LIST, paths }, CTX);
  suspended.suspend(['assets/held.py'], NOW);
  assert.deepEqual(['assets/held.py', 'assets/absent.py', 'src/open.ts'].map((name) => suspended.codePath(of(), name)), ['unknown', 'unknown', 'present']);
  suspended.close();

  const withdrawn = index(rows);
  withdrawn.putTree({ ...LIST, paths }, CTX);
  const ledger = appendRevocation([], { sourceKey: 'src_copied_bytes', contentDigest: sha256('synthetic blob'), uses: ['retrieval'],
    reason: 'synthetic withdrawal', actor: 'owner', at: '2026-01-15T11:59:00Z' });
  assert.deepEqual(['assets/held.py', 'assets/absent.py', 'src/open.ts'].map((name) => withdrawn.codePath(of({ ledger }), name)), ['unknown', 'unknown', 'present']);
  withdrawn.close();
});

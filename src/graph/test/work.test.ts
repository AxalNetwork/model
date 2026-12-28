/** How much work a build and a question do, counted and not timed, and that doing less of it gives the same answer. */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { AxalError, digestOf, openDatabase } from '#shared';
import { buildGraph } from '../build.ts';
import { BuildCache, extractAll, type Input } from '../cache.ts';
import { matchPath, PathIndex } from '../compose.ts';
import { STUDIOOS_CONVENTIONS } from '../conventions.ts';
import type { FactSymbol } from '../facts.ts';
import { World, type Edge } from '../link.ts';
import { describeContent, EDGE_SELECT, GraphWriter, insertRows } from '../store.ts';
import { clock, manifestOf, Workbench, type Tree } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());

/** Statements that `work` sends to any database. */
async function statements<T>(work: () => T | Promise<T>): Promise<{ result: T; sent: string[] }> {
  const { prepare } = DatabaseSync.prototype;
  const sent: string[] = [];
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) { sent.push(sql); return prepare.call(this, sql); };
  try { return { result: await work(), sent }; } finally { DatabaseSync.prototype.prepare = prepare; }
}
const dump = (path: string): unknown[] => {
  const db = openDatabase(path, { clock, readOnly: true });
  try {
    return [db.all(`${EDGE_SELECT} ORDER BY 7, 8, 10, 11, 1, 2, 3, 4, 6`), db.all('SELECT i.text, name, q, kind, exported, l1, l2, b1, b2 FROM nodes n JOIN names i ON i.id = n.id ORDER BY 1'),
      db.all('SELECT p.text, blob, status, role, digest, dynamic_calls, problems FROM files f JOIN names p ON p.id = f.path ORDER BY 1'), db.all('SELECT * FROM info ORDER BY 1')];
  } finally { db.close(); }
};
/** One hub that every other file uses, and a test for each of them. */
const wide = (files: number, hub = 'export const hub = () => 1;\n'): Tree => {
  const tree: Tree = { 'src/hub.ts': hub };
  for (let i = 0; i < files; i += 1) { tree[`src/m${i}.ts`] = `import { hub } from './hub.ts';\nexport const f${i} = () => hub();\n`; tree[`test/m${i}.test.ts`] = `import { f${i} } from '../src/m${i}.ts';\nf${i}();\n`; }
  return tree;
};

const edge = (over: Partial<Edge> = {}): Edge => ({ kind: 'calls', from: 'a.ts#f', to: 'b.ts#g', label: 'g', resolution: 'resolved', reason: null, span: [1, 2, 3, 4], ...over });
const symbol = (q: string): FactSymbol => ({ q, name: q, kind: 'function', exported: true, span: [1, 1, 0, 9] }) as FactSymbol;

test('the short way to a content digest gives the canonical digest, also for text that needs escapes', () => {
  for (const text of ['plain', '"quoted" \\ back', 'tab\tline\nnul\u0000one\u0001', 'é ü \u2028 \u{1f600}', 'written as \\ud800 in the source', '\\\\ud83d']) {
    const [symbols, edges] = [[symbol(text), symbol('x')], [edge({ label: text }), edge({ to: null, resolution: 'unresolved', reason: text }), edge({ from: text })]];
    const content = describeContent(symbols, edges, 7);
    assert.equal(content.digest, digestOf([symbols.map((item) => [item.q, item.kind, item.exported, ...item.span]), edges, 7]), text);
    assert.deepEqual(JSON.parse(content.edges), edges);
  }
});

test('a value without a canonical form is still refused', () => {
  const refused = (error: AxalError): boolean => error.code === 'NOT_CANONICAL';
  assert.throws(() => describeContent([], [edge({ label: 'half \ud800' })], 0), refused);
  assert.throws(() => describeContent([symbol('half \udfff')], [], 0), refused);
  assert.throws(() => describeContent([], [edge({ span: [1, 1, Number.NaN, 2] })], 0), refused);
  assert.throws(() => describeContent([], [edge({ label: undefined as unknown as string })], 0), refused);
  assert.throws(() => describeContent([], [], Number.POSITIVE_INFINITY), refused);
});

test('rows go in by the thousand, unchanged, and a lost one stops the build', async () => {
  const db = openDatabase(':memory:', { clock });
  db.run('CREATE TABLE t (a INTEGER NOT NULL, b TEXT) STRICT');
  const rows: [number, string | null][] = Array.from({ length: 2500 }, (_, i) => [i, i % 3 ? `text ${i}\u0000after` : null]);
  const { sent } = await statements(() => { insertRows(db, 'INSERT INTO t', 2, rows, 't'); });
  assert.equal(sent.length, 3);
  assert.deepEqual(db.all('SELECT a, hex(b) AS b FROM t ORDER BY a').map((row) => [row['a'], row['b']]), rows.map(([a, b]) => [a, Buffer.from(b ?? '').toString('hex').toUpperCase()]));
  assert.throws(() => insertRows(db, 'INSERT INTO t', 2, [[1, 'a'], [2]], 't'), (error: AxalError) => error.code === 'GRAPH_ROWS_LOST');
  assert.throws(() => insertRows({ run: () => ({ changes: 1 }) }, 'INSERT INTO t', 2, rows.slice(0, 2), 't'), (error: AxalError) => error.code === 'GRAPH_ROWS_LOST');
  db.close();
});

test('a build does not ask the database about each file, and linking in groups gives the rows of a clean build', async () => {
  const [small, large] = [await statements(() => bench.build(wide(20))), await statements(() => bench.build(wide(320), { cache: 'wide' }))];
  // 41 and 641 files, linked 200 at a time: three more reads of facts, and four more inserts of a thousand rows at most.
  assert.ok(large.sent.length - small.sent.length <= 8, `${small.sent.length} and ${large.sent.length} statements`);
  const changed = wide(320, 'export const other = 1;\nexport const hub = () => 2;\n');
  const forward = await bench.build(changed, { cache: 'wide', previous: large.result.path });
  const clean = await bench.build(changed);
  assert.deepEqual([forward.stats.parsed, forward.stats.linked, forward.stats.rewritten], [1, 1, 1]);
  assert.equal(forward.info.digest, clean.info.digest);
  assert.deepEqual(dump(forward.path), dump(clean.path));
  // Without the hub every module has to be linked again, over several groups.
  const { 'src/hub.ts': _, ...rest } = changed;
  const without = await bench.build(rest, { cache: 'wide', previous: forward.path });
  assert.deepEqual([without.stats.linked, without.stats.removed], [320, 1]);
  assert.deepEqual(dump(without.path), dump((await bench.build(rest)).path));
});

test('a build that stops keeps the links it saved, each saved once, and the next one goes on from them', async () => {
  const [tree, files] = [wide(520), 1041];
  const changed = Object.fromEntries(Object.entries(tree).map(([path, text]) => [path, `${text}export const more = () => 1;\n`]));
  const first = await bench.build(tree, { cache: 'stopped' });
  const { add, whole } = GraphWriter.prototype;
  const stop = (): never => { throw new Error('stopped here'); };
  const stopped = async (): Promise<number> => {
    const { sent } = await statements(() => assert.rejects(bench.build(changed, { cache: 'stopped', previous: first.path }), /stopped here/));
    return sent.filter((sql) => sql.startsWith('INSERT OR REPLACE INTO links')).reduce((sum, sql) => sum + sql.split('(?').length - 1, 0);
  };
  try {
    // In the sixth group of 200, when the first 1,000 entries are saved.
    let added = 0;
    GraphWriter.prototype.add = function (this: GraphWriter, ...given) { added += 1; if (added > 1030) stop(); add.apply(this, given); };
    assert.equal(await stopped(), 1000);
    GraphWriter.prototype.add = add;
    GraphWriter.prototype.whole = stop;
    assert.equal(await stopped(), files - 1000);
  } finally { Object.assign(GraphWriter.prototype, { add, whole }); }
  const resumed = await bench.build(changed, { cache: 'stopped', previous: first.path });
  assert.deepEqual([resumed.stats.parsed, resumed.stats.linked, resumed.stats.rewritten], [0, 0, files]);
  const clean = await statements(() => bench.build(changed));
  assert.deepEqual(dump(resumed.path), dump(clean.result.path));
  assert.equal(clean.sent.filter((sql) => sql.startsWith('INSERT OR REPLACE INTO links')).length, 2);
});

test('a file that leaves the index leaves no content behind, and facts that are gone are an error', async () => {
  const tree = wide(3);
  const first = await bench.build(tree, { cache: 'left' });
  const manifest = manifestOf(tree);
  const without = { ...manifest, digest: digestOf('without'), entries: manifest.entries.map((entry) => (entry.path === 'src/m1.ts' ? { ...entry, contentSha256: null } : entry)) };
  const blobs = new Map(manifest.entries.map((entry) => [entry.blob, Buffer.from(tree[entry.path]!)]));
  const build = async (name: string, previousPath: string | null): Promise<string> => {
    const outPath = join(bench.root, `left-${name}.db`);
    await buildGraph({ manifest: without, clock, cachePath: join(bench.root, `${previousPath ? 'left' : 'cache-of-clean'}.db`), previousPath, outPath, workers: 1, source: { readBlobs: async (ids, onBlob) => { for (const id of ids) onBlob(id, blobs.get(id)!); } } });
    return outPath;
  };
  assert.deepEqual(dump(await build('forward', first.path)), dump(await build('clean', null)));
  const cache = new BuildCache(join(bench.root, 'left.db'), clock);
  assert.throws(() => cache.uses(['no such key']), (error: AxalError) => error.code === 'GRAPH_CACHE_INCOMPLETE');
  cache.close();
});

test('a graph with a NUL character in a name can be brought forward', async () => {
  const tree: Tree = { 'src/a.ts': "import x from './q\\0one';\nimport y from './q\\0two';\nexport const z = () => x(y);\n" };
  const first = await bench.build(tree, { cache: 'nul' });
  const changed = { ...tree, 'src/a.ts': `${tree['src/a.ts']}export const v = 1;\n` };
  const forward = await bench.build(changed, { cache: 'nul', previous: first.path });
  assert.deepEqual(dump(forward.path), dump((await bench.build(changed)).path));
});

test('the same manifest and indexer give the earlier graph without any work, and nothing else does', async () => {
  const tree = wide(3);
  const first = await bench.build(tree, { cache: 'again' });
  const cachePath = join(bench.root, 'never-made.db');
  const again = async (over: Partial<Parameters<typeof buildGraph>[0]> = {}): Promise<Awaited<ReturnType<typeof buildGraph>> & { read: number; path: string }> => {
    let read = 0;
    const path = join(bench.root, `again-${over.outPath ?? 'same'}.db`);
    const blobs = new Map(manifestOf(tree).entries.map((entry) => [entry.blob, Buffer.from(tree[entry.path]!)]));
    const built = await buildGraph({ manifest: manifestOf(tree), clock, cachePath, previousPath: first.path, workers: 1, source: { readBlobs: async (ids, onBlob) => { for (const id of ids) { read += 1; onBlob(id, blobs.get(id)!); } } }, ...over, outPath: path });
    return { ...built, read, path };
  };
  const same = await again();
  assert.deepEqual([same.read, same.stats.files, same.stats.edges, existsSync(cachePath)], [0, first.stats.files, first.stats.edges, false]);
  assert.deepEqual(same.info, first.info);
  assert.deepEqual(dump(same.path), dump(first.path));
  const other = await again({ outPath: 'conventions', conventions: { ...STUDIOOS_CONVENTIONS, generated: [] } });
  assert.deepEqual([other.read > 0, other.info.indexerVersion === first.info.indexerVersion], [true, false]);
  // The same files at another commit have the same content and another header.
  const [commit, manifestDigest] = ['f'.repeat(40), digestOf('other')];
  assert.equal((await again({ outPath: 'commit', manifest: { ...manifestOf(tree), commit } })).info.commit, commit);
  assert.equal((await again({ outPath: 'repository', manifest: { ...manifestOf(tree), repository: 'fixture/other' } })).info.repository, 'fixture/other');
  assert.equal((await again({ outPath: 'digest', manifest: { ...manifestOf(tree), digest: manifestDigest } })).info.manifestDigest, manifestDigest);
});

test('a graph with another schema is neither copied nor brought forward', async () => {
  const tree = wide(3);
  const first = await bench.build(tree, { cache: 'schema' });
  const old = join(bench.root, 'other-schema.db');
  copyFileSync(first.path, old);
  const db = openDatabase(old, { clock });
  db.run("UPDATE info SET value = 'another' WHERE key = 'schemaVersion'");
  db.close();
  const again = await bench.build(tree, { cache: 'schema', previous: old });
  assert.equal(again.stats.rewritten, first.stats.files);
  assert.deepEqual(dump(again.path), dump(first.path));
});

test('a traversal reads what it needs of the files once, not once for each file it reaches', async () => {
  const { graph } = await bench.build(wide(60));
  const cold = await statements(() => graph.impactedFiles(['src/hub.ts']));
  assert.equal(cold.result.results.length, 121);
  const warm = await statements(() => [graph.impactedFiles(['src/hub.ts']).results.length, graph.applicableTests(['src/hub.ts']).results.length]);
  assert.deepEqual(warm.result, [121, 60]);
  assert.ok(cold.sent.length <= 12, `${cold.sent.length} statements`);
  // A test that is itself changed is an answer, and it is not a source file that is.
  assert.deepEqual(graph.applicableTests(['test/m1.test.ts']).results.map(({ path, distance }) => [path, distance]), [['test/m1.test.ts', 0]]);
  // For each of the two: the place of the changed file, asked twice.
  assert.equal(warm.sent.length, 4);
});

test('a traversal still states the status of each file and what it could not follow', async () => {
  const { graph } = await bench.build({ 'src/hub.ts': 'export const hub = (value: any) => { value.a(); value.b(); };\n', 'scripts/use.ts': "import { hub } from '../src/hub.ts';\nhub(1);\n", 'src/broken.ts': 'export const = ;\n' });
  const impact = graph.impactedFiles(['src/hub.ts']);
  assert.deepEqual(impact.results.map(({ path, status }) => [path, status]), [['src/hub.ts', 'production'], ['scripts/use.ts', 'development-only']]);
  assert.deepEqual(impact.gaps.map(({ reason, count }) => [reason, count]), [['files that could not be parsed completely', 1], ['calls inside the changed files on values whose type is not stated', 2]]);
  assert.deepEqual(graph.impactedFiles(['scripts/use.ts']).results.map(({ path, status, distance }) => [path, status, distance]), [['scripts/use.ts', 'development-only', 0]]);
});

test('extraction gives up its hold on the text of the files', async () => {
  const inputs: Input[] = [{ key: 'a', kind: 'typescript', text: 'export const a = 1;\n' }, { key: 'b', kind: 'sql', text: 'SELECT 1;\n' }];
  const rows: string[] = [];
  await extractAll(inputs, (found) => rows.push(...found.map(([key]) => key)), { workers: 1 });
  assert.deepEqual([rows.sort(), inputs.length], [['a', 'b'], 0]);
});

test('an index of path patterns leaves out only patterns that cannot match', () => {
  const parts = ['a', 'b', 'c', ':id', ':id?', '*', ':n{[0-9]+}', 'a\u0001'];
  const patterns = ['/', ...parts.flatMap((x) => [`/${x}`, ...parts.flatMap((y) => [`/${x}/${y}`, `${x}/${y}/`, ...parts.map((z) => `/${x}/${y}/${z}`)])])];
  const index = new PathIndex(patterns.map((path, place) => ({ path, place })), (item) => item.path);
  const urls = ['/', '/a', '/a/b', '/a/b/', '/a/b/c', '/a/7/c', '/c/c/7', '/q/b', '/a/\u0001', '/a\u0001/b', '/a/:id', '/:id/b/*', '//a//b'];
  for (const url of urls) {
    const wanted = patterns.flatMap((path, place) => (path === url || matchPath(path, url) === 2 ? [place] : []));
    assert.deepEqual(index.surely(url).filter(({ path }) => path === url || matchPath(path, url) === 2).map(({ place }) => place), wanted, url);
    assert.deepEqual(index.candidates(url).filter(({ path }) => matchPath(path, url)).map(({ place }) => place), patterns.flatMap((path, place) => (matchPath(path, url) ? [place] : [])), url);
  }
  const literal = new PathIndex(Array.from({ length: 1000 }, (_, i) => `/api/r${i}/:id`), (path) => path);
  assert.deepEqual(literal.surely('/api/r7/1'), ['/api/r7/:id']);
});

test('a generated module is worked out once', () => {
  const [{ path, writtenBy, reexports }] = STUDIOOS_CONVENTIONS.generated.filter((entry) => entry.reexports) as [Required<(typeof STUDIOOS_CONVENTIONS)['generated'][number]>];
  const file = (name: string): { path: string; language: string; role: string; provenance: string; indexed: boolean } => ({ path: name, language: 'javascript', role: 'source', provenance: 'authored', indexed: true });
  const world = new World([file(writtenBy), file(`${reexports.directory}/one${reexports.extension}`)], () => null, STUDIOOS_CONVENTIONS);
  assert.equal(world.head(path)!.imports.length, 1);
  assert.equal(world.head(path), world.virtual(path));
  assert.equal(new World([], () => null, STUDIOOS_CONVENTIONS).virtual(path), null);
});

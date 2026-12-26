import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { digestOf } from '#shared';
import { join } from 'node:path';
import { buildGraph } from '../build.ts';
import { Graph } from '../query.ts';
import { gitBlobId } from '../../mirror/index.ts';
import { clock, manifestOf, Workbench, type Tree } from './helpers.ts';
const bench = new Workbench();
after(() => bench.remove());

const CYCLE: Tree = {
  'src/a.ts': "export * from './b';\nexport * from './c';\n",
  'src/b.ts': "export * from './a';\n",
  'src/c.ts': 'export const n = () => 1;\n',
  'src/m1.ts': "import { n } from './a';\nexport const one = () => n();\n",
  'src/m2.ts': "import { n } from './b';\nexport const two = () => n();\n",
};
test('R1a a name behind a circular re-export resolves whoever asks first', async () => {
  const { graph } = await bench.build(CYCLE);
  const found = graph.callers('src/c.ts#n');
  assert.deepEqual(found.results.map((e) => e.from), ['src/m1.ts#one', 'src/m2.ts#two'], JSON.stringify(found.gaps));
});
test('R1b the incremental graph equals the clean one with a circular re-export', async () => {
  const { 'src/m1.ts': _m1, ...without } = CYCLE;
  const first = await bench.build(without, { cache: 'cyc' });
  const forward = await bench.build(CYCLE, { cache: 'cyc', previous: first.path });
  const clean = await bench.build(CYCLE);
  assert.equal(forward.info.digest, clean.info.digest, JSON.stringify([forward, clean].map((g) => g.graph.callers('src/c.ts#n').results.map((e) => e.from))));
});
test('R2a a test with a computed import is reported as a gap of test selection', async () => {
  const { graph } = await bench.build({ 'src/a.ts': 'export const a = 1;\n', 'test/all.test.ts': "import { readdirSync } from 'node:fs';\nfor (const f of readdirSync('src')) { const m = await import(`../src/${f}`); m.a; }\n" });
  const r = graph.applicableTests(['src/a.ts']);
  assert.ok(r.gaps.length > 0, JSON.stringify([r.outcome, r.results, r.gaps, r.truncated]));
});
test('R2b an excluded source file is reported as a gap of impact', async () => {
  const tree: Tree = { 'src/a.ts': 'export const a = 1;\n', 'src/big.ts': "import { a } from './a';\nexport const b = a;\n" };
  const manifest = manifestOf(tree);
  const entry = manifest.entries.find((e) => e.path === 'src/big.ts')!;
  entry.contentSha256 = null; entry.exclusion = { code: 'too-large', detail: '' };
  const { digest: _d, ...body } = manifest; manifest.digest = digestOf(body);
  const out = join(bench.root, 'excl.db');
  await buildGraph({ manifest, clock, outPath: out, cachePath: join(bench.root, 'excl-cache.db'), workers: 1, source: { readBlobs: async (ids, on) => { for (const id of ids) on(id, Buffer.from(Object.values(tree).find((t) => gitBlobId(Buffer.from(t)) === id)!)); } } });
  const graph = new Graph(out, clock);
  try { const r = graph.impactedFiles(['src/a.ts']); assert.ok(r.gaps.some((g) => /excluded/.test(g.reason)), JSON.stringify([r.results.map((x) => x.path), r.gaps, r.truncated])); } finally { graph.close(); }
});
test('R2c a file that could not be parsed is reported as a gap of impact', async () => {
  const { graph } = await bench.build({ 'app/a.py': 'A = 1\n', 'app/b.py': 'from app.a import A\nprint "x"\n' });
  const r = graph.impactedFiles(['app/a.py']);
  assert.ok(r.results.some((x) => x.path === 'app/b.py') || r.gaps.length > 0, JSON.stringify([r.results.map((x) => x.path), r.gaps]));
});
test('R3 a search cut off at its depth does not answer "not-found" without a gap', async () => {
  const { graph } = await bench.build({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': "import { a } from './a';\nexport const b = a;\n", 'src/c.ts': "import { b } from './b';\nexport const c = b;\n", 'src/d.ts': "import { c } from './c';\nexport const d = c;\n", 'test/d.test.ts': "import { d } from '../src/d';\nd;\n" });
  assert.equal(graph.applicableTests(['src/a.ts'], 9).results.length, 1);
  const r = graph.applicableTests(['src/a.ts']);
  assert.ok(r.outcome !== 'not-found' || r.truncated || r.gaps.length > 0, JSON.stringify([r.outcome, r.results, r.gaps, r.truncated]));
});
test('R4 table history says when readers were left out', async () => {
  const tree: Tree = { 'cloudflare-worker/sql/migrations/001_t.sql': 'CREATE TABLE t (id TEXT);\n' };
  for (let i = 0; i < 700; i += 1) tree[`src/r${i}.ts`] = `export const f${i} = (db: any) => db.prepare('SELECT id FROM t').all();\n`;
  const { graph } = await bench.build(tree);
  const r = graph.tableHistory('t');
  assert.ok(r.truncated || r.results.length === 701, `${r.results.length} results of 701, truncated=${r.truncated}, gaps=${JSON.stringify(r.gaps)}`);
});

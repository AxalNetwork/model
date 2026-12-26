import assert from 'node:assert/strict';
import { test } from 'node:test';
import { structureBlocks } from '../structure.ts';

const cut = (path: string, text: string) => structureBlocks(path, text)!.map((b) => ({ lines: b.locator.kind === 'lines' ? [b.locator.start, b.locator.end] : [], name: b.heading.join(' > '), text: b.text }));
const find = (bs: ReturnType<typeof cut>, name: string) => bs.filter((b) => b.name === name);

test('a route, its comment and its handler are one passage named after the route', () => {
  const src = "import { Hono } from 'hono';\nconst app = new Hono();\n\n// Ends a session.\napp.delete('/sessions/:id', async (c) => {\n  return c.json({ ok: true });\n});\n\nexport default app;\n";
  const [r] = find(cut('src/a.ts', src), 'DELETE /sessions/:id');
  assert.deepEqual(r!.lines, [4, 7]);
  assert.match(r!.text, /^\/\/ Ends a session/);
});

test('every piece is exactly the lines that it cites, and no code line is lost', () => {
  const body = Array.from({ length: 90 }, (_, i) => `  const step${i} = await run(${i}, 'a text that takes some room');`).join('\n');
  const src = `/** Header. */\n\nexport async function long(run) {\n${body}\n  return 1;\n}\nconst A = 1;\nconst B = 2;\n\nclass K {\n  one() { return 1; }\n}\n`;
  for (const path of ['src/a.ts', 'src/a.jsx']) {
    const lines = src.split('\n'), bs = cut(path, src), seen = new Set<number>();
    for (const b of bs) { assert.equal(b.text, lines.slice(b.lines[0]! - 1, b.lines[1]).join('\n')); for (let i = b.lines[0]!; i <= b.lines[1]!; i++) { assert.ok(!seen.has(i), `line ${i} twice`); seen.add(i); } }
    lines.forEach((l, i) => { if (/[a-z]/i.test(l)) assert.ok(seen.has(i + 1), `line ${i + 1} is missing: ${l}`); });
    assert.ok(bs.filter((b) => b.name.startsWith('long')).length > 3 && bs.every((b) => b.text.length <= 1700));
    assert.deepEqual(find(bs, 'A B')[0]!.lines, [96, 97], 'constants on touching lines stay together');
  }
});

test('a file that does not parse is still cut, and nothing in it runs', () => {
  const bs = cut('src/bad.ts', 'export const a = ;\nprocess.exit(3)\nfunction (\n');
  assert.ok(bs.length >= 1);
});

test('SQL is cut at its statements, and a trigger keeps its body', () => {
  const src = '-- Keeps visits.\nCREATE TABLE IF NOT EXISTS visits (\n  id INTEGER\n);\nCREATE INDEX visits_at ON visits(id);\nCREATE TRIGGER t1 AFTER INSERT ON visits BEGIN\n  UPDATE visits SET id = 1;\n  DELETE FROM old;\nEND;\n';
  const bs = cut('m/1.sql', src);
  assert.deepEqual(bs.map((b) => [b.name, ...b.lines]), [['visits', 1, 4], ['visits_at', 5, 5], ['t1', 6, 9]]);
});

test('a short workflow stays whole, so its schedule stays beside its purpose', () => {
  const src = '# Reports late claims.\nname: claims\non:\n  schedule:\n    - cron: "5 * * * *"\njobs:\n  a:\n    steps:\n      - run: node x.mjs\n';
  const bs = cut('.github/workflows/c.yml', src);
  assert.equal(bs.length, 1);
  assert.match(bs[0]!.text, /late claims[\s\S]*cron/);
});

test('Python is cut at definitions, with decorators and comments', () => {
  const src = 'import os\n\nLIMIT = 5\n\n\n# Cleans names.\n@cached\ndef clean(x):\n    return x\n\n\nclass A:\n    def b(self):\n        pass\n';
  assert.deepEqual(cut('a.py', src).map((b) => [b.name, ...b.lines]), [['', 1, 1], ['LIMIT', 3, 3], ['clean', 6, 9], ['A', 12, 14]]);
});

test('a kind of file without a rule is left to the caller', () => { assert.equal(structureBlocks('a.css', 'a{}'), null); });

test('a file with line ends that Git does not count is cut without its structure, and never in the wrong place', () => {
  for (const t of ['const a = 1;\rfunction b() {}\n', 'const sep = "a\u2028b";\nexport function first() {}\n']) assert.equal(structureBlocks('a.ts', t), null);
  assert.ok(structureBlocks('a.ts', 'const a = 1;\r\nfunction b() {}\r\n'));
});

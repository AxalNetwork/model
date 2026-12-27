/** The review packets send a reviewer to tests by name, so each name has to exist exactly once. */
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('every test that a review packet names exists', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const rows = readFileSync(`${root}docs/integration/REVIEW.md`, 'utf8').split('\n').filter((l) => l.startsWith('| '));
  const names = rows.flatMap((l) => [...l.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
  assert.ok(names.length > 40, `${names.length} names`);
  const source = globSync('{security,src,test,drills,packages}/**/*.test.ts', { cwd: root, exclude: (f) => f.includes('node_modules') }).map((f) => readFileSync(root + f, 'utf8')).join('\n');
  for (const name of names) assert.equal(source.split(`test('${name}'`).length, 2, name);
});

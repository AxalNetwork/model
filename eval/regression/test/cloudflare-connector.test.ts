/**
 * Runs the tests of `packages/cloudflare-connector`. The root test script does not look in `packages/`
 * yet (asked on #2). When it does, this file adds nothing and can be deleted.
 */
import { globSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../../', import.meta.url);
const found = globSync('packages/cloudflare-connector/**/*.test.ts', { cwd: root }).sort();
if (!readFileSync(new URL('package.json', root), 'utf8').includes('packages/')) {
  for (const file of found) await import(new URL(file, root).href);
}
test('the connector has tests to run', () => { if (found.length === 0) throw new Error('no test was found'); });

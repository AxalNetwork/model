import assert from 'node:assert/strict';
import { test } from 'node:test';
import { componentOf, drift } from '../index.ts';
import type { Manifest, ManifestEntry, PathStatus } from '../index.ts';

const entry = (path: string, blob: string, status: PathStatus, gates: ManifestEntry['gates'] = []): ManifestEntry => ({
  path, mode: '100644', blob: blob.repeat(40), size: 1, language: null, status, role: 'source', provenance: 'authored', shipping: 'none', unit: null, rule: 'r', reason: `rule for ${status}`, evidence: [], gates, contentSha256: null, exclusion: null,
});
const manifest = (commit: string, entries: ManifestEntry[], over: Partial<Manifest> = {}): Manifest => ({
  schemaVersion: 'axal.source-manifest/1' as Manifest['schemaVersion'], repository: 'o/r', commit: commit.repeat(40), tree: '', policyVersion: 'p', policyDigest: 'sha256:p' as Manifest['policyDigest'],
  entries, counts: {} as Manifest['counts'], digest: `sha256:${commit}` as Manifest['digest'], ...over,
});
const gate = (value: string): ManifestEntry['gates'] => [{ name: 'CALLS_ENABLED', value, path: 'wrangler.toml', line: 3 }];

test('new, changed, removed and reclassified paths are told apart', () => {
  const out = drift(
    manifest('a', [entry('w/src/routes/a.ts', '1', 'production'), entry('w/src/routes/b.ts', '2', 'production'), entry('w/src/routes/same.ts', '3', 'production'), entry('old/x.ts', '4', 'production'), entry('gone.ts', '5', 'staged')]),
    manifest('b', [entry('w/src/routes/a.ts', '9', 'production'), entry('w/src/routes/b.ts', '2', 'staged'), entry('w/src/routes/same.ts', '3', 'production'), entry('old/x.ts', '6', 'archived'), entry('w/src/routes/new.ts', '7', 'preview')]),
  );
  assert.deepEqual(out.paths.map(({ path, change, lifecycle, was }) => [path, change, lifecycle, was]), [
    ['gone.ts', 'removed', 'experimental', null],
    ['old/x.ts', 'changed', 'deprecated', 'production'],
    ['w/src/routes/a.ts', 'changed', 'shipped', null],
    ['w/src/routes/b.ts', 'reclassified', 'experimental', 'production'],
    ['w/src/routes/new.ts', 'new', 'experimental', null],
  ]);
  assert.deepEqual(out.components.find((item) => item.component === 'w/src/routes'), { component: 'w/src/routes', new: 1, changed: 1, removed: 0, reclassified: 1, lifecycles: { shipped: 1, experimental: 2 } });
  assert.deepEqual(out.standing, { shipped: 2, experimental: 2, deprecated: 1, development: 0, generated: 0, unknown: 0 });
});

test('a switch that several files share is reported once, and only when its value moved', () => {
  const at = (value: string) => [entry('a.ts', '1', 'production', gate(value)), entry('b.ts', '2', 'production', gate(value))];
  assert.deepEqual(drift(manifest('a', at('false')), manifest('b', at('true'))).gates, [{ path: 'a.ts', gate: 'CALLS_ENABLED', before: 'false', after: 'true' }]);
  assert.deepEqual(drift(manifest('a', at('true')), manifest('b', at('true'))).gates, []);
});

test('a change of rules is said, and two repositories are never compared', () => {
  assert.equal(drift(manifest('a', []), manifest('b', [], { policyDigest: 'sha256:q' as Manifest['policyDigest'] })).policyChanged, true);
  assert.throws(() => drift(manifest('a', []), manifest('b', [], { repository: 'o/other' })), { code: 'DRIFT_REPOSITORY' });
});

test('a component is the folder a person would name', () => {
  assert.deepEqual(['wrangler.toml', 'scripts/ci/x.ts', 'cloudflare-worker/src/routes/deep/x.ts', 'cloudflare-worker/src/index.ts', 'documentation/architecture/a/b.md'].map(componentOf),
    ['(root)', 'scripts/ci', 'cloudflare-worker/src/routes', 'cloudflare-worker/src', 'documentation/architecture']);
});

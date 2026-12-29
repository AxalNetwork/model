import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildManifest, verifyManifest } from '../manifest.ts';
import { AxalError } from '#shared';
import { ReadOnlyGit } from '../git.ts';
import { freshness, sync } from '../sync.ts';
import { STUDIOOS_POLICY } from '../policy.ts';
import type { Manifest } from '../contract.ts';
import { Upstream, studioosEvidence, type Files } from './helpers.ts';

const cleanup: Upstream[] = [];
const upstream = (files?: Files): Upstream => { const repo = new Upstream(files); cleanup.push(repo); return repo; };
after(() => cleanup.forEach((repo) => repo.remove()));

async function indexed(repo: Upstream, previous: Manifest | null = null) {
  const git = repo.mirror();
  const policy = repo.policy();
  const synced = sync(git, policy, previous?.commit ?? null, null);
  return { git, policy, synced, ...(await buildManifest({ git, policy, commit: synced.commit, previous })) };
}
const entry = (manifest: Manifest, path: string) => {
  const found = manifest.entries.find((candidate) => candidate.path === path);
  assert.ok(found, `${path} is not in the manifest`);
  return found;
};

describe('read-only git', () => {
  it('refuses every subcommand that could write, check out or push', () => {
    const git = new ReadOnlyGit({ gitDir: '/nonexistent' });
    const run = (git as unknown as { run(args: string[]): unknown }).run.bind(git);
    for (const command of ['push', 'checkout', 'commit', 'merge', 'worktree', 'config', 'submodule', 'lfs', 'gc', 'clone', 'update-ref']) {
      assert.throws(() => run([command]), (error: unknown) => error instanceof AxalError && error.code === 'GIT_SUBCOMMAND_REFUSED');
    }
  });

  it('refuses local and helper transports unless a test opts in', () => {
    const repo = upstream({ 'a.md': 'a' });
    const git = new ReadOnlyGit({ gitDir: repo.mirrorDir });
    git.init();
    assert.throws(() => git.resolveRemote(repo.dir, null), AxalError);
    assert.throws(() => git.resolveRemote(`ext::sh -c touch% ${repo.root}/owned`, null), AxalError);
    assert.ok(!existsSync(join(repo.root, 'owned')));
  });

  it('refuses branch names that are options, ranges or refspecs', () => {
    const git = upstream({ 'a.md': 'a' }).mirror();
    for (const name of ['--upload-pack=x', 'a..b', 'a:b', 'a b', '+main', 'x@{1}', 'a.lock']) {
      assert.throws(() => git.fetchBranch('unused', name, null), (error: unknown) => error instanceof AxalError && error.code === 'BRANCH_NAME_REFUSED', name);
    }
  });

  it('runs no hook and leaves no working tree', async () => {
    const repo = upstream({ 'scripts/run.sh': 'touch owned' });
    const git = repo.mirror();
    git.init();
    mkdirSync(join(repo.mirrorDir, 'hooks'), { recursive: true });
    for (const hook of ['reference-transaction', 'post-checkout', 'pre-auto-gc']) {
      const path = join(repo.mirrorDir, 'hooks', hook);
      writeFileSync(path, `#!/bin/sh\ntouch ${repo.root}/hook-ran\n`);
      chmodSync(path, 0o755);
    }
    await indexed(repo);
    assert.ok(!existsSync(join(repo.root, 'hook-ran')));
    assert.ok(!existsSync(join(repo.mirrorDir, 'scripts')));
  });

  it('reports a missing blob instead of skipping it', async () => {
    const { git } = await indexed(upstream({ 'a.md': 'a' }));
    await assert.rejects(git.readBlobs(['1'.repeat(40)], () => undefined), { code: 'BLOB_UNREADABLE' });
  });

  it('streams large and empty blobs byte for byte', async () => {
    const large = Buffer.from('é\n'.repeat(400_000));
    const { git, manifest } = await indexed(upstream({ 'large.md': large, 'empty.md': '', 'last.md': 'z' }));
    const seen = new Map<string, Buffer>();
    await git.readBlobs(['large.md', 'empty.md', 'last.md'].map((path) => entry(manifest, path).blob), (id, content) => seen.set(id, Buffer.from(content)));
    assert.ok(seen.get(entry(manifest, 'large.md').blob)!.equals(large));
    assert.equal(seen.get(entry(manifest, 'empty.md').blob)!.length, 0);
    assert.equal(seen.get(entry(manifest, 'last.md').blob)!.toString(), 'z');
  });
});

describe('admission', () => {
  it('lists every tree entry and reads only admitted content', async () => {
    const token = `ghp_${'aB3dE5gH7j'.repeat(4)}`;
    const repo = upstream({
      'src/ok.ts': 'export const a = 1;\n', 'link.ts': { link: '/etc/passwd' }, '.env': 'A=1', 'deploy/server.pem': 'x', 'cfg/.dev.vars': 'A=1',
      'a.zip': 'PK', 'b.docx': 'PK', 'c.png': 'x', 'nul.ts': Buffer.from([97, 0, 98]), 'latin.md': Buffer.from([0xe9, 0x0a]),
      'leak.ts': `// one\nconst t = "${token}";\n`, 'placeholder.md': `AKIA${'IOSFODNN7EXAMPLE'}`, 'model.ts': 'version https://git-lfs.github.com/spec/v1\noid sha256:0\n',
      'data/file_storage/contracts/x/meta.json': '{}', 'docs/index.html': '<p>', 'package-lock.json': '{}', 'odd.xyz': 'x', 'big.md': 'x'.repeat(4 * 1024 * 1024 + 1),
      'tab\tname.ts': 'export {}',
    });
    const { manifest } = await indexed(repo);
    const codes = Object.fromEntries(manifest.entries.map((item) => [item.path, item.exclusion?.code ?? 'admitted']));
    assert.deepEqual(codes, {
      'src/ok.ts': 'admitted', 'placeholder.md': 'admitted', 'link.ts': 'symlink', '.env': 'secret-path', 'deploy/server.pem': 'secret-path', 'cfg/.dev.vars': 'secret-path',
      'a.zip': 'archive', 'b.docx': 'archive', 'c.png': 'binary-extension', 'nul.ts': 'binary-content', 'latin.md': 'invalid-utf8', 'leak.ts': 'secret-content',
      'model.ts': 'lfs-pointer', 'data/file_storage/contracts/x/meta.json': 'private-record', 'docs/index.html': 'generated-file', 'package-lock.json': 'generated-file',
      'odd.xyz': 'not-allowlisted', 'big.md': 'too-large', 'tab\tname.ts': 'unsafe-path',
    });
    assert.equal(entry(manifest, 'leak.ts').exclusion!.detail, 'github-token at line 2');
    assert.ok(!JSON.stringify(manifest).includes(token));
    assert.ok(manifest.entries.every((item) => (item.contentSha256 === null) === (item.exclusion !== null)));
    assert.equal(manifest.counts.total, manifest.counts.admitted + manifest.counts.excluded);
  });

  it('never opens a blob that a path rule excludes', async () => {
    const repo = upstream({ 'src/ok.ts': 'export {}', '.env': 'SECRET=1', 'link.ts': { link: 'src/ok.ts' }, 'data/file_storage/a.json': '{"n":1}' });
    const git = repo.mirror();
    const policy = repo.policy();
    const { commit } = sync(git, policy, null, null);
    const read: string[] = [];
    const original = git.readBlobs.bind(git);
    git.readBlobs = (ids, onBlob) => { read.push(...ids); return original(ids, onBlob); };
    const { manifest } = await buildManifest({ git, policy, commit });
    assert.deepEqual([...new Set(read)], [entry(manifest, 'src/ok.ts').blob]);
  });

  it('records a submodule without fetching it', async () => {
    const repo = upstream({ 'a.md': 'a' });
    repo.git('update-index', '--add', '--cacheinfo', `160000,${'2'.repeat(40)},vendor/sub`);
    repo.git('commit', '--quiet', '-m', 'sub');
    const { manifest } = await indexed(repo);
    assert.equal(entry(manifest, 'vendor/sub').exclusion!.code, 'submodule');
  });
});

describe('classification', () => {
  it('separates production, preview, disabled, staged, development, generated and archived StudioOS paths', async () => {
    const paths = [
      'cloudflare-worker/src/index.ts', 'frontend/src/App.jsx', 'backend/app/main.py', 'workspace-engine/worker/index.ts', 'agent-compute/worker.ts',
      'wrangler.agent-compute.toml', 'documentation/architecture/GOTCHAS.md', 'documentation/audits/A.md', 'docs/index.html', 'cloudflare-worker-tail/src/index.ts',
      'merge-control/src/index.ts', '.github/staged-workflows/x.yml', 'cloudflare-worker/sql/historical/a.sql', 'cloudflare-worker/sql/migrations/001_a.sql',
      'cloudflare-worker/src/agents/runtime.ts', 'cloudflare-worker/test/a.test.ts', 'engineering-slack/worker.mjs', 'cloudflare-worker/src/routes/_registry.ts', 'mystery/x.ts', 'brandtemplates/a/page.tsx',
    ];
    const { manifest } = await indexed(upstream({ ...studioosEvidence(), ...Object.fromEntries(paths.map((path) => [path, 'x'])) }));
    const got = Object.fromEntries(paths.map((path) => { const { status, shipping } = entry(manifest, path); return [path, `${status}/${shipping}`]; }));
    assert.deepEqual(got, {
      'cloudflare-worker/src/index.ts': 'production/automatic', 'frontend/src/App.jsx': 'production/automatic', 'backend/app/main.py': 'development-only/none',
      'workspace-engine/worker/index.ts': 'disabled/none', 'agent-compute/worker.ts': 'preview/preview', 'wrangler.agent-compute.toml': 'preview/preview',
      'documentation/architecture/GOTCHAS.md': 'development-only/none', 'documentation/audits/A.md': 'archived/none', 'docs/index.html': 'generated/automatic',
      'cloudflare-worker-tail/src/index.ts': 'production/manual', 'merge-control/src/index.ts': 'staged/gated', '.github/staged-workflows/x.yml': 'staged/none',
      'cloudflare-worker/sql/historical/a.sql': 'archived/none', 'cloudflare-worker/sql/migrations/001_a.sql': 'production/automatic',
      'cloudflare-worker/src/agents/runtime.ts': 'production/automatic', 'cloudflare-worker/test/a.test.ts': 'development-only/none', 'engineering-slack/worker.mjs': 'disabled/none',
      'cloudflare-worker/src/routes/_registry.ts': 'generated/automatic', 'mystery/x.ts': 'unknown/unknown',
      'brandtemplates/a/page.tsx': 'development-only/none',
    });
    assert.equal(entry(manifest, 'brandtemplates/a/page.tsx').provenance, 'vendored');
    assert.equal(entry(manifest, 'documentation/architecture/GOTCHAS.md').provenance, 'authored');
    assert.equal(entry(manifest, 'docs/index.html').provenance, 'generated');
    // The switch is read from the production table of the same commit, not from another table.
    assert.deepEqual(entry(manifest, 'cloudflare-worker/src/agents/runtime.ts').gates.map((gate) => `${gate.name}=${gate.value}`), ['AGENT_ENGINE=off', 'AGENT_AUTONOMY=manual', 'AGENT_RUNTIME=do']);
  });

  it('withdraws a status when the document stops saying so', async () => {
    const files = studioosEvidence();
    const repo = upstream({ ...files, 'backend/app/main.py': 'x' });
    const before = await indexed(repo);
    assert.equal(entry(before.manifest, 'backend/app/main.py').status, 'development-only');
    repo.commit({ 'CLAUDE.md': String(files['CLAUDE.md']).replace('**The FastAPI in `backend/` is Replit-dev-only.**', 'FastAPI is now deployed.') });
    const { manifest } = await indexed(repo, before.manifest);
    const changed = entry(manifest, 'backend/app/main.py');
    assert.equal(changed.status, 'unknown');
    assert.match(changed.reason, /no longer in CLAUDE\.md/);
  });

  it('finds a sentence that was re-wrapped across lines', async () => {
    const files = studioosEvidence();
    const wrapped = String(files['CLAUDE.md']).replace('**The FastAPI in `backend/` is', '**The FastAPI in\n   `backend/` is');
    const { manifest } = await indexed(upstream({ ...files, 'CLAUDE.md': wrapped, 'backend/a.py': 'x' }));
    assert.equal(entry(manifest, 'backend/a.py').status, 'development-only');
  });
});

describe('synchronization', () => {
  it('reports additions, modifications, deletions, renames and type changes', async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const repo = upstream({ 'keep.md': 'k', 'edit.md': 'a', 'gone.md': 'g', 'old.md': body, 'type.md': 't' });
    const first = await indexed(repo);
    repo.commit({ 'edit.md': 'b', 'gone.md': null, 'old.md': null, 'new.md': `${body}\nmore`, 'added.md': 'n', 'type.md': { link: 'keep.md' } });
    const next = await indexed(repo, first.manifest);
    assert.equal(next.synced.relation, 'fast-forward');
    assert.deepEqual(next.synced.changes!.map((change) => [change.kind, change.path, change.from]), [
      ['added', 'added.md', null], ['modified', 'edit.md', null], ['deleted', 'gone.md', null], ['renamed', 'new.md', 'old.md'], ['type-changed', 'type.md', null],
    ]);
    assert.ok(!next.manifest.entries.some((item) => item.path === 'gone.md' || item.path === 'old.md'));
    assert.equal(next.stats.blobsReused, 1);
  });

  it('does no reading for an unchanged fetch and gives the same digest', async () => {
    const repo = upstream({ 'a.md': 'a', 'b.ts': 'b' });
    const first = await indexed(repo);
    const second = await indexed(repo, first.manifest);
    assert.equal(second.synced.relation, 'same');
    assert.deepEqual(second.synced.changes, []);
    assert.equal(second.stats.blobsRead, 0);
    assert.equal(second.manifest.digest, first.manifest.digest);
  });

  it('detects divergence, rewinds and unavailable history', async () => {
    const repo = upstream({ 'a.md': '1' });
    const base = repo.git('rev-parse', 'HEAD');
    repo.commit({ 'a.md': '2' });
    const first = await indexed(repo);
    repo.git('reset', '--quiet', '--hard', base);
    assert.equal((await indexed(repo, first.manifest)).synced.relation, 'rewound');
    repo.commit({ 'c.md': 'other' });
    const forked = await indexed(repo, first.manifest);
    assert.equal(forked.synced.relation, 'diverged');
    assert.equal(forked.synced.incremental, false);
    const clean = await buildManifest({ git: forked.git, policy: forked.policy, commit: forked.synced.commit });
    assert.equal(forked.manifest.digest, clean.manifest.digest);
    assert.equal(sync(forked.git, forked.policy, '3'.repeat(40), null).relation, 'unknown');
    assert.equal(sync(forked.git, forked.policy, '3'.repeat(40), null).changes, null);
  });

  it('pins what arrived when the branch moves between resolve and fetch', async () => {
    const repo = upstream({ 'a.md': '1' });
    const git = repo.mirror();
    const announced = repo.git('rev-parse', 'HEAD');
    const resolve = git.resolveRemote.bind(git);
    git.resolveRemote = (url, branch) => { const answer = resolve(url, branch); repo.commit({ 'a.md': '2' }); return answer; };
    const synced = sync(git, repo.policy(), null, null);
    assert.equal(synced.announced, announced);
    assert.equal(synced.commit, repo.git('rev-parse', 'HEAD'));
    assert.equal(synced.movedDuringFetch, true);
  });

  it('an interrupted fetch leaves the previous pin usable', async () => {
    const repo = upstream({ 'a.md': '1' });
    const first = await indexed(repo);
    assert.throws(() => sync(first.git, { ...first.policy, url: join(repo.root, 'gone') }, first.manifest.commit, null), AxalError);
    const again = await buildManifest({ git: first.git, policy: first.policy, commit: first.manifest.commit });
    assert.equal(again.manifest.digest, first.manifest.digest);
  });

  it('keeps incremental and clean manifests equal over a random history', async () => {
    let seed = 7;
    const random = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const repo = upstream({ ...studioosEvidence(), 'cloudflare-worker/src/a.ts': 'a' });
    let previous: Manifest | null = null;
    const live = new Set<string>();
    for (let step = 0; step < 12; step += 1) {
      const files: Files = {};
      for (let i = 0; i < 4; i += 1) {
        const path = `${['backend', 'frontend/src', 'cloudflare-worker/src', 'x'][random(4)]}/f${random(8)}.${['ts', 'py', 'png', 'md'][random(4)]}`;
        files[path] = live.has(path) && random(3) === 0 ? null : `content ${random(5)}`;
        if (files[path] === null) live.delete(path); else live.add(path);
      }
      if (step === 6) files['wrangler.toml'] = 'main = "cloudflare-worker/src/index.ts"\n';
      repo.commit(files);
      const next = await indexed(repo, previous);
      const clean = await buildManifest({ git: next.git, policy: next.policy, commit: next.manifest.commit });
      assert.equal(next.manifest.digest, clean.manifest.digest, `step ${step}`);
      previous = next.manifest;
    }
  });
});

describe('manifest integrity', () => {
  it('rejects altered, foreign, outdated and unknown-version manifests', async () => {
    const { manifest, policy } = await indexed(upstream({ 'a.md': 'a' }));
    verifyManifest(manifest, { repository: 'AxalNetwork/StudioOS', commit: manifest.commit, policyDigest: manifest.policyDigest });
    const altered = structuredClone(manifest);
    altered.entries[0]!.status = 'production';
    assert.throws(() => verifyManifest(altered), { code: 'MANIFEST_DIGEST_MISMATCH' });
    assert.throws(() => verifyManifest(manifest, { repository: 'Other/Repo' }), { code: 'MANIFEST_WRONG_REPOSITORY' });
    assert.throws(() => verifyManifest(manifest, { commit: 'f'.repeat(40) }), { code: 'MANIFEST_WRONG_COMMIT' });
    assert.throws(() => verifyManifest(manifest, { policyDigest: 'sha256:0' }), { code: 'MANIFEST_STALE_POLICY' });
    assert.throws(() => verifyManifest({ ...manifest, schemaVersion: 'axal.mirror.manifest/2' } as never), { code: 'MANIFEST_SCHEMA_UNSUPPORTED' });
    assert.deepEqual(freshness(manifest, policy, manifest.commit), { state: 'current' });
    assert.equal(freshness(manifest, policy, 'f'.repeat(40)).state, 'stale');
    assert.equal(freshness(manifest, policy, null).state, 'unknown');
    assert.equal(freshness(manifest, { ...policy, version: 'studioos/next' }, manifest.commit).state, 'stale');
  });

  it('does not reuse facts from another policy or repository', async () => {
    const repo = upstream({ 'a.md': 'a' });
    const { git, policy, manifest } = await indexed(repo);
    const next = await buildManifest({ git, policy: { ...policy, version: 'studioos/next' }, commit: manifest.commit, previous: manifest });
    assert.equal(next.stats.blobsReused, 0);
  });

  it('refuses a branch name or short id as the commit', async () => {
    const { git, policy } = await indexed(upstream({ 'a.md': 'a' }));
    await assert.rejects(buildManifest({ git, policy, commit: 'main' }), { code: 'MANIFEST_NEEDS_FULL_SHA' });
  });

  it('cites only evidence paths the policy admits', () => {
    for (const rule of STUDIOOS_POLICY.rules) for (const needle of rule.evidence) assert.ok(needle.text.length > 5, rule.id);
    assert.equal(new Set(STUDIOOS_POLICY.rules.map((rule) => rule.id)).size, STUDIOOS_POLICY.rules.length);
    assert.ok(readdirSync(new URL('..', import.meta.url)).includes('contract.ts'));
    assert.ok(!/from '(?:\.\.\/)+(?:graph|diagnosis|github)/.test(readFileSync(new URL('../manifest.ts', import.meta.url), 'utf8')));
  });
});

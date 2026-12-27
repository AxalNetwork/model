/**
 * node src/mirror/cli.ts sync   --git-dir DIR --out DIR [--commit SHA] [--offline]
 * node src/mirror/cli.ts show   --out DIR --path PATH
 * node src/mirror/cli.ts drift  --git-dir DIR --out DIR --commit OLDER_SHA   (what changed up to the active manifest)
 * node src/mirror/cli.ts status --git-dir DIR --out DIR
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Manifest } from './contract.ts';
import { drift } from './drift.ts';
import { ReadOnlyGit } from './git.ts';
import { GenerationStore } from './generations.ts';
import { buildManifest, verifyManifest } from './manifest.ts';
import { STUDIOOS_POLICY as policy } from './policy.ts';
import { freshness, sync } from './sync.ts';
import { canonicalize, systemClock } from '#shared';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'git-dir': { type: 'string' }, out: { type: 'string' }, commit: { type: 'string' }, path: { type: 'string' }, offline: { type: 'boolean' },
} });
const need = (name: 'git-dir' | 'out' | 'path'): string => { const value = values[name]; if (!value) throw new Error(`--${name} is required`); return value; };
const print = (value: unknown): void => { console.log(JSON.stringify(value, null, 2)); };

const store = new GenerationStore(need('out'), systemClock);
const active = store.current();
const previous = active?.artifacts['manifest.json'] ? JSON.parse(readFileSync(store.path(active.id, 'manifest.json'), 'utf8')) as Manifest : null;
if (previous) verifyManifest(previous);

if (positionals[0] === 'sync') {
  const git = new ReadOnlyGit({ gitDir: need('git-dir') });
  const synced = values.offline ? null : sync(git, policy, previous?.commit ?? null);
  const commit = git.commit(values.commit ?? synced?.commit ?? 'HEAD');
  const started = performance.now();
  const { manifest, stats } = await buildManifest({ git, policy, commit, previous });
  const generation = await store.publish(policy.repository, commit, async (dir) => {
    writeFileSync(join(dir, 'manifest.json'), canonicalize(manifest));
    return [{ name: 'manifest.json', commit, contentDigest: manifest.digest }];
  });
  print({ generation: generation.id, commit, digest: manifest.digest, ...manifest.counts, ...stats, ms: Math.round(performance.now() - started),
    sync: synced && { ...synced, changes: synced.changes?.length ?? null } });
} else if (positionals[0] === 'show') {
  print(previous?.entries.find((entry) => entry.path === need('path')) ?? { error: 'path is not in the active manifest' });
} else if (positionals[0] === 'drift') {
  if (!previous || !values.commit) throw new Error('drift needs an active manifest and --commit');
  const git = new ReadOnlyGit({ gitDir: need('git-dir') });
  print(drift((await buildManifest({ git, policy, commit: git.commit(values.commit), previous })).manifest, previous));
} else if (positionals[0] === 'status') {
  if (!previous) print({ state: 'unknown', reasons: ['no active manifest'] });
  else print({ commit: previous.commit, ...freshness(previous, policy, new ReadOnlyGit({ gitDir: need('git-dir') }).resolveRemote(policy.url, policy.branch).commit) });
} else throw new Error('command: sync, show, drift or status');

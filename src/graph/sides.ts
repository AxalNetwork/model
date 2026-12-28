/** Opens the built graph and the manifest of one commit from a directory of generations. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type Clock } from '#shared';
import { GenerationStore, verifyManifest, type CommitSha, type Manifest } from '../mirror/index.ts';
import { Graph } from './query.ts';

/** The newest generation of a commit, or null when none has been built. */
export function openSide(directory: string, commit: CommitSha, clock: Clock): { graph: Graph; manifest: Manifest } | null {
  const store = new GenerationStore(directory, clock);
  const built = (id: string): number => statSync(store.path(id, 'graph.db')).mtimeMs;
  const id = readdirSync(join(directory, 'generations')).filter((name) => name.startsWith(`${commit.slice(0, 12)}-`)).sort((a, b) => built(b) - built(a) || (a < b ? -1 : 1))[0];
  if (!id) return null;
  const manifest = JSON.parse(readFileSync(store.path(id, 'manifest.json'), 'utf8')) as Manifest;
  verifyManifest(manifest, { commit });
  return { graph: new Graph(store.path(id, 'graph.db'), clock).at(commit), manifest };
}

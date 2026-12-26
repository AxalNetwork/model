/** Data classes of mirrored resources, for the policy engine's `classify` port (#4). Null refuses. */
import type { Manifest, ManifestEntry } from './contract.ts';

export type MirrorDataClass = 'internal_engineering' | 'credential' | 'customer_data';
const RANK: MirrorDataClass[] = ['internal_engineering', 'customer_data', 'credential'];

const classOf = (entry: ManifestEntry): MirrorDataClass | null => {
  if (!entry.exclusion) return 'internal_engineering';
  if (entry.exclusion.code === 'secret-path' || entry.exclusion.code === 'secret-content') return 'credential';
  return entry.exclusion.code === 'private-record' ? 'customer_data' : null;
};

/**
 * A path is known only if this manifest admitted it. A trailing slash names a subtree, which is as sensitive as the
 * worst file in it, and is refused when it holds a file that would be refused alone. A graph or snapshot is named `owner/name@<full commit>` and must be the one that was mirrored.
 */
export function classifier(manifest: Manifest): (resource: { type: string; id: string }) => MirrorDataClass | null {
  const known = new Map(manifest.entries.map((entry) => [entry.path, classOf(entry)]));
  return ({ type, id }) => {
    if (type === 'graph' || type === 'snapshot') return id === `${manifest.repository}@${manifest.commit}` ? 'internal_engineering' : null;
    if (type !== 'path') return null;
    if (!id.endsWith('/')) return known.get(id) ?? null;
    let worst: MirrorDataClass | null = null;
    for (const [path, found] of known) {
      if (!path.startsWith(id)) continue;
      if (!found) return null;
      if (RANK.indexOf(found) > (worst ? RANK.indexOf(worst) : -1)) worst = found;
    }
    return worst;
  };
}

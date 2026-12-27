/**
 * What changed between two pinned commits, and what each changed path is: shipped, being tried, or on its way out.
 * It compares two manifests and reads nothing else, so it says what the checked-in configuration states. It cannot
 * say what runs, and a file that nobody marked as old is not reported as old.
 */
import { AxalError } from '#shared';
import { compare } from './canonical.ts';
import type { CommitSha, Digest, Gate, Manifest, ManifestEntry, PathStatus } from './contract.ts';

/** `experimental` is staged or preview. `deprecated` is archived or switched off. */
export const LIFECYCLES = ['shipped', 'experimental', 'deprecated', 'development', 'generated', 'unknown'] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
const LIFECYCLE: Record<PathStatus, Lifecycle> = {
  production: 'shipped', staged: 'experimental', preview: 'experimental', disabled: 'deprecated', archived: 'deprecated',
  'development-only': 'development', generated: 'generated', unknown: 'unknown',
};
export const lifecycleOf = (entry: Pick<ManifestEntry, 'status'>): Lifecycle => LIFECYCLE[entry.status];

export interface PathDrift {
  path: string;
  change: 'new' | 'changed' | 'removed' | 'reclassified';
  component: string;
  lifecycle: Lifecycle;
  /** Set when the classification itself moved, as from `staged` to `production`. */
  was: PathStatus | null;
  status: PathStatus;
  reason: string;
}
export interface GateDrift { path: string; gate: string; before: string | null; after: string | null }
export interface ComponentDrift { component: string; new: number; changed: number; removed: number; reclassified: number; lifecycles: Partial<Record<Lifecycle, number>> }
export interface Drift {
  repository: string;
  from: { commit: CommitSha; digest: Digest };
  to: { commit: CommitSha; digest: Digest };
  /** The rules differ, so a move between classes can come from the rules and not from the product. */
  policyChanged: boolean;
  paths: PathDrift[];
  gates: GateDrift[];
  components: ComponentDrift[];
  /** Every path of the newer commit, changed or not. */
  standing: Record<Lifecycle, number>;
}

/** The folder a person would name: `cloudflare-worker/src/routes`, `documentation/architecture`, or the unit's root. */
export function componentOf(path: string): string {
  const parts = path.split('/').slice(0, -1);
  if (!parts.length) return '(root)';
  const at = parts.indexOf('src');
  return parts.slice(0, at >= 0 ? at + 2 : 2).join('/');
}
const gatesOf = (entry: ManifestEntry | undefined): Map<string, string> => new Map((entry?.gates ?? []).map((gate: Gate) => [gate.name, gate.value]));

export function drift(before: Manifest, after: Manifest): Drift {
  if (before.repository !== after.repository) throw new AxalError('DRIFT_REPOSITORY', 'the manifests are of different repositories');
  const old = new Map(before.entries.map((entry) => [entry.path, entry]));
  const now = new Map(after.entries.map((entry) => [entry.path, entry]));
  const paths: PathDrift[] = [];
  const gates = new Map<string, GateDrift>();
  const add = (entry: ManifestEntry, change: PathDrift['change'], was: PathStatus | null): void => { paths.push({ path: entry.path, change, component: componentOf(entry.path), lifecycle: lifecycleOf(entry), was, status: entry.status, reason: entry.reason }); };
  for (const entry of after.entries) {
    const known = old.get(entry.path);
    const was = known && known.status !== entry.status ? known.status : null;
    if (!known) add(entry, 'new', null);
    else if (known.blob !== entry.blob || known.mode !== entry.mode) add(entry, 'changed', was);
    else if (was) add(entry, 'reclassified', was);
    // Files share a switch, so it is reported once.
    if (known) { const [one, two] = [gatesOf(known), gatesOf(entry)]; for (const gate of new Set([...one.keys(), ...two.keys()])) if (one.get(gate) !== two.get(gate) && !gates.has(gate)) gates.set(gate, { path: entry.path, gate, before: one.get(gate) ?? null, after: two.get(gate) ?? null }); }
  }
  for (const entry of before.entries) if (!now.has(entry.path)) add(entry, 'removed', null);
  paths.sort((a, b) => compare(a.path, b.path));
  const components = new Map<string, ComponentDrift>();
  for (const item of paths) {
    const kept = components.get(item.component) ?? { component: item.component, new: 0, changed: 0, removed: 0, reclassified: 0, lifecycles: {} };
    kept[item.change] += 1;
    kept.lifecycles[item.lifecycle] = (kept.lifecycles[item.lifecycle] ?? 0) + 1;
    components.set(item.component, kept);
  }
  const standing = Object.fromEntries(LIFECYCLES.map((name) => [name, 0])) as Record<Lifecycle, number>;
  for (const entry of after.entries) standing[lifecycleOf(entry)] += 1;
  return {
    repository: after.repository, from: { commit: before.commit, digest: before.digest }, to: { commit: after.commit, digest: after.digest }, policyChanged: before.policyDigest !== after.policyDigest,
    paths, gates: [...gates.values()].sort((a, b) => compare(a.gate, b.gate)), components: [...components.values()].sort((a, b) => compare(a.component, b.component)), standing,
  };
}

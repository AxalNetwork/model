import { canonicalLocator } from './locator.ts';
import type { Link } from './reconcile.ts';
import type { Observation } from './types.ts';

export type Scope = { approvedFolders: string[]; excludedFolders: string[] };
export type Provenance = { status: 'verified' | 'unverified' | 'failed'; reasons: string[]; observation: Observation | null };

/** Why a file is outside the approved folders, or null when it is inside. An excluded folder anywhere above it wins. */
export function scopeProblem(o: Observation, scope: Scope): string | null {
  if (o.isShortcut) return 'shortcut_forbidden';
  if (o.trashed) return 'source_removed';
  if (o.parents.some((p) => scope.excludedFolders.includes(p))) return 'excluded_folder';
  if (!o.parents.some((p) => scope.approvedFolders.includes(p))) return 'outside_scope';
  return null;
}

/**
 * Origin, revision and locator are checked separately against an observation that did not come from the register.
 * A missing observation is unverified; a contradicting one is failed.
 */
export function verifyProvenance(link: Link, observations: ReadonlyMap<string, Observation>, scope: Scope): Provenance {
  const { resource, evidence } = link;
  const rl = canonicalLocator(resource.locator), el = canonicalLocator(evidence.locator);
  const failed: string[] = [], unknown: string[] = [];
  if (!rl) unknown.push('resource_locator_missing');
  if (!el) unknown.push('evidence_locator_missing');
  if (rl && el && rl !== el) failed.push('locator_conflict');
  const o = (rl && observations.get(rl)) || null;
  if (rl && !o) unknown.push('origin_not_observed');
  if (o) {
    if (rl!.startsWith('drive:')) { const p = scopeProblem(o, scope); if (p) failed.push(p); } else if (o.trashed) failed.push('source_removed');
    if (!o.revision) unknown.push('revision_not_observed');
    for (const [side, row] of [['resource', resource], ['evidence', evidence]] as const) {
      if (!row.revision) unknown.push(`${side}_revision_missing`);
      else if (o.revision && row.revision !== o.revision && row.revision !== o.modifiedTime) failed.push(`${side}_revision_differs`);
    }
    // Drive keeps no checksum for its own document types. Their digest is pinned at the first authorized read.
    if (!o.contentDigest && !o.mimeType.startsWith('application/vnd.google-apps.')) unknown.push('content_digest_missing');
  }
  return { status: failed.length ? 'failed' : unknown.length ? 'unverified' : 'verified', reasons: [...failed, ...unknown], observation: o };
}

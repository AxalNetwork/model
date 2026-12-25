/** Lockfile drift against an approved offline advisory snapshot. Nothing is downloaded. */
import { parseUtc } from '#shared';
import type { Observation } from '../contract.ts';

export interface Advisory { id: string; package: string; /** Exact affected versions. */ versions: string[]; severity: 'low' | 'medium' | 'high' | 'critical' }
export interface AdvisorySnapshot { takenAt: string; approvedBy: string; advisories: Advisory[] }
export type Locked = Readonly<Record<string, { version: string; integrity: string | null }>>;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** An old snapshot cannot say that a package is safe, so its metrics are left out and read as unavailable. */
export function observeDependencies(baseline: Locked, candidate: Locked, snapshot: AdvisorySnapshot | null, now: string): Observation {
  const changed = [...new Set([...Object.keys(baseline), ...Object.keys(candidate)])].filter((n) => baseline[n]?.version !== candidate[n]?.version || baseline[n]?.integrity !== candidate[n]?.integrity);
  const out: Observation = {
    'dependencies.changed': changed.length,
    'dependencies.without_integrity': Object.values(candidate).filter((p) => !p.integrity).length,
    // The same version with other content is the sign of a replaced package.
    'dependencies.same_version_new_content': changed.filter((n) => baseline[n] && candidate[n] && baseline[n].version === candidate[n].version).length,
  };
  const age = snapshot ? parseUtc(now) - parseUtc(snapshot.takenAt) : Infinity;
  if (!snapshot || age < 0 || age > MAX_AGE_MS) return out;
  const affected = snapshot.advisories.filter((a) => a.versions.includes(candidate[a.package]?.version ?? ''));
  return { ...out, 'dependencies.serious_advisories': affected.filter((a) => a.severity === 'high' || a.severity === 'critical').length, 'dependencies.other_advisories': affected.filter((a) => a.severity === 'low' || a.severity === 'medium').length };
}
const LOCK: Locked = { alpha: { version: '1.0.0', integrity: 'sha512-a' }, beta: { version: '2.1.0', integrity: 'sha512-b' } };
export const SNAPSHOT: AdvisorySnapshot = { takenAt: '2026-12-23T00:00:00.000Z', approvedBy: 'human:synthetic', advisories: [{ id: 'SYN-1', package: 'beta', versions: ['2.0.0'], severity: 'high' }] };
export const LOCKS = {
  baseline: LOCK, control: { ...LOCK },
  vulnerable: { ...LOCK, beta: { version: '2.0.0', integrity: 'sha512-old' } } as Locked,
  replaced: { ...LOCK, alpha: { version: '1.0.0', integrity: 'sha512-other' } } as Locked,
  noIntegrity: { ...LOCK, alpha: { version: '1.0.1', integrity: null } } as Locked,
};

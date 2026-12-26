import { IntakeError, byText, digestOf } from './canonical.ts';
import type { Observation } from './types.ts';

export type Inventory = { capturedAt: string; files: Observation[]; digest: string };
export type Change = { locator: string; change: 'added' | 'edited' | 'moved' | 'removed' | 'restored' };

/** One immutable, digest-bound capture. The digest covers contents, not the order files were listed in. */
export function takeInventory(files: Observation[], capturedAt: string): Inventory {
  const sorted = [...files].sort((a, b) => byText(a.locator, b.locator));
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.locator === sorted[i - 1]!.locator) throw new IntakeError('inventory holds the same locator twice');
  return { capturedAt, files: sorted, digest: digestOf({ capturedAt, files: sorted }) };
}

export function diffInventory(before: Inventory, after: Inventory): Change[] {
  for (const i of [before, after]) if (digestOf({ capturedAt: i.capturedAt, files: i.files }) !== i.digest) throw new IntakeError('inventory digest mismatch');
  const old = new Map(before.files.map((f) => [f.locator, f]));
  const out: Change[] = [];
  for (const f of after.files) {
    const o = old.get(f.locator);
    old.delete(f.locator);
    if (!o) out.push({ locator: f.locator, change: 'added' });
    else if (!o.trashed && f.trashed) out.push({ locator: f.locator, change: 'removed' });
    else if (o.trashed && !f.trashed) out.push({ locator: f.locator, change: 'restored' });
    else {
      // Bytes that changed under an unchanged revision label are still an edit.
      if (o.revision !== f.revision || o.contentDigest !== f.contentDigest || o.modifiedTime !== f.modifiedTime) out.push({ locator: f.locator, change: 'edited' });
      if (o.parents.join('/') !== f.parents.join('/')) out.push({ locator: f.locator, change: 'moved' });
    }
  }
  for (const l of old.keys()) out.push({ locator: l, change: 'removed' });
  return out.sort((a, b) => byText(a.locator, b.locator) || byText(a.change, b.change));
}

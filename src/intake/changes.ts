import { IntakeError, byText, utcMs } from './canonical.ts';
import { verifyManifest, type Manifest } from './manifest.ts';

/**
 * What happened to a source between two manifests of one register. `held` were approved before and are not now, `released`
 * the other way round. `gone` are listed nowhere any more.
 */
export type SourceChange = { sourceKey: string; change: 'added' | 'edited' | 'renamed' | 'held' | 'released' | 'gone' | 'regranted' | 'still_held'; /** Why it is held back. */ reasons: string[] };

/** Compares two manifests source by source. The result names private keys, so it stays in the private folder. */
export function compareManifests(before: Manifest, after: Manifest): SourceChange[] {
  verifyManifest(before); verifyManifest(after);
  if (before.purpose !== after.purpose) throw new IntakeError('the manifests serve different purposes');
  if (utcMs(after.asOf) < utcMs(before.asOf)) throw new IntakeError('the manifests are in the wrong order');
  const old = new Map(before.entries.map((e) => [e.sourceKey, e])), now = new Map(after.entries.map((e) => [e.sourceKey, e]));
  const wasHeld = new Map(before.quarantine.map((q) => [q.sourceKey, q.reasons])), isHeld = new Map(after.quarantine.map((q) => [q.sourceKey, q.reasons]));
  const out: SourceChange[] = [], put = (sourceKey: string, change: SourceChange['change'], reasons: readonly string[] = []) => out.push({ sourceKey, change, reasons: [...reasons].sort(byText) });
  for (const [k, e] of now) {
    const o = old.get(k);
    if (!o) { put(k, wasHeld.has(k) ? 'released' : 'added'); continue; }
    // Bytes that changed under an old revision label are an edit as well.
    if (o.revision !== e.revision || (o.contentDigest !== null && e.contentDigest !== null && o.contentDigest !== e.contentDigest)) put(k, 'edited');
    if (o.title !== e.title) put(k, 'renamed');
    const grants = (x: typeof e) => Object.entries(x.grants).filter(([, v]) => v.allowed).map(([u]) => u).sort(byText).join();
    if (grants(o) !== grants(e)) put(k, 'regranted');
  }
  for (const k of old.keys()) if (!now.has(k)) put(k, isHeld.has(k) ? 'held' : 'gone', isHeld.get(k));
  for (const [k, reasons] of isHeld) if (!old.has(k) && !now.has(k)) put(k, wasHeld.has(k) ? 'still_held' : 'held', reasons);
  for (const k of wasHeld.keys()) if (!old.has(k) && !now.has(k) && !isHeld.has(k)) put(k, 'gone');
  return out.sort((a, b) => byText(a.sourceKey, b.sourceKey) || byText(a.change, b.change));
}

/** Counts by kind and reason. This is the part that may leave the private folder. */
export function changeSummary(before: Manifest, after: Manifest) {
  const list = compareManifests(before, after), count = (xs: string[]) => { const t: Record<string, number> = {}; for (const x of xs.sort(byText)) t[x] = (t[x] ?? 0) + 1; return t; };
  const touched = new Set(list.filter((c) => c.change !== 'gone').map((c) => c.sourceKey));
  return {
    schemaVersion: 'intake-changes/1' as const, from: { asOf: before.asOf, digest: before.digest }, to: { asOf: after.asOf, digest: after.digest },
    changes: count(list.map((c) => c.change)), heldBecause: count(list.filter((c) => c.change === 'held').flatMap((c) => c.reasons)), unchanged: after.entries.filter((e) => !touched.has(e.sourceKey)).length,
    withdrawals: after.revocationHead.seq - before.revocationHead.seq,
  };
}

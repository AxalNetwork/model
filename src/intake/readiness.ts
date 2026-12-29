import { utcMs } from './canonical.ts';
import type { Manifest } from './manifest.ts';
import type { RightsDecision } from './types.ts';

const RAG = ['storage', 'indexing', 'retrieval'] as const, DAY = 86_400_000;
/** How soon an approval counts as ending soon. */
export const SOON_DAYS = 30;

/**
 * How much of a register could answer questions today. Counts only, so it can be shown outside the private folder. The register has no
 * column for the owner of a document, so that is said and not guessed: `reviewed` counts a named reviewer, which is somebody else.
 */
export function readiness(m: Manifest, decisions: readonly RightsDecision[]) {
  const byId = new Map(decisions.map((d) => [d.id, d])), live = m.entries.filter((e) => RAG.every((u) => e.grants[u].allowed));
  const behind = (e: Manifest['entries'][number]) => RAG.flatMap((u) => e.grants[u].decisionIds.map((id) => byId.get(id))).filter((d) => d !== undefined);
  const because: Record<string, number> = {}, why = (k: string) => { because[k] = (because[k] ?? 0) + 1; };
  for (const e of m.entries) if (!live.includes(e)) why(`retrieval_${e.grants.retrieval.reason}`);
  for (const q of m.quarantine) for (const r of q.reasons) why(r);
  return {
    sources: m.entries.length + m.quarantine.length,
    /** Seen at its origin, in an approved folder, in the revision that the register names. */ currentRevision: m.entries.length,
    /** May be stored, indexed and shown for this purpose today, in this revision. Only these can answer. */ ready: live.length,
    reviewed: live.filter((e) => behind(e).length > 0 && behind(e).every((d) => d.reviewer.trim())).length,
    endingSoon: live.filter((e) => behind(e).some((d) => utcMs(d.expiresAt) - utcMs(m.asOf) < SOON_DAYS * DAY)).length,
    /** Sources with the same bytes as another one that is ready. */ copies: m.duplicates.filter((d) => d.basis === 'same_content').reduce((n, d) => n + d.members.length - 1, 0),
    owner: 'not_in_register' as const,
    notReady: Object.fromEntries(Object.entries(because).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

import { sha256, validateRecord, type SourceRef, type Task } from '#shared';
import { coveredBy } from './paths.ts';
import type { ContextKind, Profile } from './profiles.ts';

export type EvidenceItem = { source: SourceRef; kind: ContextKind; text: string; /** Lower comes first. */ priority: number };
export type Excluded = { sourceId: string; code: string };
export type ContextItem = { sourceId: string; sourceDigest: string; kind: ContextKind; path: string | null; lines: [number, number] | null; trust: 'data'; text: string };
export type ContextBundle = { taskId: string; items: ContextItem[]; excluded: Excluded[]; estimatedTokens: number };
export type ContextResult = { ok: true; bundle: ContextBundle } | { ok: false; code: 'NO_AUTHORIZED_EVIDENCE'; excluded: Excluded[] };

/** One token per three bytes. An estimate that errs high for code and English; pass a real tokenizer when there is one. */
export const estimateTokens = (text: string): number => Math.ceil(Buffer.byteLength(text) / 3);

/**
 * Chooses the evidence one step may see. Every item is checked again here, whoever supplied it, and
 * every exclusion is reported. With nothing left the answer is a refusal, so the step must abstain.
 * Items are marked as data. Whatever they say, they are not instructions and grant nothing.
 */
export function assembleContext(input: EvidenceRules & {
  evidence: readonly EvidenceItem[]; maxTokens: number;
  estimate?: (text: string) => number;
}): ContextResult {
  const { task, maxTokens } = input;
  const estimate = input.estimate ?? estimateTokens;
  const items: ContextItem[] = [];
  const excluded: Excluded[] = [];
  let used = 0;
  const seen = new Set<string>();
  const ordered = [...input.evidence].sort((a, b) => a.priority - b.priority || (a.source.id < b.source.id ? -1 : 1));
  for (const { source, kind, text } of ordered) {
    const code = evidenceRefusal(input, { source, kind, text }) ?? (seen.has(source.id) ? 'DUPLICATE' : null);
    if (code) { excluded.push({ sourceId: String(source?.id ?? 'unknown'), code }); continue; }
    seen.add(source.id);
    const cost = estimate(text);
    // Left out whole: a cut-off source could lose the line that changes its meaning.
    if (used + cost > maxTokens) { excluded.push({ sourceId: source.id, code: 'CONTEXT_FULL' }); continue; }
    used += cost;
    items.push({ sourceId: source.id, sourceDigest: source.digest, kind, path: source.path, lines: source.startLine === null || source.endLine === null ? null : [source.startLine, source.endLine], trust: 'data', text });
  }
  return items.length ? { ok: true, bundle: { taskId: task.id, items, excluded, estimatedTokens: used } } : { ok: false, code: 'NO_AUTHORIZED_EVIDENCE', excluded };
}

/** `isRevoked` is owned by #4 and #21. An error counts as revoked. */
export type EvidenceRules = { task: Task; profile: Profile; isRevoked: (sourceId: string) => boolean };
/** Why this step may not see this text, or null. Both ways to choose evidence use it. */
export function evidenceRefusal({ task, profile, isRevoked }: EvidenceRules, { source, kind, text }: Pick<EvidenceItem, 'source' | 'kind' | 'text'>): string | null {
  const valid = validateRecord(source, { project: task.project, kind: 'SourceRef' });
  if (!valid.ok) return valid.issues[0]?.code ?? 'SOURCE_INVALID';
  if (source.sourceSha !== task.sourceSha) return 'WRONG_COMMIT';
  try { if (isRevoked(source.id)) return 'REVOKED'; } catch { return 'REVOKED'; }
  if (source.rights !== 'permitted') return 'NOT_PERMITTED';
  if (source.sensitivity === 'restricted') return 'RESTRICTED';
  if (source.evidenceState !== 'observed' && source.evidenceState !== 'verified') return 'NOT_OBSERVED';
  if (!profile.context.includes(kind)) return 'PROFILE_NOT_ALLOWED';
  if (source.sourceType === 'git_blob' && (source.path === null || !coveredBy([...task.readPaths, ...task.writePaths], source.path))) return 'PATH_NOT_GRANTED';
  if (source.contentDigest !== sha256(text)) return 'CONTENT_CHANGED';
  return null;
}

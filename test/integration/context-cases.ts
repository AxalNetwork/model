/** Invented questions with evidence, to compare two ways to fill the window of a local model (#140). Nothing here comes from StudioOS. */
import { deriveId, sha256 } from '#shared';
import { PROJECT, SOURCE_SHA, sourceRef, task } from '#test-support/records';
import type { Contradiction, EvidenceGroup, MissingEvidence, SelectionCandidate, SelectionInput, Tokenizer } from '../../src/planner/index.ts';
import { PROFILES } from '../../src/planner/testing.ts';

export const MANIFEST = sha256('synthetic manifest');
export const TASK = task({ readPaths: ['cloudflare-worker/', 'frontend/', 'docs/'], writePaths: [] });
export const VARIANTS = ['plain', 'multilingual', 'long lines', 'reordered', 'missing count', 'stale rights', 'contradictory policies', 'best order', 'guard withdrawn'] as const;
export type Variant = (typeof VARIANTS)[number];
const FILLER: Record<string, string> = { plain: 'const row = await readSynthetic(id); // an invented line\n', multilingual: '案件の承認にはスポンサーが必要です。 Одобрение требует спонсора. ', 'long lines': 'x=[1,2,3];y={"a":"b\\\\"};' };
/** Small numbers that repeat, so every run builds the same cases. */
export function numbers(seed: number): () => number { let n = seed >>> 0; return () => { n = (Math.imul(n ^ (n >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return n / 2 ** 32; }; }

export const passage = (id: string, text: string, over: Partial<SelectionCandidate> = {}, source: Parameters<typeof sourceRef>[0] = {}): SelectionCandidate => ({
  id, role: 'claim', kind: 'studioos_source', text, source: sourceRef({ id: deriveId('src', id), path: `cloudflare-worker/src/${id}.ts`, contentDigest: sha256(text), ...source }), ...over,
});

export type Case = { name: string; input: SelectionInput; /** Claims that all their evidence can support. */ answerable: string[]; /** A refusal or a warning is right here. */ hasGap: boolean };
/** One question about who may approve a deal: three checks of access, two notes that disagree, eight other facts, and text that only looks related. */
export function makeCase(variant: Variant, contextTokens: number, seed = 1, tokenizer?: Tokenizer): Case {
  const next = numbers(seed * 7919 + contextTokens), unit = contextTokens / 32;
  const fill = FILLER[variant === 'multilingual' || variant === 'long lines' ? variant : 'plain']!;
  const text = (label: string, size: number): string => { let out = `${label}. `; const want = Math.max(out.length, size * (0.7 + next() * 0.6)); while (Buffer.byteLength(out) < want) out += fill; return out; };
  const candidates: SelectionCandidate[] = [], groups: EvidenceGroup[] = [], contradictions: Contradiction[] = [], missing: MissingEvidence[] = [];
  const add = (...c: SelectionCandidate[]): void => { candidates.push(...c); };
  // The search likes long passages that repeat the words of the question.
  for (let i = 0; i < 8; i += 1) add(passage(`related-${i}`, text(`approve deal sponsor ${i}`, unit * (6 - i / 2)), { role: 'background' }));
  const guards = ['session', 'sponsor', 'project'].map((g) => passage(`guard-${g}`, text(`refuses without ${g}`, unit * 1.5), { role: 'guard' }));
  add(...guards);
  groups.push({ id: 'who-may-approve', claim: 'A sponsor of the project approves.', importance: 100, mandatory: true, needs: guards.map((g) => g.id) });
  const design = { role: 'design' as const, kind: 'adr' as const };
  add(passage('note-approved', text('Two sponsors approve', unit), design, { path: 'docs/approved.md' }));
  add(passage('note-draft', text('One sponsor approves', unit), design, { path: 'docs/draft.md', ...(variant === 'stale rights' ? { evidenceState: 'stale' as const } : {}) }));
  groups.push({ id: 'how-many-sponsors', claim: 'Two sponsors have to approve.', importance: 80, mandatory: variant === 'contradictory policies', needs: ['note-approved'] });
  contradictions.push({ a: 'note-approved', b: 'note-draft' });
  for (let i = 0; i < 8; i += 1) {
    const parts = Array.from({ length: 1 + (i % 3) }, (_, k) => passage(`fact-${i}-${k}`, text(`fact ${i} part ${k}`, unit * (0.6 + (i % 4) * 0.5))));
    add(...parts);
    groups.push({ id: `fact-${i}`, claim: `Synthetic fact ${i}.`, importance: 10 + i * 5, mandatory: false, needs: parts.map((p) => p.id) });
  }
  // The same passage from a second search.
  add({ ...candidates.find((c) => c.id === 'fact-1-0')!, id: 'copy-of-fact' });
  if (variant === 'missing count') missing.push({ reason: 'callers behind a dynamic name', count: null });
  if (variant === 'reordered') for (let i = candidates.length - 1; i > 0; i -= 1) { const j = Math.floor(next() * (i + 1)); [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!]; }
  // The best that a search can do for the older way: the required passages first, the related ones last.
  if (variant === 'best order') candidates.push(...candidates.splice(0, 8));
  const withdrawn = guards[1]!.source.id;
  const pins = { commit: SOURCE_SHA, manifest: MANIFEST };
  return {
    name: `${variant} ${contextTokens}`, hasGap: variant === 'missing count' || variant === 'guard withdrawn',
    answerable: groups.filter((g) => !(variant === 'stale rights' && g.id === 'how-many-sponsors') && !(variant === 'guard withdrawn' && g.id === 'who-may-approve')).map((g) => g.id),
    input: {
      task: TASK, profile: PROFILES.get('worker-developer')!, isRevoked: (id) => variant === 'guard withdrawn' && id === withdrawn, pins, readAt: pins, candidates, groups, contradictions, missing, ...(tokenizer ? { tokenizer } : {}),
      window: { contextTokens, maxOutputTokens: Math.floor(contextTokens / 8), system: `You answer about ${PROJECT}. Quote the evidence.`, question: 'Who may approve a deal, and how many sponsors does it need?', schema: '{"type":"object","properties":{"claims":{"type":"array"}}}' },
    },
  };
}

/** Stands in for a real tokenizer: four plain characters or one other character for each token. */
export const TOKENIZER: Tokenizer = { id: 'synthetic-tokenizer', count: (t) => { let plain = 0, other = 0; for (const c of t) if (c.charCodeAt(0) < 128) plain += 1; else other += 1; return Math.max(1, Math.ceil(plain / 4) + other); } };

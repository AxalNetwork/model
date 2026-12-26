import { utcMs } from './canonical.ts';
import type { Provenance } from './provenance.ts';

export const SOURCE_CLASSES = ['internal_research', 'standard', 'peer_reviewed', 'preprint', 'official_docs', 'code_repository', 'model_card', 'secondary', 'unknown'] as const;
export type SourceClass = (typeof SOURCE_CLASSES)[number];

const HOSTS: [RegExp, SourceClass][] = [
  [/(^|\.)(rfc-editor\.org|ietf\.org|w3\.org|nist\.gov|iso\.org|json-schema\.org)$/, 'standard'],
  [/^(developers\.cloudflare\.com|docs\.github\.com|developer\.apple\.com|sqlite\.org|nodejs\.org|modelcontextprotocol\.io|developer\.mozilla\.org|hono\.dev|react\.dev|typescriptlang\.org)$/, 'official_docs'],
  [/^(github\.com|gitlab\.com)$/, 'code_repository'],
  [/^huggingface\.co$/, 'model_card'],
  [/(^|\.)(medium\.com|substack\.com|dev\.to|reddit\.com|youtube\.com|x\.com|twitter\.com|linkedin\.com|news\.ycombinator\.com)$/, 'secondary'],
];

/** Classified from the locator alone. A title or a label in the register is a claim, so it is not used. */
export function classify(canonical: string | null): SourceClass {
  if (!canonical) return 'unknown';
  if (canonical.startsWith('drive:')) return 'internal_research';
  if (canonical.startsWith('arxiv:')) return 'preprint';
  if (canonical.startsWith('doi:')) return 'peer_reviewed';
  const host = new URL(canonical).hostname;
  return HOSTS.find(([re]) => re.test(host))?.[1] ?? 'unknown';
}

const BASE: Record<SourceClass, number> = { standard: 90, peer_reviewed: 85, official_docs: 80, code_repository: 70, preprint: 65, internal_research: 60, model_card: 55, secondary: 35, unknown: 20 };

export type Reliability = { score: number; factors: string[] };

/** 0 to 100, for ordering and review effort. It grants nothing: rights are decided elsewhere and never read this. */
export function scoreReliability(input: { sourceClass: SourceClass; provenance: Provenance['status']; observedAt?: string; asOf: string; contradicted?: boolean }): Reliability {
  let score = BASE[input.sourceClass];
  const factors = [`class_${input.sourceClass}:${score}`];
  const cap = (max: number, why: string) => { if (score > max) score = max; factors.push(`${why}:cap${max}`); };
  if (input.observedAt) {
    const days = (utcMs(input.asOf) - utcMs(input.observedAt)) / 86_400_000;
    if (days > 180) { score -= 10; factors.push('observed_over_180_days_ago:-10'); }
  }
  if (input.contradicted) { score -= 20; factors.push('contradicted:-20'); }
  if (input.provenance === 'unverified') cap(40, 'provenance_unverified');
  if (input.provenance === 'failed') cap(0, 'provenance_failed');
  return { score: Math.max(0, score), factors };
}

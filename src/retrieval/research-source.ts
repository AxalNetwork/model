import type { IngestedSource } from '../intake/index.ts';
import type { SourceInput } from './store.ts';

/** An ingested document as an index source. Citations name its opaque key, so an answer never carries a private link. */
export const sourceFromIngest = (s: IngestedSource, scope: string, observedAt: string): SourceInput => ({
  rightsKey: s.entry.sourceKey, sourceId: s.entry.sourceKey, lane: 'research', scope, revision: s.entry.revision, contentDigest: s.contentDigest,
  title: s.entry.title, reliability: s.entry.reliability.score, observedAt, chunks: s.chunks, ...(s.parser ? { parser: s.parser, held: s.held ?? [] } : {}),
});

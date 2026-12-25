import { sha256, chunkBlocks, parseMarkdown, appendRevocation, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { readFileSync } from 'node:fs';
import type { AskOptions } from '../ask.ts';
import { codeBlocks } from '../code-source.ts';
import type { CaseSet } from '../evaluate.ts';
import { EvidenceStore, type Lane, type Reader, type SourceInput } from '../store.ts';

type Doc = { id: string; lane: Lane; title: string; text: string; revision?: string; rights?: 'none' | 'expired' | 'revoked'; scope?: string; observedAt?: string };
const read = (n: string) => JSON.parse(readFileSync(new URL(`../../../fixtures/intake/retrieval/${n}`, import.meta.url), 'utf8'));
export const corpus: { commit: string; now: string; documents: Doc[] } = read('corpus.json');
export const cases: CaseSet = read('cases.json');
export const PURPOSE = 'internal_engineering_research';
export const reader: Reader = { principal: 'reader-1', purpose: PURPOSE, scopes: ['engineering'], lanes: ['research', 'code', 'live'] };
export const rights = (d: Pick<Doc, 'id' | 'lane'>) => (d.lane === 'code' ? 'src_repo' : `src_${d.id}`);

export const decide = (key: string, revision: string, expiresAt = '2026-07-01T00:00:00Z'): RightsDecision[] => (['storage', 'indexing', 'retrieval'] as const).map((use) => ({
  id: `${key}-${revision}-${use}`, sourceKey: key, revision, use, verdict: 'allow', purpose: PURPOSE, evidence: ['synthetic'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-01-01T00:00:00Z', expiresAt,
}));
export function toSource(d: Doc): SourceInput {
  const revision = d.revision ?? 'r1';
  const blocks = d.lane === 'code' && !d.id.endsWith('.md') ? codeBlocks(d.text) : parseMarkdown(d.text).blocks;
  return { rightsKey: rights(d), sourceId: d.id, lane: d.lane, scope: d.scope ?? 'engineering', revision, contentDigest: sha256(d.text), title: d.title, reliability: 60, observedAt: d.observedAt ?? '2026-01-15T11:58:00Z', chunks: chunkBlocks(blocks, { sourceKey: d.id, revision }) };
}
export const withdraw = (ledger: LedgerEntry[], key: string, uses: 'all' | ('retrieval' | 'indexing')[] = 'all') => appendRevocation(ledger, { sourceKey: key, uses, reason: 'withdrawn', actor: 'owner', at: '2026-01-15T11:59:00Z' });

/** Indexes every document as it stood when its rights were good. The lapse and the withdrawal come afterwards. */
export function build(path = ':memory:', docs = corpus.documents) {
  const store = new EvidenceStore(path);
  const purpose = (d: Doc) => (d.rights === 'none' ? 'something else' : PURPOSE);
  store.putDecisions(docs.flatMap((d) => decide(rights(d), d.revision ?? 'r1', d.rights === 'expired' ? '2026-01-15T06:00:00Z' : undefined).map((x) => ({ ...x, purpose: purpose(d) }))).filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i));
  for (const d of docs) store.putSource(toSource(d), { purpose: purpose(d), now: '2026-01-15T00:00:00Z', ledger: [] });
  const state = { ledger: docs.filter((d) => d.rights === 'revoked').reduce((l, d) => withdraw(l, rights(d)), [] as LedgerEntry[]), now: corpus.now };
  const options: AskOptions = { store, reader, commit: corpus.commit, now: () => state.now, ledger: () => state.ledger };
  return { store, state, options, held: () => ({ ledger: state.ledger, now: state.now }) };
}

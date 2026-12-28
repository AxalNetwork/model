import { deriveId, linkTo, seal, type Actor, type Claim as ClaimRecord, type SourceRef } from '#shared';
import { describeLocator, sha256 } from '../intake/index.ts';
import type { Answer } from './ask.ts';
import type { Citation } from './claims.ts';

export type RecordContext = { project: string; taskId: string; sourceSha: string; policyVersion: string; createdAt: string; actor: Actor; repository: string };
/** What a withdrawal of each SourceRef would name. The record itself pins only the quoted span. */
export type SourceKey = { source: string; key: string; file: string | null; };
/** What a cached copy came from: `CacheOrigin.sources` in memory. The place lets it notice when only that page of a file is held back. */
export type Origin = { key: string; file: string | null; at: string };
const BASIS = { research: 'research_proposal', code: 'source_code', live: 'live_observation' } as const;

function sourceRecord(c: Citation, x: RecordContext): SourceRef {
  const lines = c.locator.kind === 'lines' ? c.locator : null, code = c.lane === 'code';
  return seal<'SourceRef'>({
    kind: 'SourceRef', id: deriveId('src', c.sourceId, c.revision, c.locator, c.quote), project: x.project, taskId: x.taskId, sourceSha: x.sourceSha, policyVersion: x.policyVersion, createdAt: x.createdAt, actor: x.actor, links: [],
    sourceType: code ? 'git_blob' : c.lane === 'live' ? 'live_endpoint' : 'drive_revision',
    // A private document is named by its opaque key, never by a link or a title.
    locator: code ? x.repository : `${c.sourceId} ${describeLocator(c.locator)}`, revision: c.revision, path: code ? c.sourceId : null, startLine: code ? lines?.start ?? null : null, endLine: code ? lines?.end ?? null : null,
    contentDigest: sha256(c.quote), rights: 'permitted', sensitivity: code ? 'public' : 'internal', observedAt: x.createdAt, evidenceState: 'observed',
  });
}

/** An answer as shared records: one Claim for each passage, linked to the SourceRef of every span it quotes. */
export function toRecords(a: Answer, x: RecordContext): { sources: SourceRef[]; claims: ClaimRecord[]; sourceKeys: SourceKey[]; origins: Origin[] } {
  const sources: SourceRef[] = [], claims: ClaimRecord[] = [], sourceKeys: SourceKey[] = [], origins: Origin[] = [];
  for (const c of a.claims) {
    const refs = c.citations.map((s) => sourceRecord(s, x));
    sources.push(...refs);
    c.citations.forEach((s, i) => { sourceKeys.push({ source: refs[i]!.id, key: s.rightsKey, file: s.fileDigest }); origins.push({ key: s.rightsKey, file: s.fileDigest, at: describeLocator(s.locator) }); });
    // Code and observations were read directly. A document only reports what it says. Nothing here is verified.
    const lane = c.citations[0]!.lane;
    claims.push(seal<'Claim'>({
      kind: 'Claim', id: deriveId('clm', a.question, c.text, refs.map((r) => r.digest)), project: x.project, taskId: x.taskId, sourceSha: x.sourceSha, policyVersion: x.policyVersion, createdAt: x.createdAt, actor: x.actor,
      links: refs.map((r) => linkTo('supports', r)), statement: c.text, basis: BASIS[lane], evidenceState: lane === 'research' ? 'reported' : 'observed', uncertainty: a.conflicts.length ? 'Another source disagrees.' : null,
    }));
  }
  return { sources, claims, sourceKeys, origins };
}

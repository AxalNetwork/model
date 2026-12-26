/** Turns a span of the mirror into the shared SourceRef record (contracts/v1), checked against the bytes it cites. */
import { AxalError, deriveId, seal, sha256, type Actor, type SourceRef as SharedSourceRef } from '#shared';
import { gitBlobId } from './canonical.ts';
import type { SourceRef } from './contract.ts';

export interface CitationContext { project: string; taskId: string; policyVersion: string; actor: Actor; createdAt: string; observedAt: string }

/** `content` is the whole blob. The shared digest covers the cited lines, without the line end after the last one. */
export function citation(ref: SourceRef, content: Uint8Array, context: CitationContext): SharedSourceRef {
  if (gitBlobId(Buffer.from(content)) !== ref.blob) throw new AxalError('CITATION_BLOB_MISMATCH', 'the content is not the blob that is cited');
  const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content).split('\n');
  if (ref.startLine < 1 || ref.endLine < ref.startLine || ref.endLine > lines.length) throw new AxalError('CITATION_RANGE_INVALID', 'the cited lines do not exist');
  const { createdAt, observedAt, ...envelope } = context;
  return seal<'SourceRef'>({
    kind: 'SourceRef', id: deriveId('src', context.taskId, ref.repository, ref.commit, ref.path, ref.startLine, ref.endLine), ...envelope, sourceSha: ref.commit, createdAt, links: [],
    sourceType: 'git_blob', locator: `${ref.repository}@${ref.commit.slice(0, 12)}:${ref.path}`.slice(0, 500), revision: ref.commit, path: ref.path, startLine: ref.startLine, endLine: ref.endLine,
    contentDigest: sha256(lines.slice(ref.startLine - 1, ref.endLine).join('\n')), rights: 'permitted', sensitivity: 'internal', observedAt, evidenceState: 'observed',
  });
}

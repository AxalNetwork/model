import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, sha256, validateRecord, type AxalError } from '#shared';
import { citation, classifier, gitBlobId, SOURCE_REF_SCHEMA, type ExclusionCode, type Manifest, type SourceRef } from '../index.ts';

const COMMIT = 'a'.repeat(40);
const content = Buffer.from('één\ntwee\r\ndrie\n');
const ref: SourceRef = { schemaVersion: SOURCE_REF_SCHEMA, repository: 'fixture/repo', commit: COMMIT, path: 'src/a.ts', blob: gitBlobId(content), startLine: 1, endLine: 2, startByte: 0, endByte: 11 };
const context = { project: 'studioos-engineering', taskId: 'task_00000001', policyVersion: 'policy-1', actor: { type: 'tool', id: 'tool:mirror', profile: null }, createdAt: '2026-01-01T00:00:00.000Z', observedAt: '2026-01-01T00:00:00.000Z' } as const;

test('a mirror span becomes a valid shared SourceRef over the exact cited text', () => {
  const record = citation(ref, content, context);
  assert.deepEqual(validateRecord(record, { project: context.project, kind: 'SourceRef' }).ok, true);
  assert.equal(record.contentDigest, sha256('één\ntwee\r'));
  assert.deepEqual([record.revision, record.path, record.startLine, record.endLine], [COMMIT, 'src/a.ts', 1, 2]);
});

test('a citation refuses other bytes and lines that do not exist', () => {
  const code = (expected: string) => (error: unknown): boolean => (error as AxalError).code === expected;
  assert.throws(() => citation(ref, Buffer.from('other'), context), code('CITATION_BLOB_MISMATCH'));
  assert.throws(() => citation({ ...ref, endLine: 9 }, content, context), code('CITATION_RANGE_INVALID'));
});

test('the classifier knows only what this manifest holds', () => {
  const entry = (path: string, code: ExclusionCode | null): Manifest['entries'][number] => ({ path, mode: '100644', blob: 'b'.repeat(40), size: 1, language: null, status: 'production', role: 'source', provenance: 'authored', shipping: 'unknown', unit: null, rule: 'r', reason: 'r', evidence: [], gates: [], contentSha256: null, exclusion: code ? { code, detail: '' } : null });
  const manifest = { repository: 'fixture/repo', commit: COMMIT, entries: [entry('src/a.ts', null), entry('cfg/a.ts', null), entry('cfg/.env', 'secret-path'), entry('x.zip', 'archive')], digest: digestOf('x') } as unknown as Manifest;
  const classify = classifier(manifest);
  const ask = (type: string, id: string): string | null => classify({ type, id });
  assert.deepEqual([ask('path', 'src/a.ts'), ask('path', 'src/'), ask('path', 'cfg/'), ask('path', 'cfg/.env')], ['internal_engineering', 'internal_engineering', 'credential', 'credential']);
  assert.deepEqual([ask('path', 'x.zip'), ask('path', 'src'), ask('path', 'gone.ts'), ask('path', 'none/'), ask('tool', 'src/a.ts')], [null, null, null, null, null]);
  assert.deepEqual([ask('graph', `fixture/repo@${COMMIT}`), ask('snapshot', `fixture/repo@${'b'.repeat(40)}`), ask('graph', 'fixture/repo')], ['internal_engineering', null, null]);
});

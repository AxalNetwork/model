import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize } from '#shared';
import { ARTIFACT_LIMITS, assertionId, checkStatus, importArtifact, listEvidenceArtifacts, syncChecks, syncRules, syncRuns, type ArtifactDescriptor, type EvidenceStore, type ImportReport, type Send } from '../index.ts';
import { bytes, digest, FakeGitHub, rawCheck, rawJob, rawRun, REPO, reply, rule, sha, zip, type ZipEntry } from './fake.ts';

const HEAD = sha(5);
const STORAGE = 'https://productionresultssa2.blob.core.windows.net/results/x?sig=signed';
const line = (extra: Record<string, unknown> = {}): Record<string, unknown> => {
  const base = { schemaVersion: 'axal.release-assertion/1', repository: REPO, runId: 70, attempt: 1, jobId: 1, headSha: HEAD, oracle: 'http-status', outcome: 'pass', subject: 'GET /healthz', expected: '200', actual: '200', ...extra };
  return { assertionId: assertionId('unit', base.oracle as string, base.subject as string), ...base, ...('assertionId' in extra ? { assertionId: extra['assertionId'] } : {}) };
};
const text = (...lines: Record<string, unknown>[]): Buffer => Buffer.from(lines.map((item) => `${canonicalize(item)}\n`).join(''));
const file = (content: Buffer, extra: Partial<ZipEntry> = {}): ZipEntry => ({ name: 'evidence.jsonl', content, ...extra });

interface Setup { content?: Buffer; stated?: string | null; location?: string; size?: number; send?: (url: string) => Awaited<ReturnType<Send>> | null }
async function attempt(options: Setup, shared?: { store: EvidenceStore; fake: FakeGitHub }): Promise<{ report: ImportReport; store: EvidenceStore; fake: FakeGitHub; seen: { url: string; headers: Record<string, string> }[]; again: () => Promise<ImportReport> }> {
  const fake = shared?.fake ?? new FakeGitHub();
  let store = shared?.store;
  if (!store) {
    fake.runs.set(HEAD, [rawRun(70, HEAD)]);
    fake.jobs.set('70/1', [rawJob(1, 70, HEAD)]);
    fake.rules.set('main', [rule('unit')]);
    fake.checks.set(HEAD, [rawCheck(1, 'unit', HEAD, 'success')]);
    const context = fake.setup();
    store = context.store;
    await syncRuns(context, HEAD); await syncRules(context, 'main'); await syncChecks(context, HEAD);
  }
  const content = options.content ?? zip([file(text(line()))]);
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const send: Send = async (request) => {
    seen.push(request);
    const special = options.send?.(request.url);
    if (special) return special;
    if (request.url.startsWith('https://api.github.com/')) return { status: 302, headers: { location: options.location ?? STORAGE }, body: bytes() };
    return { status: 200, headers: {}, body: bytes(content) };
  };
  const descriptor: ArtifactDescriptor = { artifactId: 9, runId: 70, headSha: HEAD, digest: options.stated === undefined ? digest(content) : options.stated, size: options.size ?? content.length };
  const go = (): Promise<ImportReport> => importArtifact({ store, send, clock: fake.clock, credential: () => 'planted-credential' }, descriptor);
  return { report: await go(), store, fake, seen, again: go };
}
/** Rejected with this code, with nothing stored, no checkpoint moved, and the check result unchanged. */
async function rejects(expected: string, options: Setup): Promise<Awaited<ReturnType<typeof attempt>>> {
  const result = await attempt(options);
  assert.equal(result.report.status === 'rejected' ? result.report.code : result.report.status, expected);
  assert.deepEqual([result.store.current('assertion').length, result.store.importedDigest('9')], [0, null]);
  assert.equal(checkStatus(result.store, { headSha: HEAD, branch: 'main', clock: result.fake.clock }).verdict, 'all-satisfied');
  return result;
}

test('a good artifact is imported once and attributed', async () => {
  const { report, store, again } = await attempt({});
  assert.deepEqual(report, { status: 'imported', artifactId: 9, records: 1 });
  assert.deepEqual(await again(), { status: 'already-imported', artifactId: 9, records: 0 });
  const [record] = store.onCommit<never>('assertion' as never, HEAD) as unknown as { runId: number; jobId: number; artifactDigest: string }[];
  assert.deepEqual([record!.runId, record!.jobId, record!.artifactDigest.length], [70, 1, 71]);
});

test('control 1: only permitted storage over HTTPS, and the credential is not forwarded', async () => {
  for (const location of ['http://productionresultssa2.blob.core.windows.net/x', 'https://evil.example/x', 'https://productionresultssa2.blob.core.windows.net.evil.example/x', 'https://user@productionresultssa2.blob.core.windows.net/x', 'https://productionresultssa2.blob.core.windows.net:8443/x', 'nonsense']) {
    const { seen } = await rejects('ARTIFACT_DESTINATION', { location });
    assert.equal(seen.length, 1, location);
  }
  await rejects('ARTIFACT_DESTINATION', { send: (url) => (url === STORAGE ? { status: 307, headers: { location: 'https://evil.example' }, body: bytes() } : null) });
  const { seen } = await attempt({});
  assert.equal(seen[0]!.headers['authorization'], 'Bearer planted-credential');
  assert.ok(!JSON.stringify(seen[1]).includes('planted-credential'));
});

test('control 2: the bytes must match the digest GitHub stated', async () => {
  await rejects('ARTIFACT_DIGEST', { stated: digest(Buffer.from('other')) });
  await rejects('ARTIFACT_DIGEST', { stated: null });
});

test('control 3: the download stops at the limit, whatever size was stated', async () => {
  let sent = 0;
  async function* endless(): AsyncGenerator<Uint8Array> { for (;;) { sent += 65_536; yield new Uint8Array(65_536); } }
  await rejects('ARTIFACT_TOO_LARGE', { send: (url) => (url === STORAGE ? { status: 200, headers: {}, body: endless() } : null) });
  assert.ok(sent <= ARTIFACT_LIMITS.download + 2 * 65_536);
  await rejects('ARTIFACT_TOO_LARGE', { size: ARTIFACT_LIMITS.download + 1 });
});

test('control 4: expanded size, entry names and entry types', async () => {
  const bomb = Buffer.alloc(ARTIFACT_LIMITS.expanded + 1, 32);
  await rejects('ARTIFACT_EXPANDED_TOO_LARGE', { content: zip([file(bomb)]) });
  await rejects('ARTIFACT_EXPANDED_TOO_LARGE', { content: zip([file(bomb, { claimedSize: 10 })]) });
  const good = text(line());
  for (const entries of [[file(good, { mode: 0o120777 })], [file(good, { mode: 0o040755 })], [file(good, { name: '../evidence.jsonl' })], [file(good, { name: '/evidence.jsonl' })], [file(good, { name: 'evidence.jsonl/' })], [file(good), file(good)], [file(good, { flags: 1 })], []]) await rejects('ARTIFACT_ENTRY_REFUSED', { content: zip(entries) });
  const plain = zip([file(good)]);
  for (const content of [Buffer.concat([plain, Buffer.from('x')]), plain.subarray(5), Buffer.from('not a zip'), zip([file(good, { claimedSize: 10 })])]) await rejects('ARTIFACT_ARCHIVE_MALFORMED', { content });
});

test('control 5: personal data is replaced and credentials refuse the artifact, before storage', async () => {
  const token = `${'gh'}p_${'b'.repeat(40)}`;
  const { report } = await rejects('ARTIFACT_NOT_REDACTED', { content: zip([file(text(line(), line({ subject: `GET /x?t=${token}` })))]) });
  assert.ok(!JSON.stringify(report).includes(token));
  const { store } = await attempt({ content: zip([file(text(line({ subject: 'GET /users/a.person@example.com' })))]) });
  const stored = JSON.stringify(store.db.all('SELECT record FROM evidence'));
  assert.ok(stored.includes('[email]') && !stored.includes('a.person'));
});

test('control 6: one bad line stores nothing, and a replay with another result is refused', async () => {
  await rejects('ARTIFACT_ORACLE', { content: zip([file(text(line(), line({ subject: 'GET /b', actual: '500' })))]) });
  const first = await attempt({});
  const changed = zip([file(text(line({ actual: '500', outcome: 'fail' })))]);
  const second = await attempt({ content: changed }, first);
  assert.equal(second.report.status === 'rejected' && second.report.code, 'ARTIFACT_REPLAY_CONFLICT');
  // The same assertion through another artifact: the transaction rolls back its other lines too.
  const send: Send = async (request) => (request.url.includes('api.github.com') ? { status: 302, headers: { location: STORAGE }, body: bytes() } : { status: 200, headers: {}, body: bytes(mixed) });
  const mixed = zip([file(text(line({ subject: 'GET /new' }), line({ actual: '500', outcome: 'fail' })))]);
  const third = await importArtifact({ store: first.store, send, clock: first.fake.clock }, { artifactId: 10, runId: 70, headSha: HEAD, digest: digest(mixed), size: mixed.length });
  assert.equal(third.status === 'rejected' && third.code, 'ARTIFACT_REPLAY_CONFLICT');
  assert.deepEqual([first.store.current('assertion').length, first.store.importedDigest('10')], [1, null]);
});

test('control 7: strict UTF-8 and closed, canonical JSON lines', async () => {
  const good = canonicalize(line());
  for (const content of [
    Buffer.concat([Buffer.from([0xff]), text(line())]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text(line())]), Buffer.from(good), Buffer.from(`${good}\n\n`), Buffer.from(`${good}\r\n`), Buffer.from('[]\n'), Buffer.from(''),
    Buffer.from(`${good.replace('"attempt":1', '"attempt":2,"attempt":1')}\n`), text({ ...line(), extra: 1 }), text((({ actual: _, ...rest }) => rest)(line())), text(line({ schemaVersion: 'axal.release-assertion/2' })), text(line({ expected: 200 })), text(line({ jobId: '1' })), text(line({ attempt: 1.5 })),
  ]) await rejects('ARTIFACT_ENCODING', { content: zip([file(content)]) });
});

test('control 8: repository, run, attempt and job must be known', async () => {
  for (const extra of [{ repository: 'other/repo' }, { runId: 71 }, { attempt: 2 }, { jobId: 2 }]) await rejects('ARTIFACT_ATTRIBUTION', { content: zip([file(text(line(extra)))]) });
});

test('control 9: a failing import is a report, never an exception', async () => {
  const { report } = await rejects('ARTIFACT_IMPORT_FAILED', { send: () => { throw new Error('planted-credential in a stack trace'); } });
  assert.ok(!JSON.stringify(report).includes('planted-credential'));
  await rejects('ARTIFACT_UNAVAILABLE', { send: () => ({ status: 410, headers: {}, body: bytes() }) });
});

test('control 10: assertion ids are derived, stable and unique', async () => {
  assert.equal(assertionId('unit', 'http-status', 'GET /healthz'), assertionId('unit', 'http-status', 'GET /healthz'));
  assert.notEqual(assertionId('unit', 'http-status', 'a'), assertionId('unit', 'exit-code', 'a'));
  await rejects('ARTIFACT_ASSERTION_ID', { content: zip([file(text(line({ assertionId: 'as_1' })))]) });
  await rejects('ARTIFACT_ASSERTION_ID', { content: zip([file(text(line(), line()))]) });
});

test('control 11: the outcome must follow from expected and actual', async () => {
  for (const extra of [{ actual: '500' }, { outcome: 'fail' }, { actual: null }, { oracle: 'vibes' }, { oracle: 'constructor' }, { expected: 'ok', actual: 'ok' }, { expected: null }, { outcome: 'great' }]) await rejects('ARTIFACT_ORACLE', { content: zip([file(text(line(extra)))]) });
});

test('control 12: only the exact commit of the run', async () => {
  await rejects('ARTIFACT_REVISION', { content: zip([file(text(line({ headSha: sha(6) })))]) });
});

test('the artifact list keeps its run and drops expired entries', async () => {
  const fake = new FakeGitHub();
  const item = (id: number, run: number, extra = {}): Record<string, unknown> => ({ id, name: 'axal-release-evidence', expired: false, digest: digest(Buffer.from('x')), size_in_bytes: 5, workflow_run: { id: run, head_sha: HEAD }, ...extra });
  fake.before = () => reply({ artifacts: [item(1, 70), item(2, 70, { expired: true }), item(3, 70, { name: 'other' })] });
  const { github } = fake.setup();
  assert.deepEqual((await listEvidenceArtifacts(github, 70)).map((entry) => entry.artifactId), [1]);
  fake.before = () => reply({ artifacts: [item(1, 71)] });
  await assert.rejects(listEvidenceArtifacts(github, 70));
});

/**
 * Import of sanitized release-evidence artifacts (#10). Twelve controls, each
 * with its own error code and a negative test in `test/artifact.test.ts`:
 *
 *  1 ARTIFACT_DESTINATION      HTTPS to a permitted storage host, and no credential is forwarded to it
 *  2 ARTIFACT_DIGEST           bytes match the digest GitHub's API stated
 *  3 ARTIFACT_TOO_LARGE        download size, enforced while streaming
 *  4 ARTIFACT_ENTRY_REFUSED / ARTIFACT_EXPANDED_TOO_LARGE   entry names and types, expanded size
 *  5 ARTIFACT_NOT_REDACTED     personal data is replaced, and credentials refuse the artifact, before anything is stored
 *  6 ARTIFACT_REPLAY_CONFLICT  records and checkpoint commit together; the same artifact twice is a no-op
 *  7 ARTIFACT_ENCODING         strict UTF-8, canonical JSON lines, no unknown field
 *  8 ARTIFACT_ATTRIBUTION      repository, run, attempt and job must be ones we read from GitHub
 *  9 (never throws)            a failed import is a report, not an exception, and changes no check result
 * 10 ARTIFACT_ASSERTION_ID     ids derive from what is asserted, so they are the same in every run
 * 11 ARTIFACT_ORACLE           the outcome must follow from expected and actual
 * 12 ARTIFACT_REVISION         the exact commit the run was for
 */
import { AxalError, canonicalize, deriveId, nowUtc, sha256, type Clock } from '#shared';
import type { AssertionRecord, JobRecord, RunRecord } from './contract.ts';
import { attribute, int, list, obj, sha as requireSha } from './normalize.ts';
import { isClean, redact } from './redact.ts';
import type { EvidenceStore } from './store.ts';
import { API, ReadError, readBounded, type ReadOnlyGitHub, type Send } from './transport.ts';
import { readZip } from './zip.ts';

export const ARTIFACT_NAME = 'axal-release-evidence';
export const ARTIFACT_FILE = 'evidence.jsonl';
export const ARTIFACT_LIMITS = Object.freeze({ download: 256 * 1024, expanded: 1024 * 1024, lines: 2_000 });
/** Where GitHub stores artifacts. A redirect to any other host is refused. */
const STORAGE = /^(?:productionresultssa\d{1,3}\.blob\.core\.windows\.net|[a-z0-9-]{1,60}\.actions\.githubusercontent\.com)$/;

export type ImportReport =
  | { status: 'imported' | 'already-imported'; artifactId: number; records: number }
  | { status: 'rejected'; artifactId: number; code: string; reason: string };

/** What the API said about an artifact, on the authenticated listing of the run. */
export interface ArtifactDescriptor { artifactId: number; runId: number; headSha: string; digest: string | null; size: number }

const refuse = (code: string, message: string): never => { throw new AxalError(code, message); };

export async function listEvidenceArtifacts(github: ReadOnlyGitHub, runId: number): Promise<ArtifactDescriptor[]> {
  const { json } = await github.request('GET', `actions/runs/${runId}/artifacts`, { name: ARTIFACT_NAME, per_page: 100 });
  return list(obj(json)['artifacts'], 'artifacts').map((item) => obj(item)).filter((item) => item['name'] === ARTIFACT_NAME && item['expired'] !== true).map((item) => {
    const run = obj(item['workflow_run'], 'workflow run');
    if (run['id'] !== runId) throw new ReadError('attribution-mismatch', 'the artifact belongs to another run');
    return { artifactId: int(item['id'], 'artifact id'), runId, headSha: requireSha(run['head_sha'], 'artifact head'), digest: typeof item['digest'] === 'string' ? item['digest'] : null, size: int(item['size_in_bytes'], 'size') };
  });
}

/** Two requests: GitHub answers with a signed address, then storage is asked without any credential. */
async function download(send: Send, repository: string, descriptor: ArtifactDescriptor, credential: (() => string) | undefined): Promise<Buffer> {
  const token = credential?.();
  const first = await send({ method: 'GET', url: `${API}/repos/${repository}/actions/artifacts/${descriptor.artifactId}/zip`, headers: { 'user-agent': 'axal-model-reader', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  if (first.status !== 302) return refuse('ARTIFACT_UNAVAILABLE', `GitHub answered ${first.status}`);
  let target: URL;
  try { target = new URL(first.headers['location'] ?? ''); } catch { return refuse('ARTIFACT_DESTINATION', 'the redirect has no usable address'); }
  if (target.protocol !== 'https:' || target.port !== '' || target.username !== '' || target.password !== '' || !STORAGE.test(target.hostname)) return refuse('ARTIFACT_DESTINATION', 'the redirect leaves the permitted storage hosts');
  const second = await send({ method: 'GET', url: target.href, headers: { 'user-agent': 'axal-model-reader' } });
  if (second.status >= 300 && second.status < 400) return refuse('ARTIFACT_DESTINATION', 'storage redirected again');
  if (second.status !== 200) return refuse('ARTIFACT_UNAVAILABLE', `storage answered ${second.status}`);
  return readBounded(second.body, ARTIFACT_LIMITS.download, () => new AxalError('ARTIFACT_TOO_LARGE', 'the download passes the limit'));
}

const FIELDS = ['actual', 'assertionId', 'attempt', 'expected', 'headSha', 'jobId', 'oracle', 'outcome', 'repository', 'runId', 'schemaVersion', 'subject'];
export const LINE_SCHEMA = 'axal.release-assertion/1';
/** The same assertion has the same id in every run, attempt and commit. */
export const assertionId = (jobName: string, oracle: string, subject: string): string => deriveId('as', jobName, oracle, subject);

const SHA40 = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COUNT = /^\d{1,9}$/;
/** Shape of the values each oracle compares. */
const ORACLES: Record<AssertionRecord['oracle'], RegExp> = { 'exit-code': /^\d{1,3}$/, 'test-count': COUNT, 'http-status': /^[1-5]\d\d$/, 'version-match': SHA40, 'ledger-digest': DIGEST };

/** Recheck values and outcome when the same evidence is consumed from a stored bundle. */
export function validAssertionOutcome(oracle: AssertionRecord['oracle'], expected: string | null, actual: string | null, outcome: AssertionRecord['outcome']): boolean {
  if (!Object.hasOwn(ORACLES, oracle)) return false;
  const shape = ORACLES[oracle];
  if (expected === null || !shape.test(expected) || (actual !== null && !shape.test(actual))) return false;
  if (actual === null) return outcome === 'skipped' || outcome === 'unavailable';
  return outcome === (actual === expected ? 'pass' : 'fail');
}

function decode(content: Buffer): Record<string, unknown>[] {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content); } catch { return refuse('ARTIFACT_ENCODING', 'the file is not UTF-8'); }
  if (!text.endsWith('\n')) return refuse('ARTIFACT_ENCODING', 'the last line is cut off');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length > ARTIFACT_LIMITS.lines) return refuse('ARTIFACT_ENCODING', 'too many lines');
  return lines.map((line, index) => {
    let value: unknown;
    try { value = JSON.parse(line) as unknown; } catch { return refuse('ARTIFACT_ENCODING', `line ${index + 1} is not JSON`); }
    // Canonical text has one spelling, which also rules out repeated keys that parsers resolve differently.
    let canonical: string | null = null;
    try { canonical = canonicalize(value); } catch { /* reported below */ }
    if (value === null || typeof value !== 'object' || Array.isArray(value) || canonical !== line) return refuse('ARTIFACT_ENCODING', `line ${index + 1} is not a canonical JSON object`);
    const record = value as Record<string, unknown>;
    if (Object.keys(record).join() !== FIELDS.join() || record['schemaVersion'] !== LINE_SCHEMA) return refuse('ARTIFACT_ENCODING', `line ${index + 1} has missing or unknown fields`);
    return record;
  });
}

function toRecord(raw: Record<string, unknown>, where: { store: EvidenceStore; descriptor: ArtifactDescriptor; digest: string; observedAt: string }): AssertionRecord {
  const { store, descriptor } = where;
  const { runId, attempt, jobId } = raw as { runId: number; attempt: number; jobId: number };
  const strings = [raw['subject'], raw['oracle'], raw['outcome'], raw['headSha'], raw['assertionId']];
  if ([runId, attempt, jobId].some((value) => !Number.isSafeInteger(value) || value < 1)) return refuse('ARTIFACT_ENCODING', 'an id is not a whole number');
  if (strings.some((value) => typeof value !== 'string') || [raw['expected'], raw['actual']].some((value) => value !== null && typeof value !== 'string')) return refuse('ARTIFACT_ENCODING', 'a field has the wrong type');
  if ((raw['subject'] as string).length > 300) return refuse('ARTIFACT_ENCODING', 'a subject is too long');
  if (raw['repository'] !== store.repository || runId !== descriptor.runId) return refuse('ARTIFACT_ATTRIBUTION', 'an assertion names another repository or run');
  const run = store.one<RunRecord>('run', `${runId}/${attempt}`);
  const job = store.one<JobRecord>('job', `${runId}/${attempt}/${jobId}`);
  if (!run || !job) return refuse('ARTIFACT_ATTRIBUTION', 'an assertion names an attempt or job that GitHub did not report');
  if (raw['headSha'] !== descriptor.headSha || raw['headSha'] !== run.headSha || raw['headSha'] !== job.headSha) return refuse('ARTIFACT_REVISION', 'an assertion is for another commit than its run');
  const subject = raw['subject'] as string;
  const oracle = raw['oracle'] as AssertionRecord['oracle'];
  const outcome = raw['outcome'] as AssertionRecord['outcome'];
  const { expected, actual } = raw as { expected: string | null; actual: string | null };
  if (!Object.hasOwn(ORACLES, oracle)) return refuse('ARTIFACT_ORACLE', 'an assertion uses an unknown oracle');
  if (raw['assertionId'] !== assertionId(job.name, oracle, subject)) return refuse('ARTIFACT_ASSERTION_ID', 'an assertion id does not follow from its job, oracle and subject');
  if (expected === null || !validAssertionOutcome(oracle, expected, actual, outcome)) return refuse('ARTIFACT_ORACLE', 'the values or outcome do not suit the oracle');
  // Personal data is replaced; a credential means the producer is broken, so the whole artifact is refused.
  if (!isClean(subject)) return refuse('ARTIFACT_NOT_REDACTED', 'an assertion holds something that looks like a credential');
  return attribute<AssertionRecord>({ repository: store.repository, sourceUrl: `https://github.com/${store.repository}/actions/runs/${runId}/artifacts/${descriptor.artifactId}`, observedAt: where.observedAt }, {
    type: 'assertion', assertionId: raw['assertionId'], runId, attempt, jobId, headSha: raw['headSha'] as string, oracle, outcome, subject: redact(subject), expected, actual, artifactDigest: where.digest as AssertionRecord['artifactDigest'],
  });
}

export interface ImportOptions { store: EvidenceStore; send: Send; clock: Clock; credential?: () => string }

/** Never throws for a bad artifact: evidence reporting must not be able to fail, delay or decide a CI run. */
export async function importArtifact(options: ImportOptions, descriptor: ArtifactDescriptor): Promise<ImportReport> {
  const { artifactId } = descriptor;
  const { store } = options;
  try {
    if (descriptor.digest === null || !DIGEST.test(descriptor.digest)) return refuse('ARTIFACT_DIGEST', 'GitHub stated no digest for this artifact');
    const known = store.importedDigest(String(artifactId));
    if (known !== null) return known === descriptor.digest ? { status: 'already-imported', artifactId, records: 0 } : refuse('ARTIFACT_REPLAY_CONFLICT', 'this artifact was imported with other content');
    if (descriptor.size > ARTIFACT_LIMITS.download) return refuse('ARTIFACT_TOO_LARGE', 'the stated size passes the limit');
    const bytes = await download(options.send, store.repository, descriptor, options.credential);
    const digest = sha256(bytes);
    if (digest !== descriptor.digest) return refuse('ARTIFACT_DIGEST', 'the bytes do not match the digest GitHub stated');
    const content = readZip(bytes, { allowed: [ARTIFACT_FILE], maxExpanded: ARTIFACT_LIMITS.expanded }).get(ARTIFACT_FILE)!;
    const observedAt = nowUtc(options.clock);
    const records = decode(content).map((raw) => toRecord(raw, { store, descriptor, digest, observedAt }));
    const keys = new Set(records.map((record) => `${record.attempt}/${record.jobId}/${record.assertionId}`));
    if (keys.size !== records.length) return refuse('ARTIFACT_ASSERTION_ID', 'an assertion is reported twice');
    store.transaction(() => {
      for (const record of records) {
        const before = store.one<AssertionRecord>('assertion', `${record.runId}/${record.attempt}/${record.jobId}/${record.assertionId}`);
        if (before && (before.outcome !== record.outcome || before.expected !== record.expected || before.actual !== record.actual)) refuse('ARTIFACT_REPLAY_CONFLICT', 'an assertion was already reported with another result');
        if (!before) store.put(record);
      }
      store.setImported(String(artifactId), digest, observedAt);
    });
    return { status: 'imported', artifactId, records: records.length };
  } catch (error) {
    // Other errors are ours or the network's. Their text could quote data, so it is not repeated.
    return error instanceof AxalError ? { status: 'rejected', artifactId, code: error.code, reason: error.message } : { status: 'rejected', artifactId, code: 'ARTIFACT_IMPORT_FAILED', reason: 'the import stopped unexpectedly' };
  }
}

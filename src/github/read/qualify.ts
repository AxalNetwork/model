/**
 * Runs the reader against a real repository and prints a receipt (#10). It sends `GET` only, through the `gh` command,
 * which holds the credential, so this process never sees it. The receipt has counts and states, and no title, name or path.
 *
 *   node src/github/read/qualify.ts --repository owner/name --head SHA --branch main [--until SHA] [--pull N]
 *
 * A receipt speaks for the repository it names. It is no evidence that another repository can be read.
 */
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { AxalError, nowUtc, systemClock } from '#shared';
import { contradictions } from './agree.ts';
import { checkStatus, commitWindow, pullStatus } from './query.ts';
import { EvidenceStore } from './store.ts';
import { syncChecks, syncCommit, syncHistory, syncIssues, syncPull, syncPulls, syncRules, syncRuns, type SyncReport } from './sync.ts';
import { API, ENDPOINTS, ReadOnlyGitHub, type Send } from './transport.ts';

/** The answer as GitHub sent it: status line, headers, an empty line, body. `gh` ends with an error for 4xx, which is an answer too. */
export function parseAnswer(raw: Buffer): { status: number; headers: Record<string, string>; content: Buffer } {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  const [end, gap] = crlf >= 0 && (lf < 0 || crlf < lf) ? [crlf, 4] : [lf, 2];
  const lines = end < 0 ? [] : raw.subarray(0, end).toString('latin1').split(/\r?\n/);
  const status = Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(lines[0] ?? '')?.[1]);
  if (!Number.isInteger(status)) throw new AxalError('GITHUB_ANSWER_UNREADABLE', 'the command gave no HTTP answer');
  const headers = Object.fromEntries(lines.slice(1).flatMap((line) => { const at = line.indexOf(':'); return at > 0 ? [[line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()]] : []; }));
  return { status, headers, content: raw.subarray(end + gap) };
}

export const ghSend: Send = ({ method, url }) => new Promise((resolve, reject) => {
  if (method !== 'GET' || !url.startsWith(`${API}/repos/`)) { reject(new AxalError('GITHUB_MUTATION_REFUSED', 'this adapter only reads')); return; }
  const child = spawn('gh', ['api', '--include', '--method', 'GET', url.slice(API.length + 1)], { stdio: ['ignore', 'pipe', 'ignore'] });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => { chunks.push(chunk); });
  child.on('error', reject);
  child.on('close', () => { try { const { status, headers, content } = parseAnswer(Buffer.concat(chunks)); resolve({ status, headers, body: (async function* () { yield content; })() }); } catch (error) { reject(error as Error); } });
});

export interface QualifyOptions { repository: string; head: string; branch: string; until?: string; pull?: number; send: Send; clock: typeof systemClock }
export async function qualify({ repository, head, branch, until, pull, send, clock }: QualifyOptions): Promise<Record<string, unknown>> {
  const seen = new Map<string, Record<string, number>>();
  const watched: Send = async (request) => {
    const path = new URL(request.url).pathname.split('/').slice(4).join('/');
    const answer = await send(request);
    const name = ENDPOINTS.find((item) => new RegExp(`^${item.path}$`).test(path))!.path.replaceAll('[1-9][0-9]{0,18}', '{n}').replaceAll('[0-9a-f]{40}', '{sha}').replace('[A-Za-z0-9._%-]+', '{branch}');
    const counts = seen.get(name) ?? {};
    counts[answer.status] = (counts[answer.status] ?? 0) + 1;
    seen.set(name, counts);
    return answer;
  };
  const github = new ReadOnlyGitHub({ repository, send: watched, clock, wait: (ms) => new Promise((done) => { setTimeout(done, ms); }) });
  const store = new EvidenceStore(':memory:', repository, clock);
  const options = { github, store, clock };
  try {
    const reads: SyncReport[] = [
      await syncIssues(options), await syncPulls(options), ...(pull ? [await syncPull(options, pull)] : []), await syncCommit(options, head), await syncHistory(options, head, until ?? null),
      await syncRules(options, branch), await syncChecks(options, head), await syncRuns(options, head),
    ];
    const again = await syncIssues(options);
    const status = checkStatus(store, { headSha: head, branch, clock });
    const window = until ? commitWindow(store, until, head) : null;
    const show = ({ resource, coverage, records }: SyncReport): Record<string, unknown> => ({ resource, complete: coverage.complete, gaps: coverage.gaps.map((gap) => gap.code), records });
    return {
      schemaVersion: 'axal.github-read-receipt/1', repository, head, branch, observedAt: nowUtc(clock), methods: ['GET'], requests: github.requests,
      answers: Object.fromEntries([...seen].sort(([a], [b]) => (a < b ? -1 : 1))), reads: reads.map(show), repeated: show(again),
      required: { verdict: status.verdict, states: status.required.map((item) => item.state) }, window: window && { from: until, commits: window.commits.length, complete: window.complete, gaps: window.gaps },
      contradictions: contradictions(store, head).map((item) => item.kind),
      pull: pull ? (({ verdict, upToDate, reasons }) => ({ verdict, upToDate, reasons }))(pullStatus(store, { number: pull, clock })) : null,
      notExercised: ENDPOINTS.filter((item) => ![...seen.keys()].some((name) => name === item.path.replaceAll('[1-9][0-9]{0,18}', '{n}').replaceAll('[0-9a-f]{40}', '{sha}').replace('[A-Za-z0-9._%-]+', '{branch}'))).map((item) => item.why),
    };
  } finally { store.close(); }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { repository: { type: 'string' }, head: { type: 'string' }, branch: { type: 'string', default: 'main' }, until: { type: 'string' }, pull: { type: 'string' } } });
  if (!values.repository || !values.head) throw new Error('--repository and --head are required');
  console.log(JSON.stringify(await qualify({ repository: values.repository, head: values.head, branch: values.branch, ...(values.until ? { until: values.until } : {}), ...(values.pull ? { pull: Number(values.pull) } : {}), send: ghSend, clock: systemClock }), null, 2));
}

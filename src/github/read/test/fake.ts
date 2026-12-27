/** A synthetic GitHub: in-memory objects served through the same port the real transport uses. */
import { deflateRawSync } from 'node:zlib';
import { ManualClock, sha256 } from '#shared';
import { EvidenceStore, ReadOnlyGitHub, type Send, type WireResponse } from '../index.ts';
import { crc32 } from '../zip.ts';

export const REPO = 'fixture/repo';
export const sha = (n: number): string => n.toString(16).padStart(40, '0');
export const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString().replace('.000Z', 'Z');
type Json = Record<string, unknown>;

export async function* bytes(...chunks: Uint8Array[]): AsyncGenerator<Uint8Array> { for (const chunk of chunks) yield chunk; }
export const reply = (value: unknown, status = 200, headers: Record<string, string> = {}): WireResponse => ({ status, headers, body: bytes(Buffer.from(JSON.stringify(value))) });

export const rawIssue = (number: number, minute: number, extra: Json = {}): Json => ({ number, title: `Issue ${number}`, state: 'open', state_reason: null, labels: [{ name: 'bug' }], created_at: at(0), updated_at: at(minute), closed_at: null, body: 'private text', user: { login: 'someone' }, ...extra });
export const rawPull = (number: number, minute: number, extra: Json = {}): Json => ({ number, title: `Pull ${number}`, state: 'open', draft: false, labels: [], head: { sha: sha(number), ref: `branch-${number}` }, base: { sha: sha(1), ref: 'main', repo: { full_name: REPO } }, merge_commit_sha: sha(999), merged_at: null, body: null, created_at: at(0), updated_at: at(minute), ...extra });
export const rawCheck = (id: number, name: string, head: string, conclusion: string | null, extra: Json = {}): Json => ({ id, name, head_sha: head, status: conclusion ? 'completed' : 'queued', conclusion, started_at: at(id), completed_at: conclusion ? at(id + 1) : null, app: { id: 15368 }, ...extra });
export const rawRun = (id: number, head: string, attempt = 1, extra: Json = {}): Json => ({ id, run_attempt: attempt, workflow_id: 7, name: 'CI', path: '.github/workflows/ci.yml@main', event: 'pull_request', head_sha: head, head_branch: 'topic', status: 'completed', conclusion: 'success', created_at: at(1), run_started_at: at(1), updated_at: at(9), repository: { full_name: REPO }, ...extra });
export const rawJob = (id: number, run: number, head: string, attempt = 1, extra: Json = {}): Json => ({ id, run_id: run, run_attempt: attempt, head_sha: head, name: 'unit', status: 'completed', conclusion: 'success', created_at: at(1), started_at: at(2), completed_at: at(5), runner_id: 4, runner_name: 'machine-7', labels: ['ubuntu-latest'], steps: [{ number: 1, name: 'Run', status: 'completed', conclusion: 'success', started_at: at(2), completed_at: at(5) }], ...extra });
export const rawCommit = (n: number, ...parents: number[]): Json => ({ sha: sha(n), parents: parents.map((parent) => ({ sha: sha(parent) })), commit: { message: `Change ${n}`, committer: { date: at(n) } } });
export const rule = (...contexts: (string | [string, number])[]): Json => ({ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: contexts.map((entry) => (typeof entry === 'string' ? { context: entry } : { context: entry[0], integration_id: entry[1] })) } });

export class FakeGitHub {
  readonly clock = new ManualClock('2026-01-02T00:00:00.000Z');
  issues: Json[] = [];
  pulls: Json[] = [];
  files = new Map<number, Json[]>();
  rules = new Map<string, Json[]>();
  checks = new Map<string, Json[]>();
  statuses = new Map<string, Json[]>();
  runs = new Map<string, Json[]>();
  attempts = new Map<string, Json>();
  jobs = new Map<string, Json[]>();
  /** Newest first. */
  commits: Json[] = [];
  requests: { method: string; url: string; headers: Record<string, string> }[] = [];
  /** Replaces the answer to a request. Return null to answer normally. */
  before: (url: URL, count: number) => WireResponse | null = () => null;

  private route(url: URL): WireResponse {
    const path = url.pathname.replace(`/repos/${REPO}/`, '');
    const page = <T>(items: T[]): T[] => { const [n, size] = [Number(url.searchParams.get('page') ?? 1), Number(url.searchParams.get('per_page') ?? 30)]; return items.slice((n - 1) * size, n * size); };
    const byTime = (a: Json, b: Json): number => (a['updated_at'] === b['updated_at'] ? (a['number'] as number) - (b['number'] as number) : (a['updated_at'] as string) < (b['updated_at'] as string) ? -1 : 1);
    const part = path.split('/');
    if (path === 'issues') { const since = new Date(url.searchParams.get('since')!).getTime(); if (since === 0) return reply([]); // As GitHub does.
      return reply(page(this.issues.filter((item) => Date.parse(item['updated_at'] as string) >= since).sort(byTime))); }
    if (path === 'pulls') return reply(page([...this.pulls].sort((a, b) => byTime(b, a))));
    if (part[0] === 'pulls') {
      const found = this.pulls.find((item) => item['number'] === Number(part[1]));
      return !found ? reply({}, 404) : reply(part[2] ? page(this.files.get(Number(part[1])) ?? []) : found);
    }
    if (part[0] === 'rules') { const rules = this.rules.get(decodeURIComponent(part[2]!)); return rules ? reply(page(rules)) : reply({}, 404); }
    if (part[0] === 'commits' && part[2] === 'check-runs') { const all = this.checks.get(part[1]!) ?? []; return reply({ total_count: all.length, check_runs: page(all) }); }
    if (part[0] === 'commits' && part[2] === 'status') return reply({ sha: part[1], total_count: (this.statuses.get(part[1]!) ?? []).length, statuses: page(this.statuses.get(part[1]!) ?? []) });
    if (path === 'commits') { const start = this.commits.findIndex((item) => item['sha'] === url.searchParams.get('sha')); return start < 0 ? reply({}, 404) : reply(page(this.commits.slice(start))); }
    if (path === 'actions/runs') { const all = this.runs.get(url.searchParams.get('head_sha')!) ?? []; return reply({ total_count: all.length, workflow_runs: page(all) }); }
    if (part[1] === 'runs' && part[5] === 'jobs') { const all = this.jobs.get(`${part[2]}/${part[4]}`) ?? []; return reply({ total_count: all.length, jobs: page(all) }); }
    if (part[1] === 'runs' && part[3] === 'attempts') return reply(this.attempts.get(`${part[2]}/${part[4]}`) ?? {}, this.attempts.has(`${part[2]}/${part[4]}`) ? 200 : 404);
    return reply({}, 404);
  }

  readonly send: Send = async (request) => {
    this.requests.push(request);
    const url = new URL(request.url);
    return this.before(url, this.requests.length) ?? this.route(url);
  };
  setup(path = ':memory:'): { github: ReadOnlyGitHub; store: EvidenceStore; clock: ManualClock } {
    return { github: new ReadOnlyGitHub({ repository: REPO, send: this.send }), store: new EvidenceStore(path, REPO, this.clock), clock: this.clock };
  }
}

export interface ZipEntry { name: string; content: Buffer; mode?: number; flags?: number; claimedSize?: number }
/** Writes a zip, including broken ones on request. */
export function zip(entries: ZipEntry[]): Buffer {
  const bodies: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const packed = deflateRawSync(entry.content);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0); fields.writeUInt16LE(entry.flags ?? 0, 2); fields.writeUInt16LE(8, 4);
    fields.writeUInt32LE(crc32(entry.content), 10); fields.writeUInt32LE(packed.length, 14); fields.writeUInt32LE(entry.claimedSize ?? entry.content.length, 18); fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('504b0304', 'hex'), fields, name, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 6); tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('504b01021403', 'hex'), fields, tail.subarray(0, 14), name]));
    bodies.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, central, end]);
}
export const digest = (content: Buffer): string => sha256(content);

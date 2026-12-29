/** Reads the open pull requests with `gh api`, and keeps only what the plan needs. It sends GET requests and nothing else. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AxalError, nowUtc, toUtc, type Clock } from '#shared';
import { readSnapshot, REPOSITORY, type Check, type CheckState, type LivePull, type Snapshot } from './plan.ts';

export type Get = (path: string) => Promise<unknown>;
export const gh: Get = async (path) => {
  try { return JSON.parse((await promisify(execFile)('gh', ['api', '--method', 'GET', path], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000 })).stdout) as unknown; } catch { throw new AxalError('GITHUB_UNREADABLE', 'GitHub gave no usable answer. Is gh logged in?'); }
};
type User = { login: string; type: string } | null;
type Pull = { number: number; title: string; body: string | null; draft: boolean; user: User; head: { sha: string; ref: string; repo: { full_name: string } | null }; base: { ref: string } };
type Run = { name: string; head_sha: string; status: string; conclusion: string | null; started_at: string | null; app: { slug: string } | null; pull_requests: { number: number; base: { sha: string } }[] };
type Review = { state: string; commit_id: string | null; user: User };

/** GitHub leaves out the milliseconds. */
const timeOf = (s: string): string => { const ms = Date.parse(s); if (Number.isNaN(ms)) throw new AxalError('GITHUB_UNREADABLE', 'a time could not be read'); return toUtc(ms); };
const stateOf = (r: Run): CheckState => (r.status !== 'completed' ? 'pending' : r.conclusion === 'success' ? 'passed' : r.conclusion === 'cancelled' ? 'cancelled' : r.conclusion === 'skipped' || r.conclusion === 'neutral' ? 'skipped' : 'failed');
/** Issues that the title names, and those in a line that starts with a word such as Refs or Closes. */
export function issuesOf(title: string, body: string): number[] {
  const lines = body.split('\n').filter((l) => /^\W*(?:refs?|closes?|fixes|for|part of|related|issues?)\b/i.test(l)), found = [title, ...lines].flatMap((l) => [...l.matchAll(/(?<![\w/&])#(\d{1,6})\b/g)].map((m) => Number(m[1])));
  return [...new Set(found)].sort((a, b) => a - b).slice(0, 50);
}
/** Only the newest answer of each person counts, and only of a person who is not the author. */
export function reviewsOf(reviews: readonly Review[], author: string, head: string): LivePull['reviews'] {
  const last = new Map<string, Review>();
  for (const r of reviews) if (r.user?.type === 'User' && r.user.login !== author && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) last.set(r.user.login, r);
  const all = [...last.values()], approved = all.filter((r) => r.state === 'APPROVED');
  return { approved: approved.filter((r) => r.commit_id === head).length, changesRequested: all.filter((r) => r.state === 'CHANGES_REQUESTED').length, ofOlderCommit: approved.filter((r) => r.commit_id !== head).length };
}
async function pages<T>(get: Get, path: string, pick: (body: unknown) => T[]): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 20; page += 1) { const part = pick(await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)); out.push(...part); if (part.length < 100) return out; }
  throw new AxalError('GITHUB_UNREADABLE', 'there are more pages than expected');
}

export async function takeSnapshot(get: Get, clock: Clock): Promise<Snapshot> {
  const root = `repos/${REPOSITORY}`, list = <T>(b: unknown): T[] => { if (!Array.isArray(b)) throw new AxalError('GITHUB_UNREADABLE', 'a list was expected'); return b as T[]; };
  const mainOf = async (): Promise<string> => (await get(`${root}/commits/main`) as { sha: string }).sha, main = await mainOf(), capturedAt = nowUtc(clock);
  const open = await pages(get, `${root}/pulls?state=open&sort=created&direction=asc`, list<Pull>), pulls: LivePull[] = [];
  // A branch of a fork can be named like one of ours, so it is left to a person.
  const mine = open.filter((p) => p.head.repo?.full_name === REPOSITORY);
  for (let i = 0; i < mine.length; i += 8) pulls.push(...await Promise.all(mine.slice(i, i + 8).map(async (p): Promise<LivePull> => {
    const runs = await pages(get, `${root}/commits/${p.head.sha}/check-runs?filter=latest`, (b) => list<Run>((b as { check_runs: unknown }).check_runs)), reviews = await pages(get, `${root}/pulls/${p.number}/reviews`, list<Review>);
    const checks = runs.filter((r) => r.app?.slug === 'github-actions').map((r): Check => ({ name: r.name, state: stateOf(r), head: r.head_sha, base: r.pull_requests.find((x) => x.number === p.number)?.base.sha ?? null, startedAt: r.started_at === null ? null : timeOf(r.started_at) }));
    return { number: p.number, title: p.title.slice(0, 300), ref: p.head.ref, base: p.base.ref, head: p.head.sha, draft: p.draft, issues: issuesOf(p.title, p.body ?? ''), checks, reviews: reviewsOf(reviews, p.user?.login ?? '', p.head.sha) };
  })));
  // Merged or pushed while it was read: then the parts do not belong to one moment.
  if (await mainOf() !== main) throw new AxalError('BASE_MOVED', 'main moved while it was read. Take the snapshot again');
  return readSnapshot({ schemaVersion: 'axal.pull-snapshot/1', repository: REPOSITORY, capturedAt, main, pulls: pulls.sort((a, b) => a.number - b.number) });
}

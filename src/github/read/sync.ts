/** Incremental, resumable reads. Every function reports what it could not read instead of throwing it away. */
import { AxalError, nowUtc, type Clock } from '#shared';
import type { Coverage, EvidenceRecord, GapCode, PullRecord } from './contract.ts';
import { changedFiles, check, commit, commitStatus, issue, job, list, obj, pull, requireRepository, rules, run, type Origin, type Raw } from './normalize.ts';
import { isClean } from './redact.ts';
import { commitWindow } from './query.ts';
import type { EvidenceStore, PutResult } from './store.ts';
import { ReadError, type ReadOnlyGitHub } from './transport.ts';

export interface SyncReport { resource: string; coverage: Coverage; records: Record<PutResult, number> }
const PAGE = 100;
/** GitHub lists at most 3,000 changed files of a pull request. */
const MAX_CHANGED_FILES = 3_000;

export interface SyncOptions { github: ReadOnlyGitHub; store: EvidenceStore; clock: Clock; maxPages?: number }

interface Pages { items: unknown[]; first: unknown; url: string; /** The highest count that any page stated. */ total: number | null }

class Read {
  readonly report: SyncReport;
  readonly gaps: Coverage['gaps'] = [];
  private readonly options: SyncOptions;
  constructor(options: SyncOptions, resource: string) {
    this.options = options;
    this.report = { resource, coverage: { complete: false, gaps: this.gaps }, records: { new: 0, changed: 0, same: 0, older: 0 } };
  }
  gap(code: GapCode, detail: string): void { this.gaps.push({ resource: this.report.resource, code, detail }); }
  put(record: EvidenceRecord, authoritative = false): void { this.report.records[this.options.store.put(record, authoritative)] += 1; }
  origin(sourceUrl: string): Origin { return { repository: this.options.github.repository, sourceUrl, observedAt: nowUtc(this.options.clock) }; }
  /** Runs the read, turns a failed one into a gap, and records the coverage either way. */
  async done(work: () => Promise<void>): Promise<SyncReport> {
    try { await work(); } catch (error) {
      if (error instanceof ReadError) this.gap(error.gap, error.message);
      else if (error instanceof AxalError && error.code === 'EVIDENCE_NOT_REDACTED') this.gap('malformed', 'a record still looked private after redaction and was refused');
      else throw error;
    }
    this.report.coverage.complete = this.gaps.length === 0;
    this.options.store.setCoverage(this.report.resource, this.report.coverage, nowUtc(this.options.clock));
    return this.report;
  }
  /** Reads numbered pages of a list that ends with a short page. */
  async pages(path: string, query: Record<string, string | number>, pick: (json: unknown) => unknown[], limit = this.options.maxPages ?? 100): Promise<Pages> {
    const items: unknown[] = [];
    const seen = new Set<unknown>();
    let total: number | null = null;
    let twice = 0;
    let first: unknown = null;
    let url = '';
    for (let page = 1; ; page += 1) {
      const answer = await this.options.github.request('GET', path, { ...query, per_page: PAGE, page });
      if (page === 1) { first = answer.json; url = answer.url; }
      const found = pick(answer.json);
      const stated = (answer.json as Raw | null)?.['total_count'];
      if (typeof stated === 'number') total = Math.max(total ?? 0, stated);
      // A list that moves while it is read shows one record twice, and can hide another.
      for (const item of found) { const raw = item as Raw | null; const id = raw?.['id'] ?? raw?.['filename'] ?? item; if (seen.has(id)) twice += 1; else { seen.add(id); items.push(item); } }
      if (found.length < PAGE && !answer.next) { if (twice && total === null) this.gap('partial-page', `${twice} records came twice, so the list moved while it was read`); return { items, first, url, total }; }
      if (page >= limit) { this.gap('page-limit', `stopped after ${page} pages`); return { items, first, url, total }; }
    }
  }
}

type Cursor = { since: string; page: number };
const isCursor = (value: unknown): value is Cursor => {
  const cursor = value as Cursor | null;
  return typeof cursor === 'object' && cursor !== null && typeof cursor.since === 'string' && Number.isFinite(Date.parse(cursor.since)) && Number.isSafeInteger(cursor.page) && cursor.page >= 1;
};
/** Before the first issue on GitHub. Its API answers `since=1970-01-01` with an empty list, which reads as "no issues". */
const START: Cursor = { since: '2008-01-01T00:00:00.000Z', page: 1 };

/**
 * Issues, oldest change first. After each page the cursor moves to the last change seen, not to the next page
 * number: an issue edited meanwhile moves to the end of the list, and page numbers would then skip one.
 */
export function syncIssues(options: SyncOptions): Promise<SyncReport> {
  const { github, store, clock } = options;
  const read = new Read(options, 'issues');
  return read.done(async () => {
    const saved = store.cursor('issues');
    let cursor = saved === null ? START : isCursor(saved) && Date.parse(saved.since) <= clock.nowMs() ? saved : null;
    if (!cursor) { read.gap('cursor-lost', 'the saved position was unusable; everything is being read again'); cursor = START; }
    for (let pages = 1; ; pages += 1) {
      const at: Cursor = cursor;
      let answer;
      try { answer = await github.request('GET', 'issues', { state: 'all', sort: 'updated', direction: 'asc', since: at.since, per_page: PAGE, page: at.page }); } catch (error) {
        if (error instanceof ReadError && error.gap === 'cursor-lost') store.setCursor('issues', START, nowUtc(clock));
        throw error;
      }
      const items = list(answer.json, 'issues').map((item) => obj(item, 'issue'));
      const records = items.filter((item) => item['pull_request'] === undefined).map((item) => issue(read.origin(answer.url), item));
      const last = items.length ? new Date(Date.parse(String(items.at(-1)!['updated_at']))).toISOString() : at.since;
      const more = items.length >= PAGE || (answer.next && items.length > 0);
      // A full page with one timestamp cannot move `since`, so only then is the page number used.
      const next: Cursor = more && last === at.since ? { since: at.since, page: at.page + 1 } : { since: last, page: 1 };
      store.transaction(() => { for (const record of records) read.put(record); store.setCursor('issues', next, nowUtc(clock)); });
      cursor = next;
      if (!more) return;
      if (pages >= (options.maxPages ?? 100)) { read.gap('page-limit', `stopped after ${pages} pages; the next run continues here`); return; }
    }
  });
}

type PullCursor = { until: string; pass: { page: number; newest: string } | null };
/** Pull requests, newest change first. Changes during the pass push entries down, which repeats some and skips none. */
export function syncPulls(options: SyncOptions): Promise<SyncReport> {
  const { github, store, clock } = options;
  const read = new Read(options, 'pulls');
  return read.done(async () => {
    const saved = store.cursor('pulls') as PullCursor | null | undefined;
    const usable = saved && isCursor({ since: saved.until, page: saved.pass?.page ?? 1 }) && Date.parse(saved.until) <= clock.nowMs();
    if (saved !== null && !usable) read.gap('cursor-lost', 'the saved position was unusable; everything is being read again');
    const cursor: PullCursor = usable ? saved : { until: START.since, pass: null };
    let page = cursor.pass?.page ?? 1;
    let newest = cursor.pass?.newest ?? null;
    for (let pages = 1; ; pages += 1, page += 1) {
      const answer = await github.request('GET', 'pulls', { state: 'all', sort: 'updated', direction: 'desc', per_page: PAGE, page });
      const records = list(answer.json, 'pulls').map((item) => pull(read.origin(answer.url), obj(item, 'pull')));
      newest ??= records[0]?.updatedAt ?? cursor.until;
      const reached = (records.length < PAGE && !answer.next) || records.some((record) => record.updatedAt < cursor.until);
      const top = newest;
      store.transaction(() => {
        for (const record of records) read.put(record);
        store.setCursor('pulls', reached ? { until: top, pass: null } : { until: cursor.until, pass: { page: page + 1, newest: top } }, nowUtc(clock));
      });
      if (reached) return;
      if (pages >= (options.maxPages ?? 100)) { read.gap('page-limit', `stopped after ${pages} pages; the next run continues here`); return; }
    }
  });
}

/** One pull request with its changed paths, all for a single head. */
export function syncPull(options: SyncOptions, number: number): Promise<SyncReport> {
  const { github, store } = options;
  const read = new Read(options, `pull:${number}`);
  return read.done(async () => {
    let stated: number | null = null;
    const fetch = async (): Promise<PullRecord> => { const answer = await github.request('GET', `pulls/${number}`); const count = obj(answer.json, 'pull')['changed_files']; stated = typeof count === 'number' ? count : null; return pull(read.origin(answer.url), obj(answer.json, 'pull')); };
    const before = await fetch();
    const files = await read.pages(`pulls/${number}/files`, {}, (json) => list(json, 'files'), MAX_CHANGED_FILES / PAGE);
    const after = await fetch();
    if (before.headSha !== after.headSha) { read.put(after); read.gap('head-moved', 'the head changed during the read, so the file list was dropped'); return; }
    if (files.items.length >= MAX_CHANGED_FILES && !read.gaps.length) read.gap('page-limit', 'GitHub lists at most 3,000 files');
    if (stated !== null && files.items.length < Math.min(stated, MAX_CHANGED_FILES)) read.gap('partial-page', `read ${files.items.length} of ${stated} changed files`);
    const shown = files.items.filter((item) => isClean([obj(item, 'file')['filename'], obj(item, 'file')['previous_filename'] ?? null], { paths: true }));
    if (shown.length < files.items.length) read.gap('malformed', `${files.items.length - shown.length} paths look like credentials and were left out`);
    const record = changedFiles(read.origin(files.url), number, after.headSha, shown, read.gaps.length === 0);
    store.transaction(() => { read.put(after); read.put(record); });
  });
}

export function syncCommit(options: SyncOptions, sha: string): Promise<SyncReport> {
  const read = new Read(options, `commit:${sha}`);
  return read.done(async () => {
    const answer = await options.github.request('GET', `commits/${sha}`);
    const record = commit(read.origin(answer.url), obj(answer.json, 'commit'));
    if (record.sha !== sha) throw new ReadError('attribution-mismatch', 'GitHub answered with another commit');
    read.put(record);
  });
}

/**
 * The history that leads to `head`, newest first, back to `until` or as far as the page limit allows. It pages from a
 * fixed commit, so a push during the read moves nothing. With a branch name the list would shift.
 */
export function syncHistory(options: SyncOptions, head: string, until: string | null = null): Promise<SyncReport> {
  const read = new Read(options, `history:${head}`);
  return read.done(async () => {
    const limit = options.maxPages ?? 10;
    let met = false;
    for (let page = 1; ; page += 1) {
      const answer = await options.github.request('GET', 'commits', { sha: head, per_page: PAGE, page });
      const records = list(answer.json, 'commits').map((item) => commit(read.origin(answer.url), obj(item, 'commit')));
      if (page === 1 && records[0]?.sha !== head) throw new ReadError('attribution-mismatch', 'the history does not start at the commit that was asked for');
      options.store.transaction(() => { for (const record of records) read.put(record); });
      // The list is in order of date, so a side branch can go back further than the commit itself.
      met ||= records.some((record) => record.sha === until);
      if (until !== null && met && commitWindow(options.store, until, head).complete) return;
      if (records.length < PAGE && !answer.next) { if (until !== null && !met) read.gap('not-found', 'the earlier commit is not in the history of this one'); return; }
      if (page >= limit) { read.gap('page-limit', `stopped after ${page} pages of history`); return; }
    }
  });
}

export function syncRules(options: SyncOptions, branch: string): Promise<SyncReport> {
  const read = new Read(options, `rules:${branch}`);
  return read.done(async () => {
    const { items, url } = await read.pages(`rules/branches/${encodeURIComponent(branch)}`, {}, (json) => list(json, 'rules'));
    if (!read.gaps.length) read.put(rules(read.origin(url), branch, items));
  });
}

/** Keeps what belongs to `sha`; anything else is a gap, never evidence. */
function own<T extends { headSha: string }>(read: Read, sha: string, records: T[]): T[] {
  const mine = records.filter((record) => record.headSha === sha);
  if (mine.length !== records.length) read.gap('attribution-mismatch', `${records.length - mine.length} records named another commit`);
  return mine;
}
function expectTotal(read: Read, { total, items: { length: found } }: Pages): void {
  if (total === null) read.gap('malformed', 'the answer does not say how many records exist');
  else if (found < total) read.gap('partial-page', `read ${found} of ${total}`);
}

/** Every check run and commit status on exactly this commit. */
export function syncChecks(options: SyncOptions, sha: string): Promise<SyncReport> {
  const read = new Read(options, `checks:${sha}`);
  return read.done(async () => {
    const checks = await read.pages(`commits/${sha}/check-runs`, { filter: 'all' }, (json) => list(obj(json)['check_runs'], 'check runs'));
    expectTotal(read, checks);
    const statuses = await read.pages(`commits/${sha}/status`, {}, (json) => list(obj(json)['statuses'], 'statuses'));
    expectTotal(read, statuses);
    if (obj(statuses.first)['sha'] !== sha) read.gap('attribution-mismatch', 'the statuses name another commit');
    const records = [
      ...own(read, sha, checks.items.map((item) => check(read.origin(checks.url), obj(item, 'check')))),
      ...(obj(statuses.first)['sha'] === sha ? statuses.items.map((item) => commitStatus(read.origin(statuses.url), sha, obj(item, 'status'))) : []),
    ];
    options.store.transaction(() => { for (const record of records) read.put(record, true); });
  });
}

/** Runs on this commit with every attempt and its jobs. A later attempt never replaces an earlier one. */
export function syncRuns(options: SyncOptions, sha: string): Promise<SyncReport> {
  const { github, store } = options;
  const read = new Read(options, `runs:${sha}`);
  return read.done(async () => {
    const runs = await read.pages('actions/runs', { head_sha: sha }, (json) => list(obj(json)['workflow_runs'], 'runs'));
    expectTotal(read, runs);
    for (const latest of own(read, sha, runs.items.map((item) => run(read.origin(runs.url), obj(item, 'run'))))) {
      for (let attempt = 1; attempt <= latest.attempt; attempt += 1) {
        const path = `actions/runs/${latest.runId}/attempts/${attempt}`;
        try {
          const answer = attempt === latest.attempt ? null : await github.request('GET', path);
          const record = answer ? run(read.origin(answer.url), obj(answer.json, 'run')) : latest;
          if (record.runId !== latest.runId || record.attempt !== attempt) throw new ReadError('attribution-mismatch', `run ${latest.runId}: another run or attempt was returned`);
          const jobs = await read.pages(`${path}/jobs`, {}, (json) => list(obj(json)['jobs'], 'jobs'));
          expectTotal(read, jobs);
          const parsed = own(read, sha, jobs.items.map((item) => job(read.origin(jobs.url), obj(item, 'job'))));
          const mine = parsed.filter((item) => item.runId === latest.runId && item.attempt === attempt);
          if (mine.length !== parsed.length) read.gap('attribution-mismatch', `run ${latest.runId}: ${parsed.length - mine.length} jobs belong elsewhere`);
          const bare = mine.filter((item) => item.status === 'completed' && item.conclusion === 'failure' && !item.steps.length);
          if (bare.length) read.gap('partial-page', `run ${latest.runId}: ${bare.length} failed jobs came without steps`);
          store.transaction(() => { read.put(record); for (const item of mine) read.put(item); });
        } catch (error) {
          if (!(error instanceof ReadError)) throw error;
          // The run itself was read, so keep it; only this attempt's jobs are unknown.
          if (attempt === latest.attempt) read.put(latest);
          read.gap(error.gap, `run ${latest.runId} attempt ${attempt}: ${error.message}`);
        }
      }
    }
  });
}

/**
 * One webhook delivery whose signature the receiver has already verified. A repeated delivery id does nothing, and
 * a second delivery with the same content adds no record. Events are hints: they never make a resource "completely read".
 */
export function ingestEvent(options: SyncOptions, delivery: { id: string; event: string; payload: unknown }): PutResult | 'duplicate' | 'ignored' {
  const { store, clock, github } = options;
  const payload: Raw = obj(delivery.payload, 'payload');
  if (payload['repository'] === undefined) throw new ReadError('malformed', 'the event names no repository');
  requireRepository(payload['repository'], github.repository);
  const origin: Origin = { repository: github.repository, sourceUrl: github.url('issues'), observedAt: nowUtc(clock) };
  const make = { issues: ['issue', issue], pull_request: ['pull_request', pull], check_run: ['check_run', check], workflow_run: ['workflow_run', run], workflow_job: ['workflow_job', job] } as const;
  const entry = Object.hasOwn(make, delivery.event) ? make[delivery.event as keyof typeof make] : null;
  const record = entry ? entry[1](origin, obj(payload[entry[0]], entry[0])) : null;
  return store.transaction(() => {
    if (!store.takeDelivery(delivery.id, delivery.event, origin.observedAt)) return 'duplicate';
    return record ? store.put(record) : 'ignored';
  });
}

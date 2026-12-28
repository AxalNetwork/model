import { AxalError, type Clock } from '#shared';
import { EVIDENCE_SCHEMA, type ChangedFilesRecord, type CheckRecord, type CommitRecord, type CheckStatusReport, type Coverage, type IssueRecord, type PullRecord, type RequiredCheckState, type RequiredRulesRecord } from './contract.ts';
import { contradictions } from './agree.ts';
import type { EvidenceStore } from './store.ts';

export type Freshness = { state: 'fresh' | 'stale' | 'never-read'; ageMs: number | null };
export const age = (observedAt: string | null, clock: Clock, maxAgeMs: number): Freshness => {
  if (observedAt === null) return { state: 'never-read', ageMs: null };
  const ageMs = clock.nowMs() - Date.parse(observedAt);
  return { state: ageMs >= 0 && ageMs <= maxAgeMs ? 'fresh' : 'stale', ageMs };
};

/** GitHub judges the most recent check of a name, so a re-run replaces the earlier result. */
const latest = (checks: CheckRecord[]): CheckRecord | null => checks.reduce<CheckRecord | null>((best, item) => {
  if (!best) return item;
  const [a, b] = [item.startedAt ?? '9', best.startedAt ?? '9']; // Not started yet means newest.
  return a > b || (a === b && item.checkId > best.checkId) ? item : best;
}, null);

const SEVERITY: RequiredCheckState[] = ['failed', 'pending', 'skipped', 'satisfied'];
const stateOf = (check: CheckRecord): RequiredCheckState => (check.status !== 'completed' ? 'pending' : check.conclusion === 'skipped' ? 'skipped' : check.conclusion === 'success' || check.conclusion === 'neutral' ? 'satisfied' : 'failed');
/** A commit status and check runs of several apps can share a name. None of them replaces another, so the worst one counts. */
const deciding = (checks: CheckRecord[]): CheckRecord | null => [...new Set(checks.map((item) => item.appId))]
  .map((appId) => latest(checks.filter((item) => item.appId === appId))!)
  .sort((a, b) => SEVERITY.indexOf(stateOf(a)) - SEVERITY.indexOf(stateOf(b)))[0] ?? null;
const answers = (rule: RequiredRulesRecord['requiredChecks'][number], check: CheckRecord): boolean => check.name === rule.context && check.nameDigest === rule.contextDigest;

/** Required checks on exactly `headSha`. Successes elsewhere are listed as ignored and change nothing. */
export function checkStatus(store: EvidenceStore, options: { headSha: string; branch: string; clock: Clock; maxAgeMs?: number }): CheckStatusReport & { freshness: Freshness } {
  const { headSha, branch, clock } = options;
  const readChecks = store.coverage(`checks:${headSha}`);
  const readRules = store.coverage(`rules:${branch}`);
  const rules = store.one<RequiredRulesRecord>('required-rules', branch);
  const gaps: Coverage['gaps'] = [...(readChecks?.coverage.gaps ?? [{ resource: `checks:${headSha}`, code: 'not-found' as const, detail: 'never read' }]), ...(readRules?.coverage.gaps ?? [{ resource: `rules:${branch}`, code: 'not-found' as const, detail: 'never read' }])];
  const observed = [readChecks?.observedAt, readRules?.observedAt];
  const observedAt = observed.every((time) => time !== undefined) ? (observed as string[]).sort()[0]! : null;
  const freshness = age(observedAt, clock, options.maxAgeMs ?? 5 * 60_000);
  if (freshness.state === 'stale') gaps.push({ resource: `checks:${headSha}`, code: 'partial-page', detail: 'the last read is too old to rely on' });
  if (rules?.unevaluated?.length) gaps.push({ resource: `rules:${branch}`, code: 'unsupported-rule', detail: `not evaluated: ${rules.unevaluated.join(', ')}` });
  // An empty list satisfies nothing. A caller that reads `all-satisfied` would take an unprotected branch for a tested one.
  if (rules && !rules.requiredChecks.length) gaps.push({ resource: `rules:${branch}`, code: 'unsupported-rule', detail: 'the branch requires no check, so no check vouches for this commit' });
  const mine = store.onCommit<CheckRecord>('check', headSha);
  const complete = readChecks?.coverage.complete ?? false;
  // A check of GitHub Actions and its job have one id. When they tell two endings, neither is believed.
  const disputed = new Set(contradictions(store, headSha).flatMap((item) => (item.kind === 'check-and-job-differ' ? [item.id] : [])));
  const others = store.current<CheckRecord>('check').filter((item) => item.headSha !== headSha && item.conclusion === 'success');
  const required = (rules?.requiredChecks ?? []).map((rule) => {
    const named = mine.filter((item) => answers(rule, item));
    const found = deciding(named.filter((item) => rule.appId === null || item.appId === rule.appId));
    let state: RequiredCheckState;
    if (!found) state = !complete ? 'unavailable' : named.length ? 'wrong-app' : 'missing';
    else state = stateOf(found);
    // A success we saw may since have been replaced by a re-run that an incomplete read did not show.
    if (state === 'satisfied' && !complete) state = 'unavailable';
    if (state === 'satisfied' && found && disputed.has(found.checkId)) { state = 'unavailable'; gaps.push({ resource: `checks:${headSha}`, code: 'contradictory', detail: `check ${found.checkId} and its job tell two endings` }); }
    return { context: rule.context, state, checkId: found?.checkId ?? null, sourceUrl: found?.sourceUrl ?? null, observedAt: found?.observedAt ?? null };
  });
  const has = (...states: RequiredCheckState[]): boolean => required.some((item) => states.includes(item.state));
  const verdict = has('failed') ? 'not-satisfied' : gaps.length || !rules ? 'inconclusive' : has('skipped', 'missing', 'wrong-app') ? 'not-satisfied' : has('pending') ? 'pending' : 'all-satisfied';
  return {
    schemaVersion: EVIDENCE_SCHEMA, repository: store.repository, headSha, observedAt, verdict, required, coverage: { complete: gaps.length === 0, gaps }, freshness,
    ignoredOtherCommits: (rules?.requiredChecks ?? []).flatMap((rule) => others.filter((item) => answers(rule, item)).map((item) => ({ context: rule.context, headSha: item.headSha, checkId: item.checkId }))),
  };
}

export interface PullStatus {
  number: number;
  headSha: string | null;
  /** Checks of the head that the last read of the pull request showed. An earlier head never counts. */
  checks: ReturnType<typeof checkStatus> | null;
  /** Whether the head holds the tip of its base. `unknown` unless the caller names the tip and the history was read. */
  upToDate: 'yes' | 'no' | 'unknown';
  /** A person can rely on this only when it is `ready`. It is no permission to merge. */
  verdict: 'ready' | 'not-ready' | 'inconclusive';
  reasons: string[];
}
/** The checks of one pull request, for its present head and base. A moved branch makes an old answer void. */
export function pullStatus(store: EvidenceStore, options: { number: number; clock: Clock; baseTip?: string; maxAgeMs?: number }): PullStatus {
  const { number, clock, baseTip } = options;
  const record = store.one<PullRecord>('pull', String(number));
  if (!record) return { number, headSha: null, checks: null, upToDate: 'unknown', verdict: 'inconclusive', reasons: ['the pull request was never read'] };
  const { headSha, baseRef: branch } = record;
  const maxAgeMs = options.maxAgeMs ?? 5 * 60_000;
  const checks = checkStatus(store, { headSha, branch, clock, maxAgeMs });
  const doubts: string[] = [];
  const faults: string[] = [];
  // The head is as old as the read that showed it. A list of pull requests counts too.
  const reads = [store.coverage(`pull:${number}`), store.coverage('pulls')].filter((item) => item !== null);
  if (!reads.some((item) => age(item.observedAt, clock, maxAgeMs).state === 'fresh' && !item.coverage.gaps.some((gap) => gap.code !== 'page-limit'))) doubts.push('the head was not read again lately, so the branch may have moved');
  if (record.state !== 'open') faults.push(`the pull request is ${record.merged ? 'merged' : 'closed'}`);
  if (record.draft) faults.push('the pull request is a draft');
  let upToDate: PullStatus['upToDate'] = 'unknown';
  if (baseTip !== undefined) { const window = commitWindow(store, baseTip, headSha); upToDate = window.complete ? 'yes' : window.gaps.length === 1 && window.gaps[0] === 'the later commit is not known to build on the earlier one' ? 'no' : 'unknown'; }
  const rules = store.one<RequiredRulesRecord>('required-rules', branch);
  if (rules?.strictUpToDate && upToDate !== 'yes') (upToDate === 'no' ? faults : doubts).push(upToDate === 'no' ? 'the base moved, and the branch must hold its tip' : 'the branch must hold the tip of its base, and whether it does is not known');
  if (rules?.requiresMergeQueue) doubts.push('a merge queue tests another commit, which has to be read by itself');
  if (rules && rules.requiredApprovals > 0) doubts.push(`${rules.requiredApprovals} approvals are required, and this reader does not read reviews`);
  if (checks.verdict === 'inconclusive') doubts.push('the checks of the head are not known in full'); else if (checks.verdict !== 'all-satisfied') faults.push(checks.verdict === 'pending' ? 'a required check has not ended' : 'a required check is not satisfied');
  return { number, headSha, checks, upToDate, verdict: faults.length ? 'not-ready' : doubts.length ? 'inconclusive' : 'ready', reasons: [...faults, ...doubts] };
}

export interface EvaluationWindow {
  /** Nothing created or last changed after this is shown. */
  cutoff: string;
  /** Pull requests that hold the answer, with the issues they close. */
  heldOutPulls: readonly number[];
}
/** What an evaluation may see. `hidden` counts what was left out, without naming it. */
export function evaluationView(store: EvidenceStore, window: EvaluationWindow): { issues: IssueRecord[]; pulls: PullRecord[]; hidden: number } {
  // Without a zone the text would mean another moment on another machine.
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(window.cutoff) || !Number.isFinite(Date.parse(window.cutoff))) throw new AxalError('EVIDENCE_CUTOFF_INVALID', 'expected a timestamp');
  const cutoff = new Date(window.cutoff).toISOString();
  const pick = <T extends IssueRecord | PullRecord>(records: T[]): Map<number, T> => {
    const seen = new Map<number, T>();
    // A revision written after the cutoff describes the future, so an older stored revision is used or none at all.
    for (const record of records) if (record.updatedAt <= cutoff && record.updatedAt >= (seen.get(record.number)?.updatedAt ?? '')) seen.set(record.number, record);
    return seen;
  };
  const allIssues = store.revisions<IssueRecord>('issue');
  const allPulls = store.revisions<PullRecord>('pull');
  const issues = pick(allIssues);
  const pulls = pick(allPulls);
  for (const number of window.heldOutPulls) pulls.delete(number);
  const total = new Set([...allIssues, ...allPulls].map((record) => `${record.type}${record.number}`)).size;
  return { issues: [...issues.values()], pulls: [...pulls.values()], hidden: total - issues.size - pulls.size };
}

export interface RelatedWork {
  results: { kind: 'issue' | 'pull'; number: number; title: string; state: 'open' | 'closed'; merged: boolean; headSha: string | null; mergeSha: string | null; basis: string[]; sourceUrl: string; observedAt: string }[];
  coverage: Coverage;
  /** Oldest of the reads this answer depends on. */
  freshness: Freshness;
}
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'into', 'not', 'are', 'add', 'fix']);
const words = (title: string): Set<string> => new Set((title.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((word) => !STOP.has(word)));

/** Work that may already cover a problem. Every hit says why; "nothing found" counts only with complete, fresh coverage. */
export function relatedWork(store: EvidenceStore, query: { issues?: readonly number[]; paths?: readonly string[]; title?: string; clock: Clock; maxAgeMs?: number }): RelatedWork {
  const hits = new Map<string, RelatedWork['results'][number]>();
  const add = (record: IssueRecord | PullRecord, basis: string): void => {
    const key = `${record.type}:${record.number}`;
    const known = hits.get(key);
    if (known) known.basis.push(basis);
    else hits.set(key, { kind: record.type, number: record.number, title: record.title, state: record.state, merged: record.type === 'pull' && record.merged, headSha: record.type === 'pull' ? record.headSha : null, mergeSha: record.type === 'pull' ? record.mergeSha : null, basis: [basis], sourceUrl: record.sourceUrl, observedAt: record.observedAt });
  };
  const issues = store.current<IssueRecord>('issue');
  const pulls = store.current<PullRecord>('pull');
  const gaps: Coverage['gaps'] = [];
  const times: (string | null)[] = [];
  for (const resource of ['issues', 'pulls']) {
    const read = store.coverage(resource);
    times.push(read?.observedAt ?? null);
    gaps.push(...(read?.coverage.gaps ?? [{ resource, code: 'not-found' as const, detail: 'never read' }]));
  }
  for (const number of query.issues ?? []) {
    for (const record of issues) if (record.number === number) add(record, 'the issue itself');
    for (const record of pulls) if (record.closes.includes(number)) add(record, `closes #${number}`);
  }
  const paths = new Set(query.paths ?? []);
  let unread = 0;
  if (paths.size) for (const record of pulls) {
    const files = store.one<ChangedFilesRecord>('changed-files', `${record.number}@${record.headSha}`);
    if (!files || !files.complete) { if (record.state === 'open') gaps.push({ resource: `pull:${record.number}`, code: 'partial-page', detail: 'changed files of the current head are not fully known' }); else unread += 1; }
    const shared = files?.files.filter((file) => paths.has(file.path) || (file.previousPath !== null && paths.has(file.previousPath))).map((file) => file.path) ?? [];
    if (shared.length) add(record, `changes ${shared.slice(0, 3).join(', ')}${shared.length > 3 ? ` and ${shared.length - 3} more` : ''}`);
  }
  if (unread) gaps.push({ resource: 'pulls', code: 'partial-page', detail: `changed files of ${unread} closed pull requests are not fully known` });
  const wanted = words(query.title ?? '');
  if (wanted.size >= 2) for (const record of [...issues, ...pulls]) {
    const own = words(record.title);
    const shared = [...wanted].filter((word) => own.has(word)).length;
    if (shared >= 2 && shared / Math.min(wanted.size, own.size) >= 0.6) add(record, 'similar title');
  }
  const oldest = times.includes(null) ? null : (times as string[]).sort()[0]!;
  const results = [...hits.values()].sort((a, b) => (a.state === b.state ? b.basis.length - a.basis.length || b.number - a.number : a.state === 'open' ? -1 : 1));
  return { results, coverage: { complete: gaps.length === 0, gaps }, freshness: age(oldest, query.clock, query.maxAgeMs ?? 60 * 60_000) };
}

export interface CommitWindow {
  /** Commits after `from` up to and with `to`, newest first: everything that `to` holds and `from` does not. */
  commits: { commit: CommitRecord; pull: number | null; /** Null when nobody read the files of that pull request. */ paths: string[] | null }[];
  complete: boolean;
  gaps: string[];
}
/** What changed between two commits, from records that were read before. A parent that was never read is a gap. */
export function commitWindow(store: EvidenceStore, from: string, to: string, limit = 1_000): CommitWindow {
  const gaps = new Set<string>();
  const one = (sha: string): CommitRecord | null => store.one<CommitRecord>('commit', sha);
  /** Everything reachable from a commit, as far as it was read. */
  const reach = (start: string, stop: ReadonlySet<string>): { seen: Map<string, CommitRecord>; lost: string[] } => {
    const seen = new Map<string, CommitRecord>();
    const lost: string[] = [];
    const queue = [start];
    for (let sha = queue.shift(); sha !== undefined; sha = queue.shift()) {
      if (seen.has(sha) || stop.has(sha)) continue;
      if (seen.size >= limit) { lost.push('limit'); break; }
      const record = one(sha);
      if (!record) { lost.push(sha); continue; }
      seen.set(sha, record);
      queue.push(...record.parents);
    }
    return { seen, lost };
  };
  const old = reach(from, new Set());
  const { seen, lost } = reach(to, new Set([from, ...old.seen.keys()]));
  if (!old.seen.has(from)) gaps.add('the earlier commit was never read');
  // Where both histories stop at one unread parent, nothing between them is hidden.
  const beyond = new Set(old.lost);
  if (lost.some((sha) => sha === 'limit' || !beyond.has(sha))) gaps.add('a commit between the two was never read');
  if (!seen.has(to) && from !== to) gaps.add(old.seen.has(to) ? 'the later commit is older than the earlier one' : 'the later commit was never read');
  if (from !== to && seen.has(to) && !descends(one, to, from, limit)) gaps.add('the later commit is not known to build on the earlier one');
  const merged = new Map(store.current<PullRecord>('pull').filter((item) => item.merged && item.mergeSha !== null).map((item) => [item.mergeSha!, item]));
  const commits = [...seen.values()].map((commit) => {
    const pull = merged.get(commit.sha) ?? null;
    const files = pull && store.one<ChangedFilesRecord>('changed-files', `${pull.number}@${pull.headSha}`);
    return { commit, pull: pull?.number ?? null, paths: files?.complete ? files.files.flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path])) : null };
  });
  return { commits, complete: gaps.size === 0, gaps: [...gaps].sort() };
}
function descends(one: (sha: string) => CommitRecord | null, start: string, target: string, limit: number): boolean {
  const seen = new Set<string>();
  const queue = [start];
  for (let sha = queue.shift(); sha !== undefined && seen.size < 2 * limit; sha = queue.shift()) {
    if (sha === target) return true;
    if (seen.has(sha)) continue;
    seen.add(sha);
    queue.push(...(one(sha)?.parents ?? []));
  }
  return false;
}

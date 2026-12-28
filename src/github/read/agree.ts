/** Records of one commit that cannot all be true (#10). It names them and does not pick a winner. */
import type { CheckRecord, JobRecord, RunRecord } from './contract.ts';
import type { EvidenceStore } from './store.ts';

export interface Contradiction {
  kind:
    | 'check-and-job-differ' // one id, two endings
    | 'run-passed-job-failed' // a job that may fail explains it, and the record does not say whether this one may
    | 'run-failed-jobs-passed'
    | 'run-ended-job-open'
    | 'run-passed-no-jobs'
    | 'runs-disagree' // the same workflow and event passed and failed on this commit
    | 'ended-before-it-started';
  /** The check, job or run that it is about. */
  id: number;
  detail: string;
  sourceUrls: string[];
}
const BAD = new Set(['failure', 'timed_out', 'startup_failure', 'cancelled', 'action_required', 'stale']);
const GOOD = new Set(['success', 'neutral', 'skipped']);

export function contradictions(store: EvidenceStore, headSha: string): Contradiction[] {
  const checks = store.onCommit<CheckRecord>('check', headSha);
  const jobs = store.onCommit<JobRecord>('job', headSha);
  const runs = store.onCommit<RunRecord>('run', headSha);
  const out: Contradiction[] = [];
  const say = (kind: Contradiction['kind'], id: number, detail: string, ...of: { sourceUrl: string }[]): void => { out.push({ kind, id, detail, sourceUrls: [...new Set(of.map((item) => item.sourceUrl))].sort() }); };

  const byId = new Map(jobs.map((item) => [item.jobId, item]));
  for (const check of checks) {
    // A commit status has no app and counts its ids apart.
    const job = check.appId === null ? undefined : byId.get(check.checkId);
    if (job && job.status === 'completed' && check.status === 'completed' && job.conclusion !== check.conclusion) say('check-and-job-differ', check.checkId, `the check ended ${check.conclusion}, and the job ${job.conclusion}`, check, job);
  }
  for (const item of [...checks, ...jobs]) if (item.startedAt !== null && item.completedAt !== null && item.completedAt < item.startedAt) say('ended-before-it-started', item.type === 'job' ? item.jobId : item.checkId, `started ${item.startedAt}, ended ${item.completedAt}`, item);
  const read = store.coverage(`runs:${headSha}`)?.coverage.complete === true;
  for (const run of runs) {
    if (run.status !== 'completed') continue;
    const mine = jobs.filter((job) => job.runId === run.runId && job.attempt === run.attempt);
    const bad = mine.filter((job) => job.conclusion !== null && BAD.has(job.conclusion));
    const open = mine.filter((job) => job.status !== 'completed');
    if (run.conclusion === 'success' && bad.length) say('run-passed-job-failed', run.runId, `attempt ${run.attempt} passed with ${bad.length} jobs that did not`, run, ...bad);
    if (open.length) say('run-ended-job-open', run.runId, `attempt ${run.attempt} ended with ${open.length} jobs that have not`, run, ...open);
    // Without a full read, the job that explains it may be one that nobody saw.
    if (read && run.conclusion === 'failure' && mine.length && mine.every((job) => job.conclusion !== null && GOOD.has(job.conclusion))) say('run-failed-jobs-passed', run.runId, `attempt ${run.attempt} failed and none of its ${mine.length} jobs did`, run);
    if (read && run.conclusion === 'success' && !mine.length) say('run-passed-no-jobs', run.runId, `attempt ${run.attempt} passed and lists no job`, run);
  }
  const last = new Map<number, RunRecord>();
  for (const run of runs) if ((last.get(run.runId)?.attempt ?? 0) < run.attempt) last.set(run.runId, run);
  const groups = new Map<string, RunRecord[]>();
  for (const run of last.values()) if (run.status === 'completed') { const key = `${run.workflowId} ${run.event}`; groups.set(key, [...(groups.get(key) ?? []), run]); }
  for (const group of groups.values()) if (group.some((run) => run.conclusion === 'success') && group.some((run) => run.conclusion === 'failure')) say('runs-disagree', group[0]!.workflowId, `${group.length} runs of one workflow for one event passed and failed`, ...group);
  return out.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.id - b.id));
}

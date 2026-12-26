/** GitHub API JSON to evidence records. Bodies, logins, e-mail addresses and log text are never copied. */
import { digestOf, isUtc } from '#shared';
import {
  EVIDENCE_SCHEMA, type ChangedFilesRecord, type CheckRecord, type CommitRecord, type Conclusion, type EvidenceRecord, type IssueRecord, type JobRecord,
  type PullRecord, type RequiredRulesRecord, type RunRecord, type RunStatus, type StepRecord,
} from './contract.ts';
import { redact } from './redact.ts';
import { ReadError } from './transport.ts';

export type Raw = Record<string, unknown>;
export interface Origin { repository: string; sourceUrl: string; observedAt: string }

const bad = (what: string): never => { throw new ReadError('malformed', `unexpected ${what}`); };
export const obj = (value: unknown, what = 'value'): Raw => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Raw : bad(what));
export const list = (value: unknown, what = 'list'): unknown[] => (Array.isArray(value) ? value : bad(what));
const text = (value: unknown, what: string): string => (typeof value === 'string' ? value : bad(what));
const maybe = (value: unknown, what: string): string | null => (value === null || value === undefined ? null : text(value, what));
export const int = (value: unknown, what: string): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : bad(what));
export const sha = (value: unknown, what: string): string => (typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : bad(what));
const time = (value: unknown, what: string): string => {
  const ms = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : bad(what);
};
const maybeTime = (value: unknown, what: string): string | null => (value === null || value === undefined ? null : time(value, what));

const STATUS = new Set(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']);
const CONCLUSION = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'neutral', 'startup_failure', 'stale']);
const status = (value: unknown): RunStatus => (STATUS.has(value as string) ? value as RunStatus : bad('status'));
/** A finished record without a known conclusion is malformed. It is never read as a success. */
const conclusion = (value: unknown, state: RunStatus): Conclusion | null => {
  if (value === null || value === undefined) return state === 'completed' ? bad('missing conclusion') : null;
  return CONCLUSION.has(value as string) ? value as Conclusion : bad('conclusion');
};
const labels = (value: unknown): string[] => list(value, 'labels').map((label) => redact(text(typeof label === 'string' ? label : obj(label)['name'], 'label'))).sort();

type Bare<T extends EvidenceRecord> = Omit<T, 'schemaVersion' | 'repository' | 'sourceUrl' | 'observedAt' | 'evidenceDigest'>;
export function attribute<T extends EvidenceRecord>(origin: Origin, bare: Bare<T>): T {
  if (!isUtc(origin.observedAt)) throw new RangeError('observedAt');
  const record = { schemaVersion: EVIDENCE_SCHEMA, repository: origin.repository, sourceUrl: origin.sourceUrl, ...bare };
  return { ...record, observedAt: origin.observedAt, evidenceDigest: digestOf(record) } as unknown as T;
}

/** Refuses an object that names another repository. */
export function requireRepository(value: unknown, repository: string): void {
  if (value === undefined || value === null) return;
  if (text(obj(value)['full_name'], 'repository').toLowerCase() !== repository.toLowerCase()) throw new ReadError('attribution-mismatch', 'the record belongs to another repository');
}
const at = (origin: Origin, path: string): Origin => ({ ...origin, sourceUrl: `https://github.com/${origin.repository}/${path}` });

export function issue(origin: Origin, raw: Raw): IssueRecord {
  const number = int(raw['number'], 'issue number');
  return attribute<IssueRecord>(at(origin, `issues/${number}`), {
    type: 'issue', number, title: redact(text(raw['title'], 'title')), state: raw['state'] === 'open' || raw['state'] === 'closed' ? raw['state'] : bad('state'),
    stateReason: maybe(raw['state_reason'], 'state reason'), labels: labels(raw['labels']), createdAt: time(raw['created_at'], 'created_at'), updatedAt: time(raw['updated_at'], 'updated_at'), closedAt: maybeTime(raw['closed_at'], 'closed_at'),
  });
}

/** Issues of this repository that a merge would close. Text in code blocks does not count. */
export function closingReferences(body: string, repository: string): number[] {
  const prose = body.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|<!--[\s\S]*?(?:-->|$)/g, ' ');
  const found = new Set<number>();
  for (const match of prose.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:(?:https:\/\/github\.com\/)?([\w-]+\/[\w.-]+)(?:\/issues\/|#)|#)(\d{1,9})\b/gi)) {
    if (!match[1] || match[1].toLowerCase() === repository.toLowerCase()) found.add(Number(match[2]));
  }
  return [...found].sort((a, b) => a - b);
}

export function pull(origin: Origin, raw: Raw): PullRecord {
  const number = int(raw['number'], 'pull number');
  const base = obj(raw['base'], 'base');
  const head = obj(raw['head'], 'head');
  requireRepository(base['repo'], origin.repository);
  const mergedAt = maybeTime(raw['merged_at'], 'merged_at');
  return attribute<PullRecord>(at(origin, `pull/${number}`), {
    type: 'pull', number, title: redact(text(raw['title'], 'title')), state: raw['state'] === 'open' || raw['state'] === 'closed' ? raw['state'] : bad('state'),
    draft: raw['draft'] === true, merged: mergedAt !== null, labels: labels(raw['labels']), headSha: sha(head['sha'], 'head'), baseSha: sha(base['sha'], 'base'),
    // Before a merge this field is GitHub's throwaway test merge, not a commit that was merged.
    mergeSha: mergedAt === null ? null : sha(raw['merge_commit_sha'], 'merge commit'),
    baseRef: redact(text(base['ref'], 'base ref')), headRef: redact(text(head['ref'], 'head ref')), closes: closingReferences(maybe(raw['body'], 'body') ?? '', origin.repository),
    createdAt: time(raw['created_at'], 'created_at'), updatedAt: time(raw['updated_at'], 'updated_at'), mergedAt,
  });
}

export function commit(origin: Origin, raw: Raw): CommitRecord {
  const id = sha(raw['sha'], 'commit');
  const inner = obj(raw['commit'], 'commit');
  return attribute<CommitRecord>(at(origin, `commit/${id}`), {
    type: 'commit', sha: id, parents: list(raw['parents'], 'parents').map((parent) => sha(obj(parent)['sha'], 'parent')),
    committedAt: time(obj(inner['committer'], 'committer')['date'], 'commit date'), subject: redact(text(inner['message'], 'message').split('\n')[0]!.slice(0, 300)),
  });
}

export function changedFiles(origin: Origin, number: number, headSha: string, raw: unknown[], complete: boolean): ChangedFilesRecord {
  const files = raw.map((item) => {
    const file = obj(item, 'file');
    const blob = maybe(file['sha'], 'blob');
    return { path: text(file['filename'], 'filename'), previousPath: maybe(file['previous_filename'], 'previous filename'), status: text(file['status'], 'file status'), blob, additions: int(file['additions'], 'additions'), deletions: int(file['deletions'], 'deletions') };
  }).sort((a, b) => (a.path < b.path ? -1 : 1));
  return attribute<ChangedFilesRecord>(at(origin, `pull/${number}/files`), { type: 'changed-files', number, headSha, files, complete });
}

/** Rules that restrict how a branch moves or what a commit looks like. They ask for no result of a check. */
const NO_RESULT = new Set(['creation', 'update', 'deletion', 'non_fast_forward', 'required_linear_history', 'required_signatures', 'commit_message_pattern', 'commit_author_email_pattern', 'committer_email_pattern', 'branch_name_pattern', 'tag_name_pattern', 'file_path_restriction', 'max_file_path_length', 'file_extension_restriction', 'max_file_size']);

/** A name for display, with a digest of the original when redaction could make two names look alike. */
const named = (original: string): { name: string; digest: ReturnType<typeof digestOf> | undefined } => { const name = redact(original); return { name, digest: name === original ? undefined : digestOf(original) }; };

export function rules(origin: Origin, branch: string, raw: unknown[]): RequiredRulesRecord {
  const out: Bare<RequiredRulesRecord> = { type: 'required-rules', branch, requiredChecks: [], requiresPullRequest: false, requiredApprovals: 0, requiresMergeQueue: false, strictUpToDate: false };
  const checks = new Map<string, RequiredRulesRecord['requiredChecks'][number]>();
  const unevaluated = new Set<string>();
  for (const item of raw) {
    const rule = obj(item, 'rule');
    const parameters = rule['parameters'] === undefined ? {} : obj(rule['parameters'], 'rule parameters');
    if (rule['type'] === 'required_status_checks') {
      if (parameters['strict_required_status_checks_policy'] === true) out.strictUpToDate = true;
      for (const entry of list(parameters['required_status_checks'], 'required checks')) {
        const check = obj(entry);
        const { name: context, digest } = named(text(check['context'], 'context'));
        const appId = check['integration_id'] === undefined || check['integration_id'] === null ? null : int(check['integration_id'], 'integration');
        checks.set(`${context}\0${digest ?? ''}\0${appId}`, { context, ...(digest ? { contextDigest: digest } : {}), appId });
      }
    } else if (rule['type'] === 'pull_request') {
      out.requiresPullRequest = true;
      out.requiredApprovals = Math.max(out.requiredApprovals, int(parameters['required_approving_review_count'] ?? 0, 'approvals'));
    } else if (rule['type'] === 'merge_queue') out.requiresMergeQueue = true;
    else if (!NO_RESULT.has(rule['type'] as string)) unevaluated.add(typeof rule['type'] === 'string' && /^[a-z_]{1,60}$/.test(rule['type']) ? rule['type'] : 'unknown');
  }
  out.requiredChecks = [...checks.values()].sort((a, b) => (a.context < b.context ? -1 : a.context > b.context ? 1 : (a.appId ?? 0) - (b.appId ?? 0) || ((a.contextDigest ?? '') < (b.contextDigest ?? '') ? -1 : 1)));
  if (unevaluated.size) out.unevaluated = [...unevaluated].sort();
  return attribute<RequiredRulesRecord>(origin, out);
}

export function check(origin: Origin, raw: Raw): CheckRecord {
  const checkId = int(raw['id'], 'check id');
  const headSha = sha(raw['head_sha'], 'check head');
  const state = status(raw['status']);
  const { name, digest } = named(text(raw['name'], 'check name'));
  const app = raw['app'] === null || raw['app'] === undefined ? null : int(obj(raw['app'])['id'], 'app id');
  return attribute<CheckRecord>({ ...origin, sourceUrl: `https://github.com/${origin.repository}/runs/${checkId}` }, {
    type: 'check', checkId, name, ...(digest ? { nameDigest: digest } : {}), appId: app, headSha, status: state, conclusion: conclusion(raw['conclusion'], state), startedAt: maybeTime(raw['started_at'], 'started_at'), completedAt: maybeTime(raw['completed_at'], 'completed_at'),
  });
}

/** An older commit status. A required context can be satisfied by one, so it is read as a check without an app. */
export function commitStatus(origin: Origin, headSha: string, raw: Raw): CheckRecord {
  const state = raw['state'];
  const made = time(raw['created_at'], 'created_at');
  const done = state === 'success' || state === 'failure' || state === 'error';
  if (!done && state !== 'pending') bad('commit status');
  const { name, digest } = named(text(raw['context'], 'context'));
  return attribute<CheckRecord>({ ...origin, sourceUrl: `https://github.com/${origin.repository}/commit/${headSha}/checks` }, {
    type: 'check', checkId: int(raw['id'], 'status id'), name, ...(digest ? { nameDigest: digest } : {}), appId: null, headSha,
    status: done ? 'completed' : 'in_progress', conclusion: done ? (state === 'success' ? 'success' : 'failure') : null, startedAt: made, completedAt: done ? made : null,
  });
}

export function run(origin: Origin, raw: Raw): RunRecord {
  const runId = int(raw['id'], 'run id');
  const attempt = int(raw['run_attempt'], 'attempt');
  requireRepository(raw['repository'], origin.repository);
  const state = status(raw['status']);
  return attribute<RunRecord>(at(origin, `actions/runs/${runId}/attempts/${attempt}`), {
    type: 'run', runId, attempt, workflowId: int(raw['workflow_id'], 'workflow id'), workflowName: redact(maybe(raw['name'], 'workflow name') ?? ''), workflowPath: text(raw['path'], 'workflow path').split('@')[0]!,
    event: text(raw['event'], 'event'), headSha: sha(raw['head_sha'], 'run head'), headBranch: ((ref) => (ref === null ? null : redact(ref)))(maybe(raw['head_branch'], 'branch')), status: state, conclusion: conclusion(raw['conclusion'], state),
    createdAt: time(raw['created_at'], 'created_at'), startedAt: maybeTime(raw['run_started_at'], 'run_started_at'), updatedAt: time(raw['updated_at'], 'updated_at'),
  });
}

export function job(origin: Origin, raw: Raw): JobRecord {
  const jobId = int(raw['id'], 'job id');
  const runId = int(raw['run_id'], 'run id');
  const state = status(raw['status']);
  const steps = (raw['steps'] === undefined || raw['steps'] === null ? [] : list(raw['steps'], 'steps')).map((item): StepRecord => {
    const step = obj(item, 'step');
    const stepState = status(step['status']);
    return { number: int(step['number'], 'step number'), name: redact(text(step['name'], 'step name')), status: stepState, conclusion: conclusion(step['conclusion'], stepState), startedAt: maybeTime(step['started_at'], 'started_at'), completedAt: maybeTime(step['completed_at'], 'completed_at') };
  });
  return attribute<JobRecord>(at(origin, `actions/runs/${runId}/job/${jobId}`), {
    type: 'job', jobId, runId, attempt: int(raw['run_attempt'], 'attempt'), headSha: sha(raw['head_sha'], 'job head'), name: redact(text(raw['name'], 'job name')), status: state, conclusion: conclusion(raw['conclusion'], state),
    createdAt: maybeTime(raw['created_at'], 'created_at'), startedAt: maybeTime(raw['started_at'], 'started_at'), completedAt: maybeTime(raw['completed_at'], 'completed_at'),
    // The runner's name can identify a machine, so only whether there is one is kept.
    runnerAssigned: typeof raw['runner_id'] === 'number' && raw['runner_id'] > 0, runnerLabels: list(raw['labels'] ?? [], 'labels').map((label) => redact(text(label, 'label'))).sort(), steps,
  });
}

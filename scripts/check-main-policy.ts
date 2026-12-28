/**
 * Compares saved GitHub answers about `main` with the rules this repository wants (#90). Offline: it asks GitHub nothing, changes
 * nothing, and holds no credential. How to save the answers: docs/operations/main-policy.md.
 *
 *   npm run main-policy -- sanitize --from <folder>        prints the evidence file, without names, tokens or headers
 *   npm run main-policy -- compare --evidence <file>       exits 0 only if every rule is verified and the evidence is fresh
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, canonicalize, compileSchema, describe, digestOf, parseUtc, systemClock, toUtc, type Clock } from '#shared';

export const TARGET = { repository: 'AxalNetwork/model', branch: 'main', workflow: '.github/workflows/ci.yml', appId: 15368, appSlug: 'github-actions' } as const;
/** A rule can be switched off one minute after the evidence was saved, so the evidence ages quickly. */
export const MAX_AGE_MS = 24 * 3_600_000;
/** GitHub gives at most this many rules in one answer. A full page may hide more. */
const PAGE = 100;

// ── Evidence: only the fields that decide something. Anything else is refused, so nothing private slips in ──

type Bypass = number | null; // how many people, teams or apps may ignore the rules. null: GitHub did not say
type Rules = {
  pullRequest: boolean; approvals: number; dismissStale: boolean; lastPush: boolean;
  checks: { name: string; appId: number | null }[]; blocksDeletion: boolean; blocksForcePush: boolean; mergeQueue: boolean;
};
export type Source = Rules & { kind: 'protection' | 'ruleset'; id: number | null; active: boolean | null; bypass: Bypass };
export type Evidence = {
  evidenceVersion: '1.0.0'; repository: string; branch: string; capturedAt: string;
  /** What the public answer about the branch says. It is a summary, so it proves nothing alone. */
  summary: { protected: boolean; checks: string[] } | null;
  /** `null` in `sources` is not possible: what could not be read is named in `unreadable`. */
  sources: Source[]; unreadable: ('protection' | 'rulesets')[];
  run: { id: number; branch: string; workflow: string; headSha: string; completed: boolean; checks: { name: string; appId: number; app: string }[] } | null;
};
const text = { type: 'string', maxLength: 200 }, flag = { type: 'boolean' }, whole = { type: 'integer', minimum: 0 }, wholeOrNull = { type: ['integer', 'null'], minimum: 0 };
const strict = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: object): object => ({ type: 'array', maxItems: PAGE, items });
const orNull = (schema: object): object => ({ anyOf: [schema, { type: 'null' }] });
const evidenceIssues = compileSchema(strict({
  evidenceVersion: { const: '1.0.0' }, repository: text, branch: text, capturedAt: text,
  summary: orNull(strict({ protected: flag, checks: list(text) })),
  sources: list(strict({
    kind: { enum: ['protection', 'ruleset'] }, id: wholeOrNull, active: { type: ['boolean', 'null'] }, bypass: wholeOrNull, pullRequest: flag, approvals: whole, dismissStale: flag, lastPush: flag,
    checks: list(strict({ name: text, appId: wholeOrNull })), blocksDeletion: flag, blocksForcePush: flag, mergeQueue: flag,
  })),
  unreadable: list({ enum: ['protection', 'rulesets'] }),
  run: orNull(strict({ id: whole, branch: text, workflow: text, headSha: { type: 'string', pattern: '^[0-9a-f]{40}$' }, completed: flag, checks: list(strict({ name: text, appId: whole, app: text })) })),
}));

export function readEvidence(value: unknown): Evidence {
  const issues = evidenceIssues(value);
  if (issues.length) throw new AxalError('EVIDENCE_INVALID', describe(issues));
  const e = value as Evidence;
  if (parseUtc(e.capturedAt) === null) throw new AxalError('EVIDENCE_INVALID', 'capturedAt is not a UTC time');
  if (e.repository !== TARGET.repository || e.branch !== TARGET.branch) throw new AxalError('WRONG_TARGET', `this evidence is about ${e.repository} ${e.branch}`);
  return e;
}

// ── From saved answers to evidence ──

type Json = Record<string, unknown>;
type Answer = { status: number; at: number; body: unknown };
/** The output of `gh api -i`: status line, headers, empty line, body. */
export function readAnswer(raw: string): Answer {
  const [head = '', ...rest] = raw.replaceAll('\r\n', '\n').split('\n\n');
  const status = /^HTTP\/[\d.]+ (\d{3})/.exec(head)?.[1], date = /^date: (.+)$/im.exec(head)?.[1], at = Date.parse(date ?? '');
  if (!status || Number.isNaN(at)) throw new AxalError('ANSWER_INVALID', 'a saved answer has no status or no date. Save it with `gh api -i`');
  let body: unknown = null;
  try { body = JSON.parse(rest.join('\n\n')); } catch { if (status === '200') throw new AxalError('ANSWER_INVALID', 'a saved answer is not complete'); }
  return { status: Number(status), at, body };
}
const object = (x: unknown): Json => (typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Json : {});
const array = (x: unknown): Json[] => (Array.isArray(x) ? x.map(object) : []);
const on = (x: unknown): boolean => object(x)['enabled'] === true;
const off = (x: unknown): boolean => object(x)['enabled'] === false;
const id = (x: unknown): number | null => (typeof x === 'number' && x > 0 ? x : null); // GitHub writes -1 for "any app"
const NONE: Rules = { pullRequest: false, approvals: 0, dismissStale: false, lastPush: false, checks: [], blocksDeletion: false, blocksForcePush: false, mergeQueue: false };

function fromProtection(b: Json): Source {
  const reviews = b['required_pull_request_reviews'] === undefined ? null : object(b['required_pull_request_reviews']);
  const allowed = object(reviews?.['bypass_pull_request_allowances']);
  const people = ['users', 'teams', 'apps'].reduce((n, k) => n + array(allowed[k]).length, 0);
  return {
    ...NONE, kind: 'protection', id: null, active: true,
    bypass: on(b['enforce_admins']) ? people : off(b['enforce_admins']) ? people + 1 : null,
    pullRequest: reviews !== null, approvals: Number(reviews?.['required_approving_review_count'] ?? 0), dismissStale: reviews?.['dismiss_stale_reviews'] === true, lastPush: reviews?.['require_last_push_approval'] === true,
    checks: array(object(b['required_status_checks'])['checks']).map((c) => ({ name: String(c['context']), appId: id(c['app_id']) })),
    blocksDeletion: off(b['allow_deletions']), blocksForcePush: off(b['allow_force_pushes']),
  };
}
function fromRules(rules: Json[], details: Map<number, Json>): Source[] {
  const found = new Map<number, Source>();
  for (const rule of rules) {
    const ruleset = Number(rule['ruleset_id']), p = object(rule['parameters']), detail = details.get(ruleset);
    const s = found.get(ruleset) ?? {
      ...NONE, checks: [], kind: 'ruleset' as const, id: ruleset, active: detail ? detail['enforcement'] === 'active' : null,
      // GitHub leaves this field out for people who may not see it. That is unknown, and not zero.
      bypass: Array.isArray(detail?.['bypass_actors']) ? detail['bypass_actors'].length : null,
    };
    found.set(ruleset, s);
    if (rule['type'] === 'pull_request') {
      s.pullRequest = true; s.approvals = Math.max(s.approvals, Number(p['required_approving_review_count'] ?? 0));
      s.dismissStale ||= p['dismiss_stale_reviews_on_push'] === true; s.lastPush ||= p['require_last_push_approval'] === true;
    } else if (rule['type'] === 'required_status_checks') s.checks.push(...array(p['required_status_checks']).map((c) => ({ name: String(c['context']), appId: id(c['integration_id']) })));
    else if (rule['type'] === 'deletion') s.blocksDeletion = true;
    else if (rule['type'] === 'non_fast_forward') s.blocksForcePush = true;
    else if (rule['type'] === 'merge_queue') s.mergeQueue = true;
  }
  return [...found.values()];
}

/** `answers` maps a file name without `.txt` to its text. Missing files count as unreadable. */
export function sanitize(answers: ReadonlyMap<string, string>): Evidence {
  const all = new Map([...answers].map(([name, raw]) => [name, readAnswer(raw)]));
  const ok = (name: string): unknown => { const a = all.get(name); return a?.status === 200 ? a.body : undefined; };
  const branch = object(ok('branch')), self = /repos\/([^/]+\/[^/]+)\/branches\/(.+)$/.exec(String(object(branch['_links'])['self']));
  if (!self) throw new AxalError('ANSWER_INVALID', 'the answer about the branch is missing, so nobody can tell what this is about');
  const sources: Source[] = [], unreadable: Evidence['unreadable'] = [];

  const protection = all.get('protection');
  if (protection?.status === 200) sources.push(fromProtection(object(protection.body)));
  // GitHub answers 404 "Not Found" to those who may not look, and 404 "Branch not protected" to those who may.
  else if (!(protection?.status === 404 && object(protection.body)['message'] === 'Branch not protected')) unreadable.push('protection');

  const rules = ok('rules');
  if (Array.isArray(rules)) {
    const details = new Map([...all].filter(([name, a]) => /^ruleset-\d+$/.test(name) && a.status === 200).map(([name, a]) => [Number(name.slice(8)), object(a.body)]));
    sources.push(...fromRules(array(rules), details));
  }
  if (!Array.isArray(rules) || rules.length >= PAGE) unreadable.push('rulesets');

  const summary = object(object(branch['protection'])['required_status_checks']);
  const run = object(ok('run')), checks = object(ok('checks'));
  const at = Math.min(...[...all.values()].map((a) => a.at));
  return readEvidence({
    evidenceVersion: '1.0.0', repository: self[1], branch: self[2], capturedAt: toUtc(at),
    summary: { protected: branch['protected'] === true, checks: array(summary['checks']).map((c) => String(c['context'])) },
    sources, unreadable,
    // Only the jobs of this run count. Any app can add a check with the same name to the same commit.
    run: object(run['repository'])['full_name'] === self[1] && Array.isArray(checks['check_runs']) ? {
      id: run['id'], branch: String(run['head_branch']), workflow: String(run['path']), headSha: run['head_sha'], completed: run['status'] === 'completed',
      checks: array(checks['check_runs']).filter((c) => c['head_sha'] === run['head_sha'] && object(c['check_suite'])['id'] === run['check_suite_id']).map((c) => ({ name: String(c['name']), appId: Number(object(c['app'])['id']), app: String(object(c['app'])['slug']) })).sort((a, b) => (a.name < b.name ? -1 : 1)),
    } : null,
  });
}

// ── The names that the workflow in this checkout gives to its jobs ──

/** Reads only the form that `ci.yml` has. Another form is an error, so a change of the workflow cannot pass unseen. */
export function checkNames(workflow: string): { names: string[]; mergeQueue: boolean } {
  const fail = (why: string): never => { throw new AxalError('WORKFLOW_UNREADABLE', why); };
  const lines = workflow.split('\n').filter((l) => !/^\s*(?:#|$)/.test(l));
  const block = (from: string): string[] => { const i = lines.indexOf(from); if (i < 0) return fail(`no "${from}"`); const end = lines.findIndex((l, n) => n > i && !l.startsWith(' ')); return lines.slice(i + 1, end < 0 ? undefined : end); };
  const triggers = block('on:'), pr = triggers.indexOf('  pull_request:');
  if (pr < 0 || triggers[pr + 1]?.startsWith('    ')) fail('the workflow must run for every pull request. A required check that a filter skips blocks the merge for ever');
  const jobs = block('jobs:'), starts = jobs.flatMap((l, i) => (/^ {2}[\w-]+:$/.test(l) ? [i] : []));
  const names = starts.flatMap((start, n) => {
    const job = jobs.slice(start + 1, starts[n + 1]);
    const name = job.map((l) => /^ {4}name: (.+)$/.exec(l)?.[1]).find(Boolean) ?? jobs[start]!.trim().slice(0, -1);
    const used = [...name.matchAll(/\$\{\{ matrix\.([\w-]+) \}\}/g)];
    if (used.length === 0 && !job.some((l) => l.trim() === 'matrix:')) return [name];
    const values = used.length === 1 ? job.map((l) => new RegExp(`^ {8}${used[0]![1]}: \\[(.+)\\]$`).exec(l)?.[1]).find(Boolean) : undefined;
    if (!values || job.some((l) => /^ {8}(?:include|exclude):/.test(l))) return fail('this matrix is not in a form that can be read safely');
    return values.split(',').map((v) => name.replace(used[0]![0], v.trim().replace(/^'(.*)'$/, '$1')));
  });
  if (!names.length || names.some((x) => x.includes('${{'))) fail('a job name cannot be read');
  return { names: names.sort(), mergeQueue: triggers.some((l) => l.startsWith('  merge_group:')) };
}

// ── The comparison ──

export type Verdict = 'verified' | 'missing' | 'conflicting' | 'unreadable';
export type Finding = { rule: string; verdict: Verdict; code: string; detail: string };
export type Report = { reportVersion: '1.0.0'; repository: string; branch: string; capturedAt: string; evidenceDigest: string; verdict: Verdict | 'stale'; requiredChecks: string[]; findings: Finding[] };

export function comparePolicy(e: Evidence, workflow: string, clock: Clock): Report {
  const { names, mergeQueue } = checkNames(workflow), findings: Finding[] = [];
  const add = (rule: string, verdict: Verdict, code: string, detail: string): void => { findings.push({ rule, verdict, code, detail }); };
  const inUse = e.sources.filter((s) => s.active !== false);

  /** GitHub adds up all sources, and the strictest wins. So one source without a way around it is enough. */
  const need = (rule: string, holds: (s: Source) => boolean, detail: string, almost?: [string, string]): void => {
    const holding = inUse.filter(holds);
    if (holding.some((s) => s.active && s.bypass === 0)) add(rule, 'verified', 'ENFORCED', detail);
    else if (holding.some((s) => s.bypass === null || s.active === null)) add(rule, 'unreadable', 'BYPASS_UNKNOWN', 'the rule exists, but the evidence does not say who may ignore it');
    else if (e.unreadable.length) add(rule, 'unreadable', 'SOURCE_UNREADABLE', `could not read: ${e.unreadable.join(', ')}`);
    else if (holding.length) add(rule, 'missing', 'BYPASS_ALLOWED', 'the rule exists, but administrators or others may ignore it');
    else add(rule, 'missing', almost?.[0] ?? 'NOT_REQUIRED', almost?.[1] ?? `not required: ${detail}`);
  };
  need('pull_request', (s) => s.pullRequest, 'changes reach the branch through a pull request');
  need('approval', (s) => s.pullRequest && s.approvals >= 1, 'somebody else approves');
  need('stale_approval', (s) => s.pullRequest && s.approvals >= 1 && s.dismissStale, 'a new commit ends older approvals');
  need('last_push_approval', (s) => s.pullRequest && s.approvals >= 1 && s.lastPush, 'the last person who pushed cannot be the one who approves');
  for (const name of names) {
    const anyApp = inUse.some((s) => s.checks.some((c) => c.name === name));
    need(`check: ${name}`, (s) => s.checks.some((c) => c.name === name && c.appId === TARGET.appId), `must pass, and only ${TARGET.appSlug} can report it`,
      anyApp ? ['APP_NOT_BOUND', `required, but not bound to ${TARGET.appSlug}, so another app or token could report it`] : undefined);
  }
  need('no_deletion', (s) => s.blocksDeletion, 'nobody can delete the branch');
  need('no_force_push', (s) => s.blocksForcePush, 'nobody can rewrite the branch');

  // What the workflow promises must be what GitHub really showed on this branch.
  const seen = e.run?.checks.filter((c) => c.appId === TARGET.appId && c.app === TARGET.appSlug).map((c) => c.name) ?? [];
  if (!e.run) add('check_names', 'unreadable', 'RUN_UNREADABLE', 'no completed run of the branch in the evidence');
  else if (e.run.branch !== TARGET.branch || e.run.workflow !== TARGET.workflow || !e.run.completed) add('check_names', 'unreadable', 'RUN_NOT_USABLE', 'the run is not a completed run of this workflow on this branch');
  else if (canonicalize([...new Set(seen)].sort()) !== canonicalize(names)) add('check_names', 'conflicting', 'CHECK_RENAMED', `the workflow says ${names.join(', ')}, run ${e.run.id} reported ${seen.join(', ') || 'none'}`);
  else add('check_names', 'verified', 'NAMES_MATCH', `run ${e.run.id} reported exactly these checks through ${TARGET.appSlug}`);

  const required = inUse.flatMap((s) => s.checks);
  for (const name of [...new Set(required.map((c) => c.name))].sort()) {
    if (!names.includes(name)) add(`check: ${name}`, 'conflicting', 'CHECK_NEVER_REPORTED', 'required, but this workflow does not report it, so no pull request can merge');
    else if (new Set(required.filter((c) => c.name === name && c.appId !== null).map((c) => c.appId)).size > 1) add(`check: ${name}`, 'conflicting', 'TWO_APPS', 'required from two different apps');
  }
  if (inUse.some((s) => s.mergeQueue) && !mergeQueue) add('merge_queue', 'conflicting', 'QUEUE_WITHOUT_CHECKS', 'a merge queue is required, but the workflow does not run for one');
  const classic = e.sources.find((s) => s.kind === 'protection');
  if (e.sources.some((s) => s.kind === 'ruleset' && s.active === false)) add('evidence', 'conflicting', 'RULESET_NOT_ACTIVE', 'one answer applies a ruleset that another answer calls inactive');
  if (e.summary && classic && !e.summary.protected) add('evidence', 'conflicting', 'ANSWERS_DISAGREE', 'one answer says protected, another says not protected');
  if (e.summary?.protected && !e.sources.length && !e.unreadable.length) add('evidence', 'conflicting', 'ANSWERS_DISAGREE', 'the branch says protected, but no rule was found');

  const age = clock.nowMs() - parseUtc(e.capturedAt)!;
  if (age < -60_000) throw new AxalError('EVIDENCE_INVALID', 'the evidence comes from the future. Check the clock');
  const worst = (['conflicting', 'missing', 'unreadable'] as const).find((v) => findings.some((f) => f.verdict === v)) ?? 'verified';
  return { reportVersion: '1.0.0', repository: e.repository, branch: e.branch, capturedAt: e.capturedAt, evidenceDigest: digestOf(e), verdict: age > MAX_AGE_MS ? 'stale' : worst, requiredChecks: names, findings };
}

// ── The command ──

const FILES = ['branch', 'protection', 'rules', 'run', 'checks'];
export function main(args: string[], clock: Clock, print: (line: string) => void): number {
  const { values: o, positionals } = parseArgs({ args, allowPositionals: true, options: { from: { type: 'string' }, evidence: { type: 'string' } } });
  const json = (path: string): unknown => { try { return JSON.parse(readFileSync(path, 'utf8')) as unknown; } catch { throw new AxalError('EVIDENCE_INVALID', 'the evidence file is missing or is not JSON'); } };
  if (positionals[0] === 'sanitize' && o.from && positionals.length === 1) {
    const answers = new Map<string, string>(), load = (name: string): void => { const path = join(o.from!, `${name}.txt`); if (existsSync(path)) answers.set(name, readFileSync(path, 'utf8')); };
    FILES.forEach(load);
    const rules = answers.has('rules') ? readAnswer(answers.get('rules')!).body : [];
    for (const rule of array(rules)) load(`ruleset-${Number(rule['ruleset_id'])}`);
    print(JSON.stringify(sanitize(answers), null, 2));
    return 0;
  }
  if (positionals[0] === 'compare' && o.evidence && positionals.length === 1) {
    const report = comparePolicy(readEvidence(json(o.evidence)), readFileSync(new URL(`../${TARGET.workflow}`, import.meta.url), 'utf8'), clock);
    print(JSON.stringify(report, null, 2));
    return report.verdict === 'verified' ? 0 : 1;
  }
  throw new AxalError('USAGE', 'use: sanitize --from <folder>, or compare --evidence <file>');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2), systemClock, console.log); } catch (error) {
    console.error(error instanceof AxalError ? `${error.code}: ${error.message}` : 'USAGE: unknown option');
    process.exitCode = 2;
  }
}

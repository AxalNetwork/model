/**
 * Reads a backlog snapshot as a whole: what waits on what, what looks like the
 * same work, and where the records contradict each other.
 *
 * It only reports. It holds no code that can write, and no finding is a
 * decision: closing, linking or reordering work is for a person. What the
 * snapshot does not hold is `unknown`, never "does not exist" and never "done".
 */
import { digestOf } from '#shared';
import { overlaps, words } from './backlog.ts';
import type { BacklogIssue, BacklogSnapshot, RepositoryFacts } from './contract.ts';
import { plain, refusal, subjectsOf } from './intake.ts';

export const RECONCILIATION_SCHEMA = 'axal.backlog-reconciliation/1' as const;
/** Title words shared by more issues than this say nothing about one pair. */
const COMMON = 40;
/** Pairs that are compared for one issue, strongest first. */
export const PAIR_LIMIT = 50;
/** A claim or a merge this close to the snapshot may simply not have been followed up yet. */
const SETTLING_MS = 60 * 60_000;

export type DependencyState = 'done' | 'open' | 'declined' | 'unknown';
export interface DependencyNode {
  issue: number;
  /** `ready`: every named dependency is done. `unknown`: the body or a dependency could not be read, or the text names one only in words. */
  state: 'ready' | 'waiting' | 'cycle' | 'unknown';
  dependsOn: { issue: number; state: DependencyState; /** Through a chain of open issues, not named directly. */ via: number | null }[];
  /** Open issues that wait for this one, directly or through others. */
  unblocks: number[];
}
export type FindingCode =
  | 'dependency-cycle' | 'dependency-declined' | 'dependency-unknown' | 'dependency-in-words' | 'closed-before-its-dependency'
  | 'duplicate' | 'superseded-still-open' | 'superseded-in-a-circle' | 'reopened'
  | 'merged-but-open' | 'closed-with-open-pull' | 'several-pulls' | 'closes-unknown-issue'
  | 'same-file' | 'files-gone' | 'parent-closed'
  | 'claim-on-closed' | 'claim-expired' | 'claim-unknown-issue' | 'claim-unread' | 'body-unread' | 'files-unread';
export interface Finding {
  code: FindingCode;
  /** `recorded`: two records say it. `likely`: a rule of thumb, such as similar titles. */
  certainty: 'recorded' | 'likely';
  issues: number[];
  pulls: number[];
  detail: string;
  /** What a person could do. */
  suggestion: string;
  /** Digest of each record that the finding rests on. */
  evidence: { kind: 'issue' | 'pull'; number: number; digest: string; sourceUrl: string }[];
}
export interface Reconciliation {
  schemaVersion: typeof RECONCILIATION_SCHEMA;
  repository: string;
  observedAt: string;
  completeness: 'complete' | 'partial';
  /** Why it is partial. A finding that is missing then proves nothing. */
  gaps: string[];
  counts: { issues: number; openIssues: number; pulls: number; openPulls: number; claims: number };
  /** Open issues, those that can start first. */
  dependencies: DependencyNode[];
  findings: Finding[];
  pairs: { compared: number; truncated: boolean };
  remoteMutation: 'disabled';
  requiresHumanReview: true;
  digest: string;
}

export function reconcileBacklog(backlog: BacklogSnapshot, options: { facts?: Pick<RepositoryFacts, 'wasDeleted'>; asOf: string; maxAgeMs?: number }): Reconciliation {
  const issues = new Map(backlog.issues.map((item) => [item.record.number, item]));
  const pulls = new Map(backlog.pulls.map((item) => [item.record.number, item]));
  const open = [...issues.values()].filter((item) => item.record.state === 'open').sort((a, b) => a.record.number - b.record.number);
  const openPulls = [...pulls.values()].filter((item) => item.record.state === 'open').sort((a, b) => a.record.number - b.record.number);
  const findings: Finding[] = [];
  const cite = (kind: 'issue' | 'pull', number: number): Finding['evidence'] => { const record = (kind === 'issue' ? issues : pulls).get(number)?.record; return record ? [{ kind, number, digest: record.evidenceDigest, sourceUrl: record.sourceUrl }] : []; };
  const add = (code: FindingCode, on: { issues?: number[]; pulls?: number[] }, detail: string, suggestion: string, certainty: Finding['certainty'] = 'recorded'): void => {
    const [i, p] = [on.issues ?? [], on.pulls ?? []];
    findings.push({ code, certainty, issues: i, pulls: p, detail, suggestion, evidence: [...i.flatMap((number) => cite('issue', number)), ...p.flatMap((number) => cite('pull', number))] });
  };
  const age = (from: string): number => Date.parse(backlog.observedAt) - Date.parse(from);

  // --- what waits on what
  const stateOf = (number: number): DependencyState => {
    const issue = issues.get(number)?.record;
    if (issue) return issue.state === 'open' ? 'open' : issue.stateReason === 'not_planned' || issue.stateReason === 'duplicate' ? 'declined' : 'done';
    const pull = pulls.get(number)?.record;
    return pull ? (pull.merged ? 'done' : pull.state === 'open' ? 'open' : 'declined') : 'unknown';
  };
  const direct = (number: number): number[] => issues.get(number)?.facts?.dependsOn ?? [];
  const circles = cycles(open.map((item) => item.record.number), (number) => direct(number).filter((to) => stateOf(to) === 'open'));
  const circular = new Set(circles.flat());
  const waiters = new Map<number, number[]>();
  const dependencies = open.map((item): DependencyNode => {
    const { number } = item.record;
    const dependsOn: DependencyNode['dependsOn'] = [];
    const seen = new Set([number]);
    let readable = item.facts !== null && !item.facts.dependsUnclear;
    const queue = direct(number).map((to) => ({ to, via: null as number | null }));
    for (let at = 0; at < queue.length; at += 1) {
      const { to, via } = queue[at]!;
      if (seen.has(to)) continue;
      seen.add(to);
      const state = stateOf(to);
      dependsOn.push({ issue: to, state, via });
      if (state !== 'open') continue;
      waiters.set(to, [...(waiters.get(to) ?? []), number]);
      if (issues.has(to) && (!issues.get(to)!.facts || issues.get(to)!.facts!.dependsUnclear)) readable = false;
      for (const next of direct(to)) queue.push({ to: next, via: to });
    }
    const states = dependsOn.map((entry) => entry.state);
    const state = circular.has(number) ? 'cycle' : states.includes('open') || states.includes('declined') ? 'waiting' : !readable || states.includes('unknown') ? 'unknown' : 'ready';
    return { issue: number, state, dependsOn: dependsOn.sort((a, b) => a.issue - b.issue), unblocks: [] };
  });
  for (const node of dependencies) node.unblocks = (waiters.get(node.issue) ?? []).sort((a, b) => a - b);
  const rank = { ready: 0, unknown: 1, waiting: 2, cycle: 3 };
  dependencies.sort((a, b) => rank[a.state] - rank[b.state] || b.unblocks.length - a.unblocks.length || a.issue - b.issue);
  for (const circle of circles) add('dependency-cycle', { issues: circle }, `${circle.map((number) => `#${number}`).join(' → ')} → #${circle[0]} wait on each other`, 'remove one of the dependencies');
  for (const node of dependencies) for (const entry of node.dependsOn.filter((item) => item.via === null)) {
    if (entry.state === 'declined') add('dependency-declined', { issues: [node.issue, entry.issue] }, `#${node.issue} waits for #${entry.issue}, which was closed without being done`, 'replace or drop the dependency');
    if (entry.state === 'unknown') add('dependency-unknown', { issues: [node.issue] }, `#${node.issue} waits for #${entry.issue}, which is not in the snapshot`, 'read that record before the issue is started');
  }
  for (const { record, facts } of open) if (facts?.dependsUnclear) add('dependency-in-words', { issues: [record.number] }, `#${record.number} speaks of a dependency that it does not name as an issue`, 'read that part of the issue, and write `Depends on #n` or `No other dependency`');
  for (const { record, facts } of issues.values()) if (record.state === 'closed' && stateOf(record.number) === 'done') for (const to of facts?.dependsOn ?? []) if (stateOf(to) === 'open') add('closed-before-its-dependency', { issues: [record.number, to] }, `#${record.number} was closed as done while #${to}, which it depends on, is open`, 'check whether the work was finished or the dependency is out of date');

  // --- the same work twice
  const { pairs, compared, truncated } = alike(open);
  for (const pair of pairs) add('duplicate', { issues: [pair.a, pair.b] }, pair.why.join('; '), pair.recorded ? 'keep one of them' : 'a person compares both, and keeps or links them', pair.recorded ? 'recorded' : 'likely');
  for (const { record, facts } of open) {
    if (facts?.supersededBy) {
      const chain = [record.number];
      let next: number | null = facts.supersededBy;
      while (next !== null && !chain.includes(next)) { chain.push(next); next = issues.get(next)?.facts?.supersededBy ?? null; }
      if (next !== null) { if (chain[0] === Math.min(...chain.slice(chain.indexOf(next)))) add('superseded-in-a-circle', { issues: chain }, `${chain.map((number) => `#${number}`).join(' → ')} replace each other`, 'decide which one stays'); }
      else add('superseded-still-open', { issues: [record.number, chain.at(-1)!] }, `#${record.number} says #${facts.supersededBy} replaced it${chain.length > 2 ? `, and the last one is #${chain.at(-1)}` : ''}`, 'close it if nothing in it is left to do');
    }
    if (record.stateReason === 'reopened') add('reopened', { issues: [record.number] }, `#${record.number} was closed and opened again`, 'read why before planning it as new work');
    if (facts?.partOf && issues.get(facts.partOf)?.record.state === 'closed') add('parent-closed', { issues: [record.number, facts.partOf] }, `#${record.number} is part of #${facts.partOf}, which is closed`, 'reopen the parent, or move or close this part');
    const files = (facts?.ownedPaths ?? []).filter((path) => !path.endsWith('/'));
    if (options.facts && files.length && files.every((path) => options.facts!.wasDeleted(path))) add('files-gone', { issues: [record.number] }, `every file that #${record.number} owns has been deleted`, 'check whether the work moved or is obsolete');
  }

  // --- issues, pull requests and claims that disagree
  for (const pull of pulls.values()) {
    const { record } = pull;
    for (const number of record.closes) {
      const target = issues.get(number)?.record;
      if (!target) { if (!pulls.has(number)) add('closes-unknown-issue', { pulls: [record.number] }, `PR #${record.number} closes #${number}, which is not in the snapshot`, 'read that issue'); continue; }
      // A pull request into another branch closes nothing, and an issue opened again after the merge is known.
      if (record.merged && target.state === 'open' && target.stateReason !== 'reopened' && record.mergedAt && age(record.mergedAt) > SETTLING_MS) add('merged-but-open', { issues: [number], pulls: [record.number] }, `PR #${record.number} names #${number} as closed and was merged into ${plain(record.baseRef, 80)}, and the issue is open`, 'check whether the merge finished the work before closing it');
      if (record.state === 'open' && target.state === 'closed') add('closed-with-open-pull', { issues: [number], pulls: [record.number] }, `PR #${record.number} is open for #${number}, which is closed`, 'close the pull request, or reopen the issue');
    }
  }
  const closers = new Map<number, number[]>();
  for (const { record } of openPulls) for (const number of record.closes) closers.set(number, [...(closers.get(number) ?? []), record.number]);
  for (const [number, by] of closers) if (by.length > 1) add('several-pulls', { issues: [number], pulls: by }, `${by.map((pull) => `PR #${pull}`).join(' and ')} are open for #${number}`, 'keep one, or say which part each one does');
  const holding = new Map<string, number[]>();
  for (const { record, facts } of open) for (const path of facts?.ownedPaths ?? []) holding.set(path, [...(holding.get(path) ?? []), record.number]);
  const folders = [...holding.keys()].filter((path) => path.endsWith('/'));
  const shared = new Map<string, string[]>();
  const meet = (a: number, b: number, path: string): void => { if (a === b) return; const key = a < b ? `${a} ${b}` : `${b} ${a}`; const list = shared.get(key) ?? []; if (!list.includes(path)) list.push(path); shared.set(key, list); };
  for (const [path, by] of holding) for (const [at, a] of by.entries()) {
    for (const b of by.slice(at + 1)) meet(a, b, path);
    for (const folder of folders) if (folder !== path && path.startsWith(folder)) for (const b of holding.get(folder)!) meet(a, b, path);
  }
  for (const [key, paths] of shared) {
    const [a, b] = key.split(' ').map(Number) as [number, number];
    const ordered = dependencies.some((node) => (node.issue === a && node.dependsOn.some((entry) => entry.issue === b)) || (node.issue === b && node.dependsOn.some((entry) => entry.issue === a)));
    if (!ordered) add('same-file', { issues: [a, b] }, `both own ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` and ${paths.length - 3} more` : ''}, and neither waits for the other`, 'give the file one owner, or add a dependency');
  }
  for (const claim of backlog.claims) {
    const target = issues.get(claim.issue)?.record;
    if (claim.state === 'unknown') { add('claim-unread', { issues: [claim.issue] }, `the claim on #${claim.issue} could not be read`, 'treat it as held'); continue; }
    if (!target) add('claim-unknown-issue', { issues: [claim.issue] }, `a claim is held on #${claim.issue}, which is not in the snapshot`, 'read that issue');
    else if (target.state === 'closed') add('claim-on-closed', { issues: [claim.issue] }, `a claim is held on #${claim.issue}, which is closed`, 'its holder releases it');
    else if (claim.expired) add('claim-expired', { issues: [claim.issue] }, `the claim on #${claim.issue} has expired and is still held`, 'ask its holder; an expired claim is not free');
  }

  // --- what was not read
  const gaps = [...new Set(backlog.coverage.gaps.map((gap) => `${gap.resource}: ${gap.code}`))];
  if (!backlog.coverage.complete && !gaps.length) gaps.push('the snapshot says that it is incomplete');
  if (!backlog.claimsComplete) gaps.push('claims: not all read');
  const old = Date.parse(options.asOf) - Date.parse(backlog.observedAt);
  if (!(old >= 0 && old <= (options.maxAgeMs ?? SETTLING_MS))) gaps.push('the snapshot is stale or from the future');
  if (!options.facts) gaps.push('repository: deleted files were not checked');
  for (const { record, facts } of open) if (!facts) add('body-unread', { issues: [record.number] }, `the body of #${record.number} was not read, so its files and dependencies are not known`, 'read it');
  for (const { record, files } of openPulls) if (!files || !files.complete || files.headSha !== record.headSha) add('files-unread', { pulls: [record.number] }, `the files of PR #${record.number} at its head were not all read`, 'read them');
  if (truncated) gaps.push(`duplicates: at most ${PAIR_LIMIT} pairs per issue were compared`);
  if (findings.some((item) => ['body-unread', 'files-unread', 'claim-unread'].includes(item.code))) gaps.push('some records were read only in part');

  findings.sort((a, b) => a.code.localeCompare(b.code) || (a.issues[0] ?? a.pulls[0] ?? 0) - (b.issues[0] ?? b.pulls[0] ?? 0) || (a.issues[1] ?? 0) - (b.issues[1] ?? 0) || a.detail.localeCompare(b.detail));
  const base = {
    schemaVersion: RECONCILIATION_SCHEMA, repository: backlog.repository, completeness: gaps.length ? 'partial' as const : 'complete' as const, gaps: gaps.sort(),
    counts: { issues: issues.size, openIssues: open.length, pulls: pulls.size, openPulls: openPulls.length, claims: backlog.claims.length },
    dependencies, findings, pairs: { compared, truncated }, remoteMutation: 'disabled' as const, requiresHumanReview: true as const,
  };
  return { ...base, observedAt: backlog.observedAt, digest: digestOf(base) };
}

/** Every open record that holds one of these files, for the workflow analyst. Null when the snapshot cannot rule others out. */
export function openWorkOn(backlog: BacklogSnapshot, paths: readonly string[]): { kind: 'issue' | 'pull'; number: number; path: string }[] | null {
  const out: { kind: 'issue' | 'pull'; number: number; path: string }[] = [];
  if (!backlog.coverage.complete) return null;
  for (const { record, facts } of backlog.issues) {
    if (record.state !== 'open') continue;
    if (!facts) return null;
    for (const path of paths) if (facts.ownedPaths.some((own) => overlaps(own, path))) out.push({ kind: 'issue', number: record.number, path });
  }
  for (const { record, files } of backlog.pulls) {
    if (record.state !== 'open') continue;
    if (!files || !files.complete || files.headSha !== record.headSha) return null;
    for (const path of paths) if (files.files.some((file) => file.path === path || file.previousPath === path)) out.push({ kind: 'pull', number: record.number, path });
  }
  return out;
}

/** Groups that wait on each other, each named once and starting at its lowest number. */
function cycles(nodes: number[], next: (node: number) => number[]): number[][] {
  const out: number[][] = [];
  const done = new Set<number>();
  for (const start of nodes) {
    if (done.has(start)) continue;
    // The shortest way back to the start, over nodes that no reported circle holds.
    const from = new Map<number, number>();
    const queue = [start];
    let end: number | null = null;
    for (let at = 0; at < queue.length && end === null; at += 1) for (const to of next(queue[at]!)) {
      if (to === start) { end = queue[at]!; break; }
      if (done.has(to) || from.has(to)) continue;
      from.set(to, queue[at]!);
      queue.push(to);
    }
    if (end === null) continue;
    const circle = [end];
    while (circle[0] !== start) circle.unshift(from.get(circle[0]!)!);
    for (const node of circle) done.add(node);
    out.push(circle);
  }
  return out;
}

function alike(open: BacklogIssue[]): { pairs: { a: number; b: number; why: string[]; recorded: boolean }[]; compared: number; truncated: boolean } {
  const rows = open.map((item) => ({ number: item.record.number, facts: item.facts, withheld: refusal(item.record.title) !== null, words: words(item.record.title), subjects: subjectsOf(item.record.title).map((subject) => `${subject.kind} ${subject.name}`), part: /\bpart (\d{1,3}|[a-d])\b/i.exec(item.record.title)?.[1]?.toLowerCase() ?? null }));
  const postings = new Map<string, number[]>();
  for (const [at, row] of rows.entries()) for (const term of new Set([...row.words.map((word) => `w ${word}`), ...row.subjects.map((name) => `s ${name}`), ...(row.facts?.ownedPaths ?? []).map((path) => `p ${path}`), ...(row.facts?.plan ? [`k ${row.facts.plan.key}`] : [])])) postings.set(term, [...(postings.get(term) ?? []), at]);
  const pairs: { a: number; b: number; why: string[]; recorded: boolean }[] = [];
  let compared = 0;
  let truncated = false;
  for (const [at, row] of rows.entries()) {
    const shared = new Map<number, number>();
    for (const term of [...row.words.map((word) => `w ${word}`), ...row.subjects.map((name) => `s ${name}`), ...(row.facts?.ownedPaths ?? []).map((path) => `p ${path}`), ...(row.facts?.plan ? [`k ${row.facts.plan.key}`] : [])]) {
      const list = postings.get(term) ?? [];
      const strong = !term.startsWith('w ');
      if (!strong && list.length > COMMON) continue;
      for (const other of list) if (other > at) shared.set(other, (shared.get(other) ?? 0) + (term.startsWith('k ') ? 1_000 : strong ? 3 : 1));
    }
    const ranked = [...shared].filter(([, score]) => score > 1).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    if (ranked.length > PAIR_LIMIT) truncated = true;
    for (const [other] of ranked.slice(0, PAIR_LIMIT)) {
      compared += 1;
      const them = rows[other]!;
      const why: string[] = [];
      const same = row.facts?.plan != null && row.facts.plan.key === them.facts?.plan?.key;
      if (same) why.push('both carry the marker of one request');
      const parts = row.part !== null && them.part !== null && row.part !== them.part;
      const linked = row.facts?.supersededBy === them.number || them.facts?.supersededBy === row.number || (row.facts?.partOf != null && row.facts.partOf === them.facts?.partOf) || row.facts?.partOf === them.number || them.facts?.partOf === row.number || row.facts?.dependsOn.includes(them.number) || them.facts?.dependsOn.includes(row.number);
      const both = row.words.filter((word) => them.words.includes(word));
      const smaller = Math.min(row.words.length, them.words.length);
      const larger = Math.max(row.words.length, them.words.length);
      const names = row.subjects.filter((name) => them.subjects.includes(name));
      const files = (row.facts?.ownedPaths ?? []).filter((path) => (them.facts?.ownedPaths ?? []).some((own) => overlaps(path, own)));
      const near = both.length >= 3 && both.length / smaller >= 0.75 && both.length / larger >= 0.5;
      const half = both.length >= 2 && both.length / smaller >= 0.5 && names.length + files.length > 0;
      if (!same && (parts || linked || !(near || half))) continue;
      if (row.withheld || them.withheld) { pairs.push({ a: row.number, b: them.number, why: ['the titles are alike; they hold text that is not repeated here'], recorded: same }); continue; }
      if (both.length) why.push(`the titles share ${both.slice(0, 6).join(', ')}`);
      if (names.length) why.push(`both titles name ${names.map((name) => name.slice(name.indexOf(' ') + 1)).slice(0, 3).join(', ')}`);
      if (files.length) why.push(`both own ${files.slice(0, 3).join(', ')}`);
      pairs.push({ a: row.number, b: them.number, why: why.map((text) => (refusal(text) ? 'they share text that is not repeated here' : plain(text, 300))), recorded: same });
    }
  }
  return { pairs, compared, truncated };
}

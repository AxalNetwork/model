/** Finds the few backlog records that matter to a request, and says why. Works on a snapshot in memory; it makes no request. */
import type { BacklogIssue, BacklogPull, BacklogSnapshot, RelatedItem, Relation, RepositoryFacts, Subject } from './contract.ts';
import { singular } from './facts.ts';
import { plain, refusal, subjectsOf } from './intake.ts';

export const CANDIDATE_LIMIT = 50;
export const SHOWN_LIMIT = 15;
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'into', 'not', 'are', 'add', 'fix', 'new', 'part', 'its', 'can', 'all', 'has', 'was', 'one', 'use', 'make', 'update', 'bug', 'feature', 'issue', 'should', 'must', 'does', 'their', 'only', 'after', 'before', 'instead']);
export const words = (text: string): string[] => [...new Set((text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]{3,40}/gu) ?? []).map(singular).filter((word) => !STOP.has(word)))];

/** `a` covers `b` when they are one file, or one is a folder that holds the other. */
export const overlaps = (a: string, b: string): boolean => a === b || (a.endsWith('/') && b.startsWith(a)) || (b.endsWith('/') && a.startsWith(b));

const partOf = (title: string): { issue: string | null; part: string } | null => { const match = /(?:\bD?#?(\d{2,6})\b.{0,20})?\bpart (\d{1,3}|[a-d])\b/i.exec(title); return match ? { issue: match[1] ?? null, part: match[2]!.toLowerCase() } : null; };

type Item = { kind: 'issue'; source: BacklogIssue } | { kind: 'pull'; source: BacklogPull };
const number = (item: Item): number => item.source.record.number;
const pathsOf = (item: Item): string[] => (item.kind === 'issue' ? item.source.facts?.ownedPaths ?? [] : item.source.files?.files.flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path])) ?? []);

export interface Wanted { title: string; subjects: Subject[]; paths: string[]; key: string; mentions: number[]; partOf: number | null }
export interface Search { related: RelatedItem[]; retrieval: { records: number; scored: number; limit: number; truncated: boolean } }

export function search(backlog: BacklogSnapshot, wanted: Wanted, facts: Pick<RepositoryFacts, 'wasDeleted' | 'movedTo' | 'previousPaths'>): Search {
  const items: Item[] = [...backlog.issues.map((source): Item => ({ kind: 'issue', source })), ...backlog.pulls.map((source): Item => ({ kind: 'pull', source }))];
  const targetPaths = [...new Set(wanted.paths.map((path) => path.endsWith('/') ? path : facts.movedTo(path) ?? path))];
  const aliases = new Map(targetPaths.flatMap((path) => (facts.previousPaths?.(path) ?? []).map((old) => [old, path] as const)));
  const itemPaths = items.map((item) => [...new Set(pathsOf(item).map((path) => aliases.get(path) ?? path))]);
  // One pass builds the postings. After it, only records that share something are looked at.
  const postings = new Map<string, number[]>();
  const post = (term: string, at: number): void => { const list = postings.get(term); if (!list) postings.set(term, [at]); else if (list.at(-1) !== at) list.push(at); };
  const titles: string[][] = [];
  for (const [at, item] of items.entries()) {
    const title = item.source.record.title;
    titles.push(words(title));
    for (const word of titles[at]!) post(`w ${word}`, at);
    for (const subject of subjectsOf(title)) post(`s ${subject.kind} ${subject.name}`, at);
    for (const path of itemPaths[at]!) { post(`p ${path}`, at); if (path.endsWith('/')) post('folder', at); }
    if (item.kind === 'issue' && item.source.facts?.plan) post(`k ${item.source.facts.plan.key}`, at);
    if (item.kind === 'issue' && item.source.facts?.partOf) post(`o ${item.source.facts.partOf}`, at);
    if (item.kind === 'pull') for (const issue of item.source.record.closes) post(`c ${issue}`, at);
    post(`n ${item.source.record.number}`, at);
  }
  const mine = words(wanted.title);
  const weight = (word: string): number => Math.log(1 + items.length / (1 + (postings.get(`w ${word}`)?.length ?? 0)));
  const total = mine.reduce((sum, word) => sum + weight(word), 0);
  const scores = new Map<number, number>();
  const bump = (term: string, by: number): void => { for (const at of postings.get(term) ?? []) scores.set(at, (scores.get(at) ?? 0) + by); };
  bump(`k ${wanted.key}`, 1_000);
  for (const issue of wanted.mentions) { bump(`n ${issue}`, 200); bump(`c ${issue}`, 100); }
  if (wanted.partOf !== null) bump(`o ${wanted.partOf}`, 50);
  for (const subject of wanted.subjects) bump(`s ${subject.kind} ${subject.name}`, 60);
  for (const path of targetPaths) bump(`p ${path}`, 60);
  for (const at of postings.get('folder') ?? []) if (itemPaths[at]!.some((folder) => targetPaths.some((path) => overlaps(folder, path)))) scores.set(at, (scores.get(at) ?? 0) + 40);
  for (const word of mine) bump(`w ${word}`, total ? (30 * weight(word)) / total : 0);
  const byScore = [...scores].sort((a, b) => b[1] - a[1] || number(items[b[0]]!) - number(items[a[0]]!));
  const chosen = byScore.slice(0, CANDIDATE_LIMIT);

  const subjectKeys = new Set(wanted.subjects.map((subject) => `${subject.kind} ${subject.name}`));
  const explicitRoutes = (subjects: Subject[]): string[] => subjects.filter((one) => one.kind === 'route' && one.name.includes(' ')).map((one) => one.name);
  const requestedRoutes = explicitRoutes(wanted.subjects);
  const related: RelatedItem[] = [];
  const seen = new Set<string>();
  /** Issues that say "superseded by" and match strongly: what replaced them is then the live duplicate. */
  const followed = new Map<number, number>();
  const replacements: { issue: number; score: number; from: number }[] = [];
  const evaluate = (at: number, score: number, note: string | null): void => {
    const item = items[at]!;
    const record = item.source.record;
    const id = `${item.kind} ${record.number}`;
    if (seen.has(id)) return;
    seen.add(id);
    const issue = item.kind === 'issue' ? item.source : null;
    const evidence: string[] = note ? [note] : [];
    const samePlan = issue?.facts?.plan?.key === wanted.key;
    if (samePlan) evidence.push('carries the marker of this same request');
    if (wanted.mentions.includes(record.number)) evidence.push('the request names it');
    if (item.kind === 'pull') for (const closes of record.type === 'pull' ? record.closes : []) if (wanted.mentions.includes(closes)) evidence.push(`closes #${closes}, which the request names`);
    const sharedPaths = itemPaths[at]!.filter((path) => targetPaths.some((own) => overlaps(path, own)));
    if (sharedPaths.length) evidence.push(`${item.kind === 'issue' ? 'owns' : 'changes'} ${sharedPaths.slice(0, 3).join(', ')}${sharedPaths.length > 3 ? ` and ${sharedPaths.length - 3} more` : ''}`);
    const mentionedSubjects = subjectsOf(record.title);
    const sharedSubjects = mentionedSubjects.filter((subject) => subjectKeys.has(`${subject.kind} ${subject.name}`));
    const itemRoutes = explicitRoutes(mentionedSubjects);
    const differentRoute = requestedRoutes.length > 0 && itemRoutes.length > 0 && !itemRoutes.some((route) => requestedRoutes.includes(route));
    if (sharedSubjects.length) evidence.push(`its title names ${sharedSubjects.map((subject) => subject.name).join(', ')}`);
    const shared = mine.filter((word) => titles[at]!.includes(word));
    const smaller = Math.min(mine.length, titles[at]!.length);
    const alike = smaller ? shared.length / smaller : 0;
    if (shared.length) evidence.push(`title shares ${shared.slice(0, 6).join(', ')}`);

    const closed = record.state === 'closed';
    const own = partOf(record.title);
    const theirs = partOf(wanted.title);
    const parent = issue?.facts?.partOf ?? null;
    const sibling = (own && theirs && own.part !== theirs.part) || (parent !== null && parent === wanted.partOf);
    const concrete = sharedPaths.length + sharedSubjects.length;
    const strong = !differentRoute && ((alike >= 0.75 && shared.length >= 3) || (alike >= 0.5 && shared.length >= 2 && concrete > 0));
    const gone = (issue?.facts?.ownedPaths ?? []).filter((path) => !path.endsWith('/'));
    let relation: Relation = 'related';
    if (issue?.facts?.supersededBy) {
      relation = 'superseded';
      if (samePlan || strong || note) {
        followed.set(issue.facts.supersededBy, record.number);
        replacements.push({ issue: issue.facts.supersededBy, score, from: record.number });
      }
    }
    else if (samePlan) relation = 'same-plan';
    else if (sibling) relation = 'sibling';
    else if (gone.length && gone.every((path) => facts.wasDeleted(path) && !facts.movedTo(path)) && !closed) { relation = 'obsolete'; evidence.push('every file it owns has been deleted'); }
    else if (strong && issue && !closed && record.type === 'issue' && record.stateReason === 'reopened') relation = 'reopened';
    else if (strong && (item.kind === 'issue' || !closed)) relation = 'duplicate';
    if (!evidence.length) return;
    const title = refusal(record.title) ? '[title withheld]' : plain(record.title, 200);
    related.push({ kind: item.kind, number: record.number, title, state: record.state, stateReason: record.type === 'issue' ? record.stateReason : null, relation, score: Math.round(score * 10) / 10, evidence, replacedBy: issue?.facts?.supersededBy ?? null, covers: samePlan || strong || note !== null, sourceUrl: record.sourceUrl });
  };
  let cursor = 0;
  for (const [at, score] of chosen) {
    if (seen.size >= CANDIDATE_LIMIT) break;
    evaluate(at, score, null);
    while (cursor < replacements.length && seen.size < CANDIDATE_LIMIT) {
      const { issue, score, from } = replacements[cursor++]!;
      const replacement = (postings.get(`n ${issue}`) ?? []).find((index) => items[index]!.kind === 'issue');
      if (replacement !== undefined) evaluate(replacement, score, `replaces #${from}`);
    }
  }
  for (const item of related) if (item.relation === 'related' && item.kind === 'issue' && followed.has(item.number)) { item.relation = 'duplicate'; if (!item.evidence.some((text) => text.startsWith('replaces'))) item.evidence.push(`replaces #${followed.get(item.number)}`); }
  const rank: Record<Relation, number> = { 'same-plan': 0, reopened: 1, duplicate: 2, superseded: 3, obsolete: 4, sibling: 5, related: 6 };
  // Weak word matches are noise once the list is full, so relation comes before score.
  related.sort((a, b) => rank[a.relation] - rank[b.relation] || (a.state === b.state ? 0 : a.state === 'open' ? -1 : 1) || b.score - a.score || b.number - a.number);
  return { related, retrieval: { records: items.length, scored: seen.size, limit: CANDIDATE_LIMIT, truncated: byScore.some(([at]) => !seen.has(`${items[at]!.kind} ${number(items[at]!)}`)) || cursor < replacements.length } };
}

/** Every open record that holds one of these paths, whatever its rank. */
export function holders(backlog: BacklogSnapshot, paths: string[], except: number | null): { issues: { number: number; path: string }[]; pulls: { number: number; path: string; closes: number[] }[]; unreadPulls: number[]; unreadIssues: number[] } {
  const exact = new Set(paths);
  const hit = (list: string[]): string | undefined => list.find((path) => exact.has(path) || (path.endsWith('/') && paths.some((own) => overlaps(path, own))));
  const out: ReturnType<typeof holders> = { issues: [], pulls: [], unreadPulls: [], unreadIssues: [] };
  for (const { record, facts } of backlog.issues) {
    if (record.state !== 'open' || record.number === except) continue;
    if (!facts) { out.unreadIssues.push(record.number); continue; }
    const path = hit(facts.ownedPaths);
    if (path) out.issues.push({ number: record.number, path });
  }
  for (const pull of backlog.pulls) {
    const { record, files } = pull;
    if (record.state !== 'open') continue;
    if (!files || !files.complete || files.headSha !== record.headSha) out.unreadPulls.push(record.number);
    const path = hit(pathsOf({ kind: 'pull', source: pull }));
    if (path) out.pulls.push({ number: record.number, path, closes: record.closes });
  }
  return out;
}

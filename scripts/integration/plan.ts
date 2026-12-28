/**
 * The plan of an integration: which pull requests, at which commits, in which order, and what each one rests on (#213).
 * Everything about commits is worked out from Git and checked again before use. What GitHub said is kept apart, with its time.
 */
import { AxalError, compileSchema, describe, digestOf, isUtc, parseUtc, toUtc, type Sha256Digest } from '#shared';
import type { Git } from './git.ts';
import type { Owners } from './owners.ts';

export const REPOSITORY = 'AxalNetwork/model';
/** The two jobs of ci.yml. A result under another name is no result. */
export const REQUIRED_CHECKS = ['Check (Node 22.24.0)', 'Check (Node 24.24.0)'] as const;
/** Work of each session is recognised by its branch. */
const SESSIONS: Record<string, string> = { 'pensive-babbage-ekdttz': 'S01', 'loving-ride-v57ejx': 'S02', 'exciting-goodall-3zl0do': 'S03', 'exciting-turing-cxlke1': 'S04', 'friendly-feynman-c92c1m': 'S05', 'stoic-babbage-27pop2': 'S06' };
export const sessionOf = (ref: string): string | null => Object.entries(SESSIONS).find(([k]) => ref.startsWith(`claude/${k}`))?.[1] ?? null;

export type CheckState = 'passed' | 'failed' | 'cancelled' | 'skipped' | 'pending';
export type Check = { name: string; state: CheckState; /** The commit that was tested. */ head: string; /** The commit of `main` that GitHub names with it. It can be the present one, so the time counts too. */ base: string | null; startedAt: string | null };
/** What GitHub said about one pull request. No name of a person is kept: only whether somebody other than the author reviewed this commit. */
export type LivePull = { number: number; title: string; ref: string; base: string; head: string; draft: boolean; issues: number[]; checks: Check[]; reviews: { approved: number; changesRequested: number; ofOlderCommit: number } };
export type Snapshot = { schemaVersion: 'axal.pull-snapshot/1'; repository: string; capturedAt: string; main: string; pulls: LivePull[] };

export type Order = { schemaVersion: 'axal.integration-order/1'; batches: { id: string; title: string; pulls: number[] }[];
  /** Files in which both sides only add lines. Only the owner of the path may say so. */ keepBoth: { path: string; owner: string; stated: string }[];
  /** Commits with a known fault. They are left out with what rests on them, so that the others can be tested. Another commit of the same pull request is joined again. */ heldOut: { pull: number; head: string; why: string }[];
  /** Tests that have to report a pass in the joined tree, whatever else is green. */ requiredTests: string[] };
export type PlannedPull = LivePull & {
  tree: string; session: string | null; parents: number[];
  /** It holds an older commit of these pull requests, so it was not tested with what they are now. */ outdated: number[];
  /** Commits and files that belong to no other open pull request. */ ownCommits: number; ownPaths: string[];
  /** Owners of `ownPaths` other than its own session. */ foreignOwners: string[];
};
export type Plan = { schemaVersion: 'axal.integration-plan/1'; repository: string; capturedAt: string; base: { commit: string; tree: string; /** When `main` got this commit. An older check has not seen it. */ since: string }; batches: Order['batches']; keepBoth: Order['keepBoth']; heldOut: Order['heldOut']; requiredTests: string[]; pulls: PlannedPull[]; digest: Sha256Digest };

// ── Forms ──

const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items: object, maxItems = 500): object => ({ type: 'array', maxItems, items });
const sha = { type: 'string', pattern: '^[0-9a-f]{40}$' }, text = { type: 'string', minLength: 1, maxLength: 300 }, count = { type: 'integer', minimum: 0, maximum: 1e9 }, pullNumber = { type: 'integer', minimum: 1, maximum: 1e9 };
const orNull = (s: object): object => ({ anyOf: [s, { type: 'null' }] });
const path = { type: 'string', pattern: '^(?!/)(?!(?:.*/)?\\.\\.(?:/|$))[^\\u0000-\\u001f\\u2028\\u2029]{1,300}$' };
const live = {
  number: pullNumber, title: text, ref: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$' }, base: text, head: sha, draft: { type: 'boolean' }, issues: list(pullNumber, 50),
  checks: list(closed({ name: text, state: { enum: ['passed', 'failed', 'cancelled', 'skipped', 'pending'] }, head: sha, base: orNull(sha), startedAt: orNull(text) }), 50), reviews: closed({ approved: count, changesRequested: count, ofOlderCommit: count }),
};
const order = {
  batches: list(closed({ id: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' }, title: text, pulls: { ...list(pullNumber), minItems: 1 } as object }), 60),
  keepBoth: list(closed({ path, owner: { type: 'string', pattern: '^S\\d\\d$' }, stated: text }), 100), heldOut: list(closed({ pull: pullNumber, head: sha, why: text }), 100), requiredTests: list(path, 100),
};
const snapshotIssues = compileSchema(closed({ schemaVersion: { const: 'axal.pull-snapshot/1' }, repository: { const: REPOSITORY }, capturedAt: text, main: sha, pulls: list(closed(live)) }));
const orderIssues = compileSchema(closed({ schemaVersion: { const: 'axal.integration-order/1' }, ...order }));
const planIssues = compileSchema(closed({
  schemaVersion: { const: 'axal.integration-plan/1' }, repository: { const: REPOSITORY }, capturedAt: text, base: closed({ commit: sha, tree: sha, since: text }), ...order,
  pulls: list(closed({ ...live, tree: sha, session: orNull({ type: 'string', pattern: '^S\\d\\d$' }), parents: list(pullNumber), outdated: list(pullNumber), ownCommits: count, ownPaths: list(path, 5000), foreignOwners: list(text, 20) })),
  digest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
}));
const form = <T>(issues: ReturnType<typeof compileSchema>, code: string, value: unknown): T => { const found = issues(value); if (found.length) throw new AxalError(code, describe(found)); return value as T; };
export const readOrder = (value: unknown): Order => form<Order>(orderIssues, 'ORDER_INVALID', value);
export function readSnapshot(value: unknown): Snapshot {
  const s = form<Snapshot>(snapshotIssues, 'SNAPSHOT_INVALID', value);
  if (!isUtc(s.capturedAt) || s.pulls.some((p) => p.checks.some((c) => c.startedAt !== null && !isUtc(c.startedAt)))) throw new AxalError('SNAPSHOT_INVALID', 'a time is not a UTC time');
  return s;
}
export function readPlan(value: unknown): Plan {
  const p = form<Plan>(planIssues, 'PLAN_INVALID', value), { digest, ...body } = p;
  if (!isUtc(p.capturedAt) || !isUtc(p.base.since)) throw new AxalError('PLAN_INVALID', 'a time is not a UTC time');
  if (digestOf(body) !== digest) throw new AxalError('PLAN_CHANGED', 'the plan does not match its digest. Build it again, do not edit it');
  return p;
}

// ── Building ──

/** The pull requests that `n` contains, without those that another one of them already brings. */
const nearest = (all: ReadonlySet<number>, of: ReadonlyMap<number, ReadonlySet<number>>): number[] => [...all].filter((b) => ![...all].some((c) => c !== b && of.get(c)!.has(b))).sort((a, b) => a - b);

export function buildPlan(snapshot: Snapshot, order: Order, git: Git, owners: Owners): Plan {
  const live = snapshot.pulls, base = git.commit(snapshot.main);
  if (!base) throw new AxalError('COMMIT_MISSING', 'the commit of main is not here. Fetch it first');
  for (const p of live) if (!git.commit(p.head)) throw new AxalError('COMMIT_MISSING', `the commit of ${p.number} is not here. Fetch it first`);
  // Two pull requests at one commit contain each other. The older number counts as the first.
  const commits = new Map(live.map((p) => [p.number, git.lines('rev-list', p.head, '--not', base)])), sets = new Map([...commits].map(([n, c]) => [n, new Set(c)]));
  const contains = new Map(live.map((a) => [a.number, new Set(live.filter((b) => b !== a && sets.get(a.number)!.has(b.head) && (a.head !== b.head || b.number < a.number)).map((b) => b.number))]));
  /** Commits of each pull request that none of those inside it brings. */
  const first = new Map(live.map((p) => { const inherited = new Set([...contains.get(p.number)!].flatMap((b) => commits.get(b)!)); return [p.number, commits.get(p.number)!.filter((c) => !inherited.has(c))]; }));
  const pulls = live.map((p): PlannedPull => {
    const inside = contains.get(p.number)!, mine = first.get(p.number)!, session = sessionOf(p.ref);
    // A commit that is the own work of another pull request, without its head: the other one moved on afterwards.
    const outdated = live.filter((q) => q.number !== p.number && !inside.has(q.number) && !contains.get(q.number)!.has(p.number) && first.get(q.number)!.some((c) => mine.includes(c)) && q.number < p.number).map((q) => q.number);
    const older = new Set(outdated.flatMap((q) => first.get(q)!)), alone = mine.filter((c) => !older.has(c));
    // Of a merge, only the files that differ from every side: that is what its author wrote.
    const paths = [...new Set(alone.flatMap((c) => git.lines('diff-tree', '-r', '--root', '--no-commit-id', '--name-only', '--no-renames', '-c', c)))].sort();
    return { ...p, tree: git.tree(p.head), session, parents: nearest(inside, contains), outdated, ownCommits: alone.length, ownPaths: paths, foreignOwners: [...new Set(paths.map(owners).filter((o): o is string => o !== null && o !== session))].sort() };
  }).sort((a, b) => a.number - b.number);
  const listed = new Set(order.batches.flatMap((b) => b.pulls)), open = new Set(live.map((p) => p.number)), rest = pulls.map((p) => p.number).filter((n) => !listed.has(n));
  const batches = [...order.batches.map((b) => ({ ...b, pulls: b.pulls.filter((n) => open.has(n)) })), ...(rest.length ? [{ id: 'unplanned', title: 'New since the order was written', pulls: rest }] : [])].filter((b) => b.pulls.length);
  const body = { schemaVersion: 'axal.integration-plan/1' as const, repository: REPOSITORY, capturedAt: snapshot.capturedAt, base: { commit: base, tree: git.tree(base), since: toUtc(Number(git.text('show', '-s', '--format=%ct', base)) * 1000) }, batches, keepBoth: order.keepBoth, heldOut: order.heldOut.filter((h) => live.some((p) => p.number === h.pull && p.head === h.head)), requiredTests: order.requiredTests, pulls };
  return { ...body, digest: digestOf(body) };
}

// ── Checking ──

export type Problem = { code: string; pull: number | null; why: string };
/** What the plan says about itself: every pull request once, no circle, and nothing before what it rests on. */
export function structureProblems(p: Plan): Problem[] {
  const out: Problem[] = [], add = (code: string, pull: number | null, why: string): void => { out.push({ code, pull, why }); };
  const at = new Map(p.pulls.map((x) => [x.number, x])), numbers = p.pulls.map((x) => x.number), sequence = p.batches.flatMap((b) => b.pulls);
  for (const n of new Set(numbers.filter((x, i) => numbers.indexOf(x) !== i))) add('DUPLICATE_PULL', n, 'it is described twice');
  for (const n of new Set(sequence.filter((x, i) => sequence.indexOf(x) !== i))) add('DUPLICATE_PULL', n, 'it is in the order twice');
  for (const x of p.pulls) {
    const same = p.pulls.find((y) => y.number < x.number && y.head === x.head);
    if (same) add('DUPLICATE_HEAD', x.number, `it is the same commit as ${same.number}`);
    if (new Set(x.parents).size !== x.parents.length) add('DUPLICATE_PARENT', x.number, 'it names a parent twice');
    for (const q of x.parents) if (!at.has(q)) add('PARENT_MISSING', x.number, `it rests on ${q}, which is not in the plan`);
    if (!sequence.includes(x.number)) add('NOT_ORDERED', x.number, 'it is in no batch');
  }
  for (const n of new Set(sequence)) if (!at.has(n)) add('PULL_MISSING', n, 'it is in a batch and not described');
  const state = new Map<number, 'open' | 'done'>();
  const visit = (n: number): void => { if (state.get(n) === 'done' || !at.has(n)) return; if (state.get(n) === 'open') { add('PARENT_CYCLE', n, 'it rests on itself through others'); return; } state.set(n, 'open'); at.get(n)!.parents.forEach(visit); state.set(n, 'done'); };
  numbers.forEach(visit);
  for (const x of p.pulls) for (const q of x.parents) if (sequence.includes(x.number) && sequence.indexOf(q) > sequence.indexOf(x.number)) add('ORDER_INVALID', x.number, `${q} has to come before it`);
  return out;
}
/** The pull request into whose branch this one goes, when it rests on that one. */
export function targetOf(p: Plan, x: PlannedPull): number | null {
  const at = new Map(p.pulls.map((y) => [y.number, y])), below = new Set<number>();
  const visit = (n: number): void => { const y = at.get(n); for (const q of y ? [...y.parents, ...y.outdated] : []) if (!below.has(q)) { below.add(q); visit(q); } };
  visit(x.number); below.delete(x.number);
  return p.pulls.find((y) => below.has(y.number) && y.ref === x.base)?.number ?? null;
}
/** Whether Git agrees with the plan. `refs` also compares with the branches that were fetched last. */
export function gitProblems(p: Plan, git: Git, options: { refs: boolean } = { refs: true }): Problem[] {
  const out: Problem[] = [], add = (code: string, pull: number | null, why: string): void => { out.push({ code, pull, why }); };
  if (!git.commit(p.base.commit)) return [{ code: 'COMMIT_MISSING', pull: null, why: 'the commit of main is not here' }];
  if (git.tree(p.base.commit) !== p.base.tree) add('TREE_CHANGED', null, 'the tree of main is another one');
  const main = options.refs ? git.commit('refs/remotes/origin/main') : null;
  if (main && main !== p.base.commit) add('BASE_MOVED', null, 'main has new commits');
  const here = new Set<number>();
  for (const x of p.pulls) {
    if (!git.commit(x.head)) { add('COMMIT_MISSING', x.number, 'its commit is not here'); continue; }
    here.add(x.number);
    if (git.tree(x.head) !== x.tree) add('TREE_CHANGED', x.number, 'its tree is another one');
    if (!git.mergeBase(p.base.commit, x.head)) add('UNRELATED_BRANCH', x.number, 'it shares no history with main');
    if (x.base !== 'main' && targetOf(p, x) === null) add('OTHER_TARGET', x.number, 'it goes neither into main nor into the branch of one it rests on');
    const now = options.refs ? git.commit(`refs/remotes/origin/${x.ref}`) : null;
    if (now && now !== x.head) add('HEAD_MOVED', x.number, 'its branch has another commit now');
  }
  const seen = p.pulls.filter((x) => here.has(x.number)), at = new Map(seen.map((x) => [x.number, x]));
  const inherited = (n: number, found = new Set<number>()): Set<number> => { for (const q of at.get(n)?.parents ?? []) if (!found.has(q)) { found.add(q); inherited(q, found); } return found; };
  for (const x of seen) {
    const declared = inherited(x.number), inside = new Set(git.lines('rev-list', x.head, '--not', p.base.commit));
    for (const q of x.parents) if (at.has(q) && !inside.has(at.get(q)!.head)) add('PARENT_NOT_CONTAINED', x.number, `it does not hold the commit of ${q}`);
    for (const q of seen) if (q !== x && q.head !== x.head && !declared.has(q.number) && inside.has(q.head)) add('PARENT_UNDECLARED', x.number, `it holds ${q.number} and does not say so`);
  }
  // The same change copied into two pull requests has two commit ids and one patch id.
  const patches = new Map<string, number>();
  for (const x of seen) {
    const above = x.parents.filter((q) => at.has(q)).map((q) => at.get(q)!.head);
    for (const id of git.patchIds(x.head, [p.base.commit, ...above])) { const other = patches.get(id); if (other === undefined) patches.set(id, x.number); else if (other !== x.number && !declaredWith(x.number, other)) add('REPEATED_CHANGE', x.number, `it copies a commit of ${other}`); }
  }
  /** An old commit of another pull request that is held as it was is reported as `outdated`, and it is no copy. */
  function declaredWith(n: number, other: number): boolean { return at.get(n)!.outdated.includes(other) || at.get(other)!.outdated.includes(n) || inherited(n).has(other) || at.get(n)!.outdated.some((q) => inherited(q).has(other)); }
  return out;
}
/** What changed on GitHub since the plan was made. */
export function liveProblems(p: Plan, now: Snapshot): Problem[] {
  const out: Problem[] = [], at = new Map(now.pulls.map((x) => [x.number, x]));
  if (now.main !== p.base.commit) out.push({ code: 'BASE_MOVED', pull: null, why: 'main has new commits' });
  for (const x of p.pulls) { const y = at.get(x.number); if (!y) out.push({ code: 'PULL_CLOSED', pull: x.number, why: 'it is no longer open' }); else if (y.head !== x.head) out.push({ code: 'HEAD_MOVED', pull: x.number, why: 'it has another commit now' }); }
  for (const y of now.pulls) if (!p.pulls.some((x) => x.number === y.number)) out.push({ code: 'PULL_NEW', pull: y.number, why: 'it was opened since' });
  return out;
}

// ── Readiness ──

/** The state of one required check for exactly this commit on exactly this `main`. */
export function checkProblem(p: Pick<LivePull, 'head' | 'checks'>, name: string, main: Plan['base']): string | null {
  const runs = p.checks.filter((c) => c.name === name);
  if (!runs.length) return 'CHECK_MISSING';
  const current = runs.filter((c) => c.head === p.head);
  if (!current.length || current.every((c) => (c.base !== null && c.base !== main.commit) || c.startedAt === null || parseUtc(c.startedAt) < parseUtc(main.since))) return 'CHECK_STALE';
  // The worst of several results counts. A skipped or cancelled check has shown nothing.
  const worst = (['failed', 'cancelled', 'skipped', 'pending'] as const).find((s) => current.some((c) => c.state === s));
  return worst ? `CHECK_${worst.toUpperCase()}` : null;
}
export type Rehearsed = { planDigest: string; /** Result of each pull request in the joined tree. */ pulls: ReadonlyMap<number, string>; /** All steps passed on both versions. */ green: boolean };
export type Readiness = { number: number; state: 'ready_to_merge' | 'ready_for_review' | 'blocked'; reasons: string[] };
/** `ready_to_merge` needs an approval by somebody else than the author. This program can see one and never gives one. */
export function readiness(p: Plan, rehearsed: Rehearsed | null): Readiness[] {
  const own = rehearsed?.planDigest === p.digest ? rehearsed : null;
  return p.batches.flatMap((b) => b.pulls).map((n) => {
    const x = p.pulls.find((y) => y.number === n)!, reasons: string[] = [];
    for (const q of x.parents) reasons.push(`NEEDS_${q}`);
    for (const q of x.outdated) reasons.push(`HOLDS_OLD_${q}`);
    reasons.push(...new Set(REQUIRED_CHECKS.map((c) => checkProblem(x, c, p.base)).filter((c): c is string => c !== null)));
    const joined = own?.pulls.get(n);
    if (!own || !joined || joined === 'waiting') reasons.push('NOT_REHEARSED'); else if (joined !== 'merged' && joined !== 'contained') reasons.push(`REHEARSAL_${joined.toUpperCase()}`); else if (!own.green) reasons.push('REHEARSAL_NOT_GREEN');
    if (x.reviews.changesRequested) reasons.push('CHANGES_REQUESTED');
    const blocked = reasons.length > 0;
    // Merged now, it would only change the branch of another pull request.
    if (x.base !== 'main') reasons.push(`GOES_INTO_${targetOf(p, x) ?? x.base}`);
    if (x.draft) reasons.push('DRAFT');
    if (!x.reviews.approved) reasons.push(x.reviews.ofOlderCommit ? 'REVIEW_OF_OLDER_COMMIT' : 'NO_INDEPENDENT_REVIEW');
    // A review can start while a parent is open, and while CI has no result for the present main if this commit passed the same
    // steps in the joined tree. Everything else first has to be repaired or tested. Nothing of this makes it ready to merge.
    const tested = own?.green === true && (joined === 'merged' || joined === 'contained');
    const waits = reasons.filter((r) => /^NEEDS_/.test(r) || (tested && /^CHECK_(?:STALE|PENDING|MISSING)$/.test(r))).length;
    return { number: n, state: !reasons.length ? 'ready_to_merge' : !blocked || waits === reasons.filter((r) => !/^(?:DRAFT|GOES_INTO|NO_IND|REVIEW_OF)/.test(r)).length ? 'ready_for_review' : 'blocked', reasons };
  });
}
export const ageMs = (at: string, nowMs: number): number => nowMs - (parseUtc(at) ?? 0);

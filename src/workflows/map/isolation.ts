/**
 * Whether the statements of a route stay with one person, project or sponsor (#27), and what of a workflow is built,
 * planned or only known at run time. It reads a trace, so it says what the source shows and never that access is safe.
 *
 * The case to look for: a route checks one project, and then changes a row that is chosen by its own key alone. If
 * nothing ties that row to the checked project, a member of one project can reach a row of another.
 */
import type { Graph } from '../../graph/index.ts';
import type { SourceRef } from '../../mirror/index.ts';
import type { CheckedClaim } from './claims.ts';
import type { AuthorityBasis, Effect, Guard, WorkflowTrace } from './contract.ts';

export type Holder = 'person' | 'project' | 'sponsor' | 'party';
const HOLDERS: [Holder, RegExp][] = [
  ['sponsor', /sponsor/], ['person', /^(?:user_id|uid_user|owner_id|member_id|created_by|.*_user_id)$/], ['project', /^(?:project_id|venture_id|company_id|org_id|team_id|room_id)$/], ['party', /(?:^|_)(?:founder|advisor|partner|investor)_id$/],
];
/** `updated_by_user_id`, `actor_id`: who did something to the row, which is no sign of whose it is. */
export const ACTOR = /^(?!(?:created|owned|submitted|requested|uploaded|added)_by)(?:.*_by(?:_user)?(?:_id)?|(?:.*_)?(?:actor|admin|operator)(?:_user)?(?:_id)?)$/;
export const holderOf = (column: string): Holder | null => ACTOR.test(column.toLowerCase()) ? null : HOLDERS.find(([, pattern]) => pattern.test(column.toLowerCase()))?.[0] ?? null;

/**
 * `tied`: the statement names a column that holds the row to somebody. `checked-elsewhere`: a check comes before it, and the row is
 * chosen without such a column, so the tie between the two is not shown. `role-only`: the only check is of a role, as on an admin
 * route, so everybody with that role reaches every row. `not-tied`: neither was found. `no-holder`: the table has
 * no such column. `unknown`: the table, its columns or part of the statement are not known.
 */
export type Tie = 'tied' | 'checked-elsewhere' | 'role-only' | 'not-tied' | 'no-holder' | 'unknown';
export interface IsolationRow {
  effect: string; op: Effect['op']; table: string | null; tie: Tie;
  /** Columns that hold the row to somebody and are used, and those that the table has and the statement does not use. */
  by: string[]; unused: string[];
  /** For a table with no holder: tables that it points to and that have one. */
  through: string[];
  /** A change of a table that the route also reads. The row may have been checked when it was read. Without it, nothing suggests that. */
  readFirst: boolean;
  /** Checks that every request meets before the first write. */
  checks: { guard: string; basis: AuthorityBasis[] }[];
  /** What a reader has to settle. */
  question: string | null;
  ref: SourceRef;
}
export interface Isolation { route: string; rows: IsolationRow[]; /** Rows to read first: writes, then the least tied. */ review: string[] }

export const firm = (guard: Guard): boolean => guard.kind === 'authorization' && guard.basis.length > 0 && !guard.conditional && !guard.avoidable && (guard.reaches === 'answered' || guard.stops === true);
const TENANT: AuthorityBasis[] = ['project', 'person', 'sponsor'];

/** A token is held by one person, whoever that is. One that marks a page, a form or a device is no secret of that kind. */
export const TOKEN = /^(?!(?:.*_)?(?:page|sync|csrf|device|cursor|next|continuation)_token)(?:.*_)?token(?:_hash)?$/;
const known = new WeakMap<Graph, Map<string, Set<string>>>();
/** Every table of the commit with its columns. */
export function tableColumns(graph: Graph): Map<string, Set<string>> {
  const kept = known.get(graph);
  if (kept) return kept;
  const columns = new Map<string, Set<string>>();
  for (const node of graph.symbols('column')) { const [table, column] = [node.qualifiedName.slice(0, node.qualifiedName.lastIndexOf('.')).toLowerCase(), node.name.toLowerCase()]; (columns.get(table) ?? columns.set(table, new Set()).get(table)!).add(column); }
  known.set(graph, columns);
  return columns;
}

export function isolationOf(trace: WorkflowTrace, graph: Graph): Isolation {
  const columns = tableColumns(graph);
  const read = new Set(trace.effects.filter((effect) => effect.op === 'select').map((effect) => effect.target));
  const checks = trace.guards.filter((guard) => firm(guard) && guard.beforeFirstWrite !== false && guard.basis.some((item) => TENANT.includes(item.kind))).map((guard) => ({ guard: guard.id, basis: [...new Set(guard.basis.map((item) => item.kind))].sort() }));
  const role = trace.guards.find((guard) => firm(guard) && guard.beforeFirstWrite !== false && guard.basis.some((item) => item.kind === 'role'));
  const rows = trace.effects.filter((effect) => effect.phase === 'handler' && ['select', 'insert', 'update', 'delete'].includes(effect.op)).map((effect): IsolationRow => {
    const has = effect.target === null ? undefined : columns.get(effect.target);
    const holders = [...(has ?? [])].filter((column) => holderOf(column)).sort();
    const used = effect.op === 'insert' ? effect.set : effect.where;
    const by = used.map((column) => column.toLowerCase()).filter((column) => holderOf(column) !== null || (effect.op !== 'insert' && TOKEN.test(column)));
    const through = holders.length || effect.target === null ? [] : [...new Set(graph.tableKeys(effect.target).results.filter((edge) => edge.kind === 'foreign-key' && edge.from === `table:${effect.target}` && edge.to).map((edge) => edge.to!.replace(/^table:/, '')).filter((table) => [...(columns.get(table) ?? [])].some((column) => holderOf(column))))].sort();
    const tie: Tie = by.length ? 'tied' : effect.target === null || !has || effect.partial ? 'unknown' : !holders.length ? 'no-holder' : checks.length ? 'checked-elsewhere' : role ? 'role-only' : 'not-tied';
    const row = `${effect.target ?? 'a computed table'}`;
    const question = {
      tied: null, unknown: `which rows of ${row} it reaches`, 'no-holder': through.length ? `whether the ${row} row belongs to a ${through.join(' or ')} row that was checked` : null,
      'checked-elsewhere': effect.op === 'insert' ? `whom the new ${row} row belongs to; ${holders.join(', ')} is not set` : `whether the ${row} row belongs to what was checked; it is chosen by ${effect.where.join(', ') || 'nothing'}, without ${holders.join(', ')}`,
      'role-only': `whether everybody with the role ${[...new Set(role?.basis.filter((item) => item.kind === 'role').map((item) => item.detail))].join(' or ')} may reach every ${row} row`,
      'not-tied': `who may reach this ${row} row; no check of a person, project or sponsor was found before it`,
    }[tie];
    const readFirst = ['update', 'delete'].includes(effect.op) && read.has(effect.target);
    return { readFirst, effect: effect.id, op: effect.op, table: effect.target, tie, by: [...new Set(by)].sort(), unused: holders.filter((column) => !by.includes(column)), through, checks, question, ref: effect.ref };
  });
  const weight = (row: IsolationRow): number => (row.op === 'select' ? 10 : 0) + (row.readFirst ? 5 : 0) + ['not-tied', 'checked-elsewhere', 'unknown', 'role-only', 'no-holder', 'tied'].indexOf(row.tie);
  return { route: `${trace.entry.method} ${trace.entry.path}`, rows, review: rows.filter((row) => row.question !== null).sort((a, b) => weight(a) - weight(b)).map((row) => row.effect) };
}

export interface Standing {
  route: string; commit: string;
  /** What the source of this commit does. */
  implemented: { fact: string; ref: SourceRef }[];
  /** What a document says and no source of this commit has. It never becomes `implemented`. */
  planned: { fact: string; document: string }[];
  /** What source cannot tell. An entry is a question, and not a doubt about the code. */
  unknownAtRuntime: { question: string; ref: SourceRef | null }[];
}
/** Built, planned and not known, side by side. `claims` are rows of planning documents that were compared with this commit. */
export function standingOf(trace: WorkflowTrace, isolation: Isolation, claims: readonly CheckedClaim[] = []): Standing {
  const route = `${trace.entry.method} ${trace.entry.path}`;
  const implemented: Standing['implemented'] = [
    ...trace.guards.filter((guard) => ['authentication', 'authorization', 'plan'].includes(guard.kind)).map((guard) => ({ fact: `${guard.kind}: refuses with ${guard.status}${guard.basis.length ? `, compares ${[...new Set(guard.basis.map((item) => item.kind))].join(', ')}` : guard.kind === 'authorization' ? ', and what it compares was not found' : ''}${guard.conditional ? ', on some ways only' : ''}`, ref: guard.ref })),
    ...isolation.rows.filter((row) => row.op !== 'select').map((row) => ({ fact: `${row.op} ${row.table ?? 'a computed table'}: ${row.tie}${row.by.length ? ` by ${row.by.join(', ')}` : ''}`, ref: row.ref })),
  ];
  const plain = (path: string): string => path.replace(/:[\w]+/g, ':').replace(/\/$/, '');
  const planned = claims.flatMap(({ claim, verdict, missingRequests }) => {
    const named = claim.requests.some((request) => request.method === trace.entry.method && plain(request.path) === plain(trace.route.path));
    if (!named) return [];
    return [...(verdict === 'planned' || verdict === 'not-served' ? [{ fact: `the page "${claim.name}" is not served`, document: claim.document }] : []), ...missingRequests.map((request) => ({ fact: `${request} does not exist`, document: claim.document }))];
  });
  const flags = trace.guards.flatMap((guard) => guard.basis.filter((item) => item.kind === 'feature-flag').map((item) => ({ question: `whether ${item.detail} is on where this runs`, ref: item.ref })));
  const unknownAtRuntime: Standing['unknownAtRuntime'] = [
    { question: 'whether this commit is deployed, and whether its migrations were applied', ref: null }, ...flags,
    ...isolation.review.map((id) => isolation.rows.find((row) => row.effect === id)!).map((row) => ({ question: row.question!, ref: row.ref })),
    ...trace.unknowns.map((item) => ({ question: `${item.what} (${item.count})`, ref: item.examples[0] ?? null })),
  ];
  return { route, commit: trace.commit, implemented, planned, unknownAtRuntime: [...new Map(unknownAtRuntime.map((item) => [`${item.question} ${item.ref?.startByte ?? ''} ${item.ref?.path ?? ''}`, item])).values()] };
}

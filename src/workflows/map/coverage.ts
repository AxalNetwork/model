/**
 * What is known about every route that StudioOS configures to ship: the page that uses it, who may ask, what it
 * writes, and what could not be read (#27, #28).
 *
 * It is a register of evidence, one row for each route, and never a statement that a route works or is safe. "Not
 * shown" means that this reader found no check, and does not mean that there is none. A route that ships at this
 * commit is not proven to be live, and a document that plans a feature is no evidence for it.
 */
import { AxalError } from '#shared';
import type { EndpointView, Graph, GraphEdge, SymbolNode } from '../../graph/index.ts';
import type { SourceRef } from '../../mirror/index.ts';
import type { Access, AuthorityBasis, Guard, Idempotency, WorkflowTrace } from './contract.ts';
import { DOMAINS, domainOf, type Domain } from './domains.ts';
import { loaderFor, traceWorkflow, type BlobReader } from './trace.ts';
import { refusesAll } from './verify.ts';

export const COVERAGE_SCHEMA = 'axal.route-coverage/1' as const;

/**
 * `page`: a page of the browser app leads to it. `browser`: the browser app has the call, and no page was found that
 * uses it. `no-browser-caller`: another service, a person's script or nobody. `switched`: every request first meets a
 * switch that can turn it off. `not-built`: every request is answered 501. `retired`: every request is answered 410.
 */
export const BUILD_STATES = ['page', 'browser', 'no-browser-caller', 'switched', 'not-built', 'retired'] as const;
export type BuildState = (typeof BUILD_STATES)[number];

export interface RouteRow {
  method: string;
  path: string;
  domain: Domain;
  status: WorkflowTrace['route']['status'];
  ref: SourceRef;
  state: BuildState;
  /** The refusal that decided `switched`, `not-built` or `retired`. */
  by: { status: number; code: string | null; condition: string | null; ref: SourceRef } | null;
  callers: number;
  /** Path patterns of the pages that lead to it. */
  pages: string[];
  /** As in the trace, except that a refusal behind a `catch` which always ends the request counts as `shown`: nobody passes it, though the status is not certain. */
  authentication: Access['authentication'];
  authorization: Access['authorization'];
  basis: AuthorityBasis[];
  /** Some refusal, though perhaps in one branch only, compares who asks: a role, a person, a project or a sponsor. */
  compared: boolean;
  /** Roles that the route names when it calls a check. The check can let others pass too. */
  allows: string[];
  /** Roles that a refusal of this route tests by name. A role that is named here is not proven to be allowed. */
  roles: string[];
  limits: string[];
  reads: string[];
  writes: string[];
  bindings: string[];
  hosts: string[];
  notifies: boolean;
  replay: Idempotency['status'] | 'no-write';
  tests: number;
  /** What was not followed. Each of them could change the row. */
  unknowns: string[];
}
export interface RouteFailure { method: string; path: string; code: string }
export interface RouteCoverage { schemaVersion: typeof COVERAGE_SCHEMA; repository: string; commit: string; graphDigest: string; app: string; /** Which parts these are, of how many. */ parts: number[]; of: number; rows: RouteRow[]; failed: RouteFailure[] }

const SWITCH = /\b\w*(?:Enabled|SwitchedOn)\s*\(|\benv\.[A-Z][A-Z0-9_]*(?:ENABLED|_FLAG)\b/;
const SWITCH_CODE = /(?:^|_)(?:disabled|not_enabled|not_switched_on|not_built|not_wired|not_implemented)$/;
/** A setting of one company, project or model is a permission of theirs, and no switch of the platform. */
const OWN = /company|project|binding|model|provider/i;
function stateOf(trace: WorkflowTrace, pages: string[]): Pick<RouteRow, 'state' | 'by'> {
  const by = (guard: Guard): RouteRow['by'] => ({ status: guard.status, code: guard.code, condition: guard.condition, ref: guard.ref });
  const flat = trace.guards.find((guard) => refusesAll(guard) && (guard.status === 501 || guard.status === 410));
  if (flat) return { state: flat.status === 501 ? 'not-built' : 'retired', by: by(flat) };
  const gate = trace.guards.find((guard) => guard.reaches === 'answered' && !guard.conditional && [403, 404, 501, 503].includes(guard.status) && !OWN.test(`${guard.condition ?? ''} ${guard.code ?? ''}`) && (SWITCH.test(guard.condition ?? '') || SWITCH_CODE.test(guard.code ?? '')));
  if (gate) return { state: 'switched', by: by(gate) };
  return { state: pages.length ? 'page' : trace.frontend.length ? 'browser' : 'no-browser-caller', by: null };
}

/** Which pages lead to a function of the browser app. It climbs from the function to whoever uses it, and stops at a page. */
export class PageFinder {
  private readonly pages = new Map<string, Set<string>>();
  private readonly known = new Map<string, string[]>();
  private readonly users: (symbol: string) => GraphEdge[];
  constructor(graph: Graph, users: (symbol: string) => GraphEdge[]) {
    this.users = users;
    for (const view of graph.pages(undefined, 100_000).results) for (const edge of view.renders) if (edge.to) this.pages.set(edge.to, (this.pages.get(edge.to) ?? new Set()).add(view.path));
  }
  of(symbol: string): string[] {
    const known = this.known.get(symbol);
    if (known) return known;
    const found = new Set<string>();
    const seen = new Set([symbol]);
    let level = [symbol];
    for (let depth = 0; depth < 12 && level.length && seen.size < 2_000; depth += 1) {
      const next: string[] = [];
      for (const id of level) {
        const here = this.pages.get(id);
        if (here) { for (const path of here) found.add(path); continue; }
        for (const { from } of this.users(id)) if (!seen.has(from)) { seen.add(from); next.push(from); }
      }
      level = next;
    }
    const list = [...found].sort();
    this.known.set(symbol, list);
    return list;
  }
}

const names = (values: (string | null)[]): string[] => [...new Set(values.map((value) => value ?? '(computed)'))].sort();
export function rowOf(trace: WorkflowTrace, pages: string[]): RouteRow {
  const of = (kind: string): string[] => names(trace.effects.filter((effect) => effect.phase === 'handler' && effect.kind === kind).map((effect) => effect.target));
  const roles = trace.guards.flatMap((guard) => (guard.kind === 'authorization' ? guard.basis : [])).filter((item) => item.kind === 'role').flatMap((item) => item.detail.split(', '));
  const allowed = trace.guards.filter((guard) => guard.reaches !== 'assumed' && (guard.kind === 'authorization' || guard.kind === 'plan'));
  // Such a refusal says nothing when an earlier answer can come before it.
  const early = trace.access.limits.some((limit) => /^\d+ early answer/.test(limit));
  const ended = trace.guards.filter((guard) => guard.stops && !guard.conditional && !early && guard.phase === 'handler');
  const basis = trace.access.basis.length ? trace.access.basis : [...new Set(ended.filter((guard) => guard.kind === 'authorization').flatMap((guard) => guard.basis.map((item) => item.kind)))].filter((kind) => kind !== 'feature-flag' && kind !== 'support-session').sort();
  // Middleware keeps its own books for every request. Only what the handler does belongs to the route.
  const writes = names(trace.effects.filter((effect) => effect.phase === 'handler' && (effect.kind === 'write' || effect.kind === 'notification')).map((effect) => effect.target));
  return {
    method: trace.entry.method, path: trace.entry.path, domain: domainOf(trace.entry.path), status: trace.route.status, ref: trace.route.ref, ...stateOf(trace, pages),
    callers: trace.frontend.filter((item) => item.distance === 0).length, pages,
    authentication: ended.some((guard) => guard.kind === 'authentication') ? 'shown' : trace.access.authentication, authorization: trace.access.authorization, basis, compared: allowed.some((guard) => guard.basis.some((item) => item.kind !== 'feature-flag' && item.kind !== 'support-session')), allows: names(allowed.flatMap((guard) => guard.allows ?? [])), roles: names(roles.filter(Boolean)), limits: trace.access.limits,
    reads: of('read'), writes, bindings: of('binding'), hosts: of('external'), notifies: trace.effects.some((effect) => effect.kind === 'notification'),
    replay: writes.length ? trace.idempotency.status : 'no-write', tests: trace.tests.length, unknowns: trace.unknowns.map((item) => item.what),
  };
}

export interface CoverOptions { graph: Graph; source: BlobReader; /** The router that the Worker serves. */ app: string; prefix?: string; /** Part `of` parts, for several processes at once. */ part?: number; of?: number; onRoute?: (done: number, all: number) => void }
export async function coverRoutes({ graph, source, app, prefix = '/', part = 0, of = 1, onRoute }: CoverOptions): Promise<RouteCoverage> {
  const { repository, commit, digest } = graph.info();
  const listed = graph.endpoints(prefix, 1_000_000);
  // The first registration of a method and path answers. Middleware and catch-alls are not places to go to.
  const mine = new Map<string, EndpointView>();
  for (const entry of listed.results) if (entry.app === app && !mine.has(`${entry.method} ${entry.path}`)) mine.set(`${entry.method} ${entry.path}`, entry);
  if (!mine.size) throw new AxalError('COVERAGE_APP_UNKNOWN', `${app} has no route at this commit`);
  const users = loaderFor(graph, source);
  const finder = new PageFinder(graph, (symbol) => users.users(symbol));
  const rows: RouteRow[] = [];
  const failed: RouteFailure[] = [];
  for (const [index, entry] of [...mine.values()].entries()) {
    if (index % of !== part) continue;
    onRoute?.(rows.length + failed.length, Math.ceil((mine.size - part) / of));
    const { method, path } = entry;
    if (method === '?' || path.includes('*')) { failed.push({ method, path, code: method === '?' ? 'METHOD_COMPUTED' : 'PATH_CATCH_ALL' }); continue; }
    try {
      const trace = await traceWorkflow({ method, path }, { graph, source });
      rows.push(rowOf(trace, names(trace.frontend.filter((item) => item.distance === 0).flatMap((item) => finder.of(item.symbol)))));
    } catch (error) {
      if (!(error instanceof AxalError)) throw error;
      failed.push({ method, path, code: error.code });
    }
  }
  return { schemaVersion: COVERAGE_SCHEMA, parts: [part], of, repository, commit, graphDigest: digest, app, rows, failed };
}

/** Puts the parts of one run together. Parts of another commit, graph or router are refused. */
export function joinCoverage(parts: readonly RouteCoverage[]): RouteCoverage {
  const [first] = parts;
  if (!first) throw new AxalError('COVERAGE_EMPTY', 'no part was given');
  const same = (part: RouteCoverage): boolean => part.schemaVersion === COVERAGE_SCHEMA && (['repository', 'commit', 'graphDigest', 'app', 'of'] as const).every((key) => part[key] === first[key]);
  if (!parts.every(same)) throw new AxalError('COVERAGE_MIXED', 'the parts come from different commits, graphs or routers');
  const held = parts.flatMap((part) => part.parts).sort((a, b) => a - b);
  if (held.length !== first.of || held.some((part, i) => part !== i)) throw new AxalError('COVERAGE_INCOMPLETE', `parts ${held.join(', ')} of ${first.of}`);
  const order = (a: { method: string; path: string }, b: { method: string; path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.method < b.method ? -1 : a.method > b.method ? 1 : 0);
  const rows = parts.flatMap((part) => part.rows).sort(order);
  if (new Set(rows.map((row) => `${row.method} ${row.path}`)).size !== rows.length) throw new AxalError('COVERAGE_MIXED', 'two parts hold the same route');
  return { ...first, parts: held, rows, failed: parts.flatMap((part) => part.failed).sort(order) };
}

export interface DomainSummary {
  domain: Domain; routes: number; states: Record<BuildState, number>; changing: number;
  /** Of the routes that are not `GET`: whether something compares who asks for every request, for some, or nowhere. */
  permission: { every: number; some: number; none: number };
  /** Of the routes that are not `GET`. */
  signIn: Record<Access['authentication'], number>;
  roles: Record<string, number>; tables: number; untested: number; withoutReplayKey: number;
}
export interface CoverageSummary {
  routes: number; failed: Record<string, number>; states: Record<BuildState, number>;
  /** What nearly every route shares, as middleware from a package. It is said once and not held against each row. */
  shared: string[];
  /** Routes with no unknown beyond the shared ones. */
  complete: number; domains: DomainSummary[];
  /** How many routes each reason for doubt touches, most first. */
  unknowns: { what: string; routes: number }[];
  /** Routes that change something and show neither a sign-in nor a comparison. Many are open on purpose, such as sign-up. */
  open: RouteRow[];
  /** Routes that change something for anybody who is signed in, as far as it is shown. */
  anyone: RouteRow[];
}
const changes = (row: RouteRow): boolean => !['GET', 'HEAD', 'OPTIONS'].includes(row.method);
const tally = <K extends string>(keys: readonly K[]): Record<K, number> => Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
export function summarizeCoverage({ rows, failed }: RouteCoverage): CoverageSummary {
  const states = tally(BUILD_STATES);
  const unknowns = new Map<string, number>();
  for (const row of rows) { states[row.state] += 1; for (const what of row.unknowns) unknowns.set(what, (unknowns.get(what) ?? 0) + 1); }
  const shared = [...unknowns].filter(([, routes]) => routes >= rows.length * 0.95).map(([what]) => what).sort();
  const domains = DOMAINS.map((domain): DomainSummary => {
    const own = rows.filter((row) => row.domain === domain);
    const changing = own.filter(changes);
    const out: DomainSummary = { domain, routes: own.length, states: tally(BUILD_STATES), changing: changing.length, permission: { every: 0, some: 0, none: 0 }, signIn: tally(['shown', 'partial', 'not-shown']), roles: {}, tables: new Set(own.flatMap((row) => [...row.reads, ...row.writes])).size, untested: own.filter((row) => !row.tests).length, withoutReplayKey: changing.filter((row) => row.replay === 'none-found' || row.replay === 'internal').length };
    for (const row of own) { out.states[row.state] += 1; for (const role of row.allows) out.roles[role] = (out.roles[role] ?? 0) + 1; }
    for (const row of changing) { out.permission[row.basis.length ? 'every' : row.compared ? 'some' : 'none'] += 1; out.signIn[row.authentication] += 1; }
    return out;
  }).filter((entry) => entry.routes);
  const why: Record<string, number> = {};
  for (const { code } of failed) why[code] = (why[code] ?? 0) + 1;
  return {
    routes: rows.length, failed: why, states, shared, complete: rows.filter((row) => row.unknowns.every((what) => shared.includes(what))).length, domains,
    unknowns: [...unknowns].map(([what, routes]) => ({ what, routes })).sort((a, b) => b.routes - a.routes || (a.what < b.what ? -1 : 1)),
    open: rows.filter((row) => changes(row) && row.authentication !== 'shown' && !row.compared),
    anyone: rows.filter((row) => changes(row) && row.authentication === 'shown' && !row.compared),
  };
}

/** The parts of the platform that are not routes: what is configured, and which tables have code. */
export interface PlatformSurface {
  /** Files that configure a Worker, with their bindings. The status is what the configuration says, and no proof that it is live. */
  workers: { config: string; status: SymbolNode['status']; bindings: number }[];
  tables: { declared: number; used: number; /** No code that ships reads or writes them. Older, planned, or reached by SQL whose table is computed. */ withoutCode: string[]; /** Named by code, and declared by no migration that ships. */ undeclared: string[]; /** Of those, the ones that another file creates, such as an archived schema. */ elsewhere: number };
  pages: number; tools: number;
  /** Switches in the Worker's configuration, and whether code that ships reads them. */
  switches: { name: string; config: string; readBy: number }[];
}
export function platformSurface(graph: Graph): PlatformSurface {
  const ships = (node: SymbolNode): boolean => ['production', 'staged', 'preview'].includes(node.status);
  const bindings = graph.symbols('binding');
  const configs = new Map<string, PlatformSurface['workers'][number]>();
  for (const node of bindings) { const known = configs.get(node.ref.path) ?? { config: node.ref.path, status: node.status, bindings: 0 }; known.bindings += 1; configs.set(node.ref.path, known); }
  const tables = graph.symbols('table');
  const declared = new Set(tables.filter((node) => node.status === 'production').map((node) => node.name.toLowerCase()));
  const anywhere = new Set(tables.map((node) => node.name.toLowerCase()));
  const used = new Set(graph.tablesInCode());
  const switches = bindings.filter((node) => ships(node) && /(?:_ENABLED|_FLAG)$|^\w+_FLAG_/.test(node.name) && !node.qualifiedName.includes('.'));
  return {
    workers: [...configs.values()].sort((a, b) => (a.config < b.config ? -1 : 1)),
    tables: { declared: declared.size, used: used.size, withoutCode: [...declared].filter((name) => !used.has(name)).sort(), undeclared: [...used].filter((name) => !declared.has(name)).sort(), elsewhere: [...used].filter((name) => !declared.has(name) && anywhere.has(name)).length },
    pages: graph.symbols('page').length, tools: graph.symbols('tool').length,
    switches: switches.map((node) => ({ name: node.name, config: node.ref.path, readBy: graph.references(node.id).results.filter((edge) => edge.kind === 'uses-binding').length })),
  };
}

export interface CoverageReport { summary: CoverageSummary; surface: PlatformSurface; requests: GraphEdge[] }
const at = (ref: SourceRef): string => `\`${ref.path}:${ref.startLine}\``;
/** The report that a person reads. Every number is a count of what the source shows at one commit. */
/** `lists` names the routes for which no check was found. Leave it out of anything that is published: a reader could take a gap of this reading for a hole in the product. */
export function renderCoverage({ repository, commit, graphDigest, app, rows }: RouteCoverage, { summary, surface, requests }: CoverageReport, { lists = false }: { lists?: boolean } = {}): string {
  const table = (head: string[], body: (string | number)[][]): string => [`| ${head.join(' | ')} |`, `| ${head.map((_, i) => (i ? '---:' : '---')).join(' | ')} |`, ...body.map((row) => `| ${row.join(' | ')} |`)].join('\n');
  const state = (name: BuildState): RouteRow[] => rows.filter((row) => row.state === name);
  const listed = (list: RouteRow[]): string => list.map((row) => `- \`${row.method} ${row.path}\`${row.by?.code ? `, \`${row.by.code}\`` : ''}, ${at(row.by?.ref ?? row.ref)}`).join('\n') || '- none';
  const perPart = (list: RouteRow[]): [string, number][] => [...Map.groupBy(list, (row) => row.domain)].map(([domain, some]): [string, number] => [domain, some.length]).sort((a, b) => b[1] - a[1]);
  return [
    `Source: \`${repository}\` at \`${commit}\`, graph \`${graphDigest}\`, router \`${app}\`.`,
    '',
    `**${summary.routes} routes were read. ${summary.complete} of them have no unknown beyond what every route shares.**${Object.entries(summary.failed).map(([code, n]) => ` ${n} could not be read (\`${code}\`).`).join('')}`,
    '',
    `Every route shares: ${summary.shared.map((what) => `*${what}*`).join('; ') || 'nothing'}.`,
    '',
    '## By part of the platform', '',
    table(['Part', 'Routes', 'From a page', 'Browser, no page found', 'No browser caller', 'Behind a switch', 'Not built', 'Retired', 'Tables'], summary.domains.map((d) => [d.domain, d.routes, ...BUILD_STATES.map((name) => d.states[name]), d.tables])),
    '',
    '## Routes that change something: who may ask?', '',
    'Every method but `GET`. "Compared" means that a refusal tests a role, a person, a project or a sponsor. It does not mean that the test is right.', '',
    table(['Part', 'Routes', 'Sign-in for every request', 'for some', 'not found', 'Compared for every request', 'for some', 'not found', 'No replay key found'], summary.domains.map((d) => [d.domain, d.changing, d.signIn.shown, d.signIn.partial, d.signIn['not-shown'], d.permission.every, d.permission.some, d.permission.none, d.withoutReplayKey])),
    '',
    '## Roles that routes name', '', 'From calls such as `requireRole(c, \'founder\')`. Most routes ask for a sign-in and then compare the record, so they name no role.', '',
    table(['Part', ...ROLES], summary.domains.map((d) => [d.domain, ...ROLES.map((role) => d.roles[role] ?? 0)])),
    '',
    '## Answered as not built or retired', '', listed([...state('not-built'), ...state('retired')]),
    '',
    '## Behind a switch', '', table(['Switch', 'Routes'], [...Map.groupBy(state('switched'), (row) => row.by?.code ?? row.by?.condition ?? '?')].map(([code, list]) => [`\`${code}\``, list.length] as [string, number]).sort((a, b) => b[1] - a[1])),
    '',
    `## Routes that change something, with neither a sign-in for every request nor a comparison (${summary.open.length})`, '', 'This is a number for further reading, and no count of faults. Webhooks, sign-up and public forms belong here.', '', lists ? listed(summary.open) : table(['Part', 'Routes'], perPart(summary.open)),
    '',
    `## Routes that change something for anybody who is signed in, as far as is shown (${summary.anyone.length})`, '', 'Many of these change only the account of the person who asks. By part:', '',
    table(['Part', 'Routes'], perPart(summary.anyone)),
    '',
    `## Requests of the browser app that reach no known route (${requests.length})`, '', requests.map((edge) => `- \`${edge.label}\`, ${at(edge.ref)}: ${edge.reason}`).join('\n') || '- none',
    '',
    '## Why a row is not complete', '', table(['Reason', 'Routes'], summary.unknowns.slice(0, 25).map(({ what, routes }) => [what, routes])),
    '',
    '## Beside the routes', '',
    `- ${surface.pages} pages and ${surface.tools} agent tools.`,
    `- ${surface.tables.declared} tables are declared by migrations that ship. Code that ships names ${surface.tables.used}. ${surface.tables.withoutCode.length} declared tables have no code; some of them are only steps of a migration. ${surface.tables.undeclared.length} named tables are not created by those migrations, and ${surface.tables.elsewhere} of these are created by another file, such as an archived schema.`,
    ...surface.workers.map((worker) => `- \`${worker.config}\`: ${worker.bindings} bindings, ${worker.status}.`),
    ...surface.switches.map((item) => `- Switch \`${item.name}\` in \`${item.config}\`: ${item.readBy ? `read in ${item.readBy} place(s)` : 'no direct read was found; code can build its name'}.`),
  ].join('\n');
}
const ROLES = ['founder', 'investor', 'partner', 'advisor', 'admin'] as const;

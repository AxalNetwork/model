/**
 * One request from the page to the tests (#135): React action, API client, Hono route, server guards, D1 statement,
 * the column that holds the row to one tenant, and the tests.
 *
 * It joins what `traceWorkflow` and `rowTies` read and answers five fixed questions. Each link names its kind and one
 * place in one commit. A question is `shown` only when nothing that was left unread could change its answer; else it is
 * `partial`, and `next` says what to read. All work is bounded, and a limit that was reached is part of the answer.
 */
import { AxalError, digestOf, type Clock } from '#shared';
import { STUDIOOS_DATABASES, type DatabaseRule, type Graph, type GraphEdge, type RequestChain, type RouteView } from '../../graph/index.ts';
import type { CommitSha, Digest, SourceRef } from '../../mirror/index.ts';
import type { AuthorityBasis, Guard, Unknown, WorkflowTrace } from './contract.ts';
import { assertedRequests, mountsIn, samePath, severalRouters, type Asserted } from './asserts.ts';
import { firm, tableColumns } from './isolation.ts';
import { Origins } from './origin.ts';
import { rowTies, type RowTie } from './rows.ts';
import { loaderFor, traceWorkflow, type BlobReader, type ThrownErrors } from './trace.ts';

export const CHAIN_SCHEMA = 'axal.evidence-chain/1' as const;
export type ChainStep = 'page' | 'action' | 'client' | 'route' | 'middleware' | 'guard' | 'database' | 'statement' | 'isolation' | 'test';
/** What a test does with a request. `nothing`: it only imports the route. `no-method`: it sends something to the path, and nobody can say that it is this request. */
export type TestSends = 'refusal' | 'answer' | 'request' | 'no-method' | 'skipped' | 'nothing';
export interface Hop {
  /** Only on a test. The text says the same for a person, and nothing may be decided by its words. */
  sends?: TestSends;
  id: string; step: ChainStep;
  /** The hop it follows from. Null for the start of the chain. */
  from: string | null;
  /** What joins them, as the graph or the tracer names it. */
  edge: 'renders' | 'requests' | 'mounts' | 'passes' | 'guards' | 'binds' | 'reads' | 'writes' | 'ties' | 'tests' | 'answers';
  symbol: string;
  text: string;
  /** Other targets that this link could also have. 0 when the source names one. */
  ambiguity: number;
  ref: SourceRef;
}
export type ChainQuestion = 'action' | 'authorization' | 'database' | 'isolation' | 'tests';
export interface ChainAnswer { question: ChainQuestion; asks: string; state: 'shown' | 'partial' | 'not-shown'; says: string[]; hops: string[]; /** Why it is not `shown`. */ because: string[] }
export interface NextEvidence { question: ChainQuestion | null; need: string; count: number; /** Places to read first. */ at: SourceRef[] }
export interface ChainLimits { /** Calls followed from the handler. */ depth: number; /** Functions read. */ functions: number; /** Links of one kind out of one hop. */ fanOut: number; hops: number; /** Size of the answer as JSON. */ bytes: number; milliseconds: number }
export const CHAIN_LIMITS: ChainLimits = { depth: 7, functions: 400, fanOut: 40, hops: 240, bytes: 131_072, milliseconds: 20_000 };
export type LimitName = keyof ChainLimits;
export interface EvidenceChain {
  schemaVersion: typeof CHAIN_SCHEMA; repository: string; commit: CommitSha; manifestDigest: Digest; graphDigest: Digest; indexerVersion: string;
  request: { method: string; path: string }; route: string | null;
  hops: Hop[]; answers: ChainAnswer[];
  /** Every question is `shown`. */
  complete: boolean;
  limits: ChainLimits; reached: LimitName[]; visited: { functions: number; hops: number };
  uncertain: Unknown[]; next: NextEvidence[];
  digest: Digest;
}
export interface ChainOptions {
  graph: Graph; source: BlobReader; clock: Clock; errors?: ThrownErrors;
  databases?: readonly DatabaseRule[];
  limits?: Partial<ChainLimits>;
  /** The commit that the reader works on. Another one is refused, so that evidence of two commits is never joined. */
  commit?: string;
}

const ASKS: Record<ChainQuestion, string> = {
  action: 'Which frontend action sends this request?', authorization: 'What authorization protects it?', database: 'Which D1 database and tables can it reach?',
  isolation: 'Which field holds the rows to one tenant or sponsor?', tests: 'Which tests cover the behaviour?',
};
const QUESTIONS = Object.keys(ASKS) as ChainQuestion[];
/** Which question an unknown of the trace can change. What none of them names is listed as uncertain and changes no answer. */
const TOUCHES: [RegExp, ChainQuestion[]][] = [
  [/caller in the frontend|page that uses/, ['action']],
  [/no test/, ['tests']],
  [/sets headers or a size limit|replay key|unique key/, []],
  [/table whose name is computed|partly built/, ['database', 'isolation']],
  [/refusal is thrown|answer.*computed|authorization/, ['authorization']],
  [/thrown error/, []],
  [/later route|another router|middleware|handler|function|calls|a call/, ['authorization', 'database', 'isolation']],
];
/** Tables that only grow: what happened, and what somebody is told. */
const TRAIL = /(?:^|_)(?:logs?|audit|inbox|outbox|events?)$/;
const HANDLES = /\.(?:[jt]sx)#/;
class TimeUp extends Error {}

export async function evidenceChain(request: { method: string; path: string }, options: ChainOptions): Promise<EvidenceChain> {
  return readChain(request, options);
}

/** One traversal can feed both the trace and the chain to a projection. */
export async function workflowEvidence(request: { method: string; path: string }, options: ChainOptions): Promise<{ chain: EvidenceChain; trace: WorkflowTrace | null }> {
  let trace: WorkflowTrace | null = null;
  const chain = await readChain(request, options, found => { trace = found; });
  return { chain, trace };
}

async function readChain(request: { method: string; path: string }, options: ChainOptions, onTrace?: (trace: WorkflowTrace) => void): Promise<EvidenceChain> {
  const { graph, source, clock } = options;
  const limits: ChainLimits = { ...CHAIN_LIMITS, ...options.limits };
  for (const [name, value] of Object.entries(limits)) if (!Number.isSafeInteger(value) || value < 1 || value > CHAIN_LIMITS[name as LimitName] * 4) throw new AxalError('CHAIN_LIMIT', `${name} must be a whole number from 1 to ${CHAIN_LIMITS[name as LimitName] * 4}`);
  const info = graph.info();
  if (options.commit !== undefined && options.commit !== info.commit) throw new AxalError('CHAIN_COMMIT_MIXED', `the graph is of ${info.commit}, and ${options.commit} was asked for`);
  const entry = { method: request.method.toUpperCase(), path: request.path };
  const started = clock.nowMs();
  const reached = new Set<LimitName>();
  const late = (): boolean => clock.nowMs() - started > limits.milliseconds;
  const hops: Hop[] = [];
  const children = new Map<string, number>();
  const cut = new Map<ChainStep, number>();
  /** Adds one link, or says that a limit left it out. */
  const add = (hop: Hop): boolean => {
    if (hop.ref.commit !== info.commit) throw new AxalError('CHAIN_COMMIT_MIXED', `${hop.ref.path} is cited at ${hop.ref.commit}`);
    if (hops.some((one) => one.id === hop.id)) return true;
    const key = `${hop.from} ${hop.step}`;
    const full = (children.get(key) ?? 0) >= limits.fanOut ? 'fanOut' : hops.length >= limits.hops ? 'hops' : null;
    if (full) { reached.add(full); cut.set(hop.step, (cut.get(hop.step) ?? 0) + 1); return false; }
    children.set(key, (children.get(key) ?? 0) + 1);
    hops.push(hop);
    return true;
  };
  const answers = new Map<ChainQuestion, ChainAnswer>(QUESTIONS.map((question) => [question, { question, asks: ASKS[question], state: 'not-shown', says: [], hops: [], because: [] }]));
  const doubt = (question: ChainQuestion, why: string): void => { const answer = answers.get(question)!; if (!answer.because.includes(why)) answer.because.push(why); };
  const uncertain: Unknown[] = [];

  const finish = (route: string | null, functions: number): EvidenceChain => {
    for (const step of cut.keys()) for (const question of { page: ['action'], action: ['action'], client: ['action'], route: [], middleware: ['authorization'], guard: ['authorization'], database: ['database'], statement: ['database', 'isolation'], isolation: ['isolation'], test: ['tests'] }[step] as ChainQuestion[]) doubt(question, `${cut.get(step)} further ${step} link(s) were left out by a limit`);
    const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
    let list = [...hops];
    // The far end goes first, and with it the hops that follow from it. The route always stays.
    let room = limits.bytes - 4_096 - size(uncertain) - size([...answers.values()].map((answer) => ({ ...answer, hops: [] })));
    const kept = new Set<string>();
    for (const hop of list) { room -= size(hop) + 24; if (hop.step !== 'route' && room < 0) reached.add('bytes'); else if (hop.from === null || kept.has(hop.from) || hop.step === 'route') kept.add(hop.id); }
    list = list.filter((hop) => kept.has(hop.id));
    for (const answer of answers.values()) {
      const lost = answer.hops.filter((id) => !kept.has(id)).length;
      if (lost) { answer.hops = answer.hops.filter((id) => kept.has(id)); doubt(answer.question, `${lost} link(s) were left out because of the size of the answer`); }
      if (reached.has('milliseconds')) doubt(answer.question, 'the time ran out before everything was read');
      answer.because.sort();
      answer.state = !answer.hops.length ? 'not-shown' : answer.because.length ? 'partial' : 'shown';
    }
    const out: Omit<EvidenceChain, 'digest'> = {
      schemaVersion: CHAIN_SCHEMA, repository: info.repository, commit: info.commit, manifestDigest: info.manifestDigest, graphDigest: info.digest, indexerVersion: info.indexerVersion, request: entry, route,
      hops: list, answers: [...answers.values()], complete: [...answers.values()].every((answer) => answer.state === 'shown'), limits, reached: [...reached].sort(), visited: { functions, hops: list.length }, uncertain, next: nextOf([...answers.values()], uncertain, [...reached]),
    };
    return { ...out, digest: digestOf(out) };
  };

  const found = graph.route(entry.method, entry.path);
  if (!found.results.length) {
    for (const gap of found.gaps) uncertain.push({ what: gap.reason, count: gap.count, examples: gap.examples.slice(0, 3) });
    for (const question of QUESTIONS) doubt(question, found.gaps.length ? 'no route was found, and something that was not resolved could hide it' : 'no route at this commit answers this request');
    return finish(null, 0);
  }

  let trace: WorkflowTrace;
  try {
    trace = await traceWorkflow(entry, { graph, source, ...(options.errors ? { errors: options.errors } : {}), depth: limits.depth, functions: limits.functions, onVisit: () => { if (late()) throw new TimeUp(); } });
  } catch (error) {
    const missing = error instanceof AxalError && error.code === 'WORKFLOW_SOURCE_MISSING';
    if (!(error instanceof TimeUp) && !missing) throw error;
    if (!missing) reached.add('milliseconds');
    // The route itself is a fact of the graph. What it does was not read, and is not guessed.
    const view = found.results[0]!;
    add({ id: 'route', step: 'route', from: null, edge: 'answers', symbol: view.route.id, text: `${entry.method} ${view.path} is answered here`, ambiguity: found.results.length - 1, ref: view.route.ref });
    if (missing) { uncertain.push({ what: 'the source of a file is missing', count: 1, examples: [view.route.ref] }); for (const question of QUESTIONS) doubt(question, 'the source of a file is missing'); }
    return finish(view.route.id, 0);
  }
  onTrace?.(trace);
  const view = found.results.find((one) => one.route.id === trace.route.id)!;
  uncertain.push(...trace.unknowns);
  const access = trace.guards.filter((guard) => ['authentication', 'authorization', 'plan'].includes(guard.kind) && guard.reaches !== 'assumed');
  const strong = access.filter((guard) => firm(guard) && guard.beforeFirstWrite !== false);
  // One more refusal can only shut somebody out. It takes nothing from a check that every request meets.
  const settled = strong.length > 0 && trace.access.authentication === 'shown';
  for (const { what } of trace.unknowns) for (const question of TOUCHES.find(([pattern]) => pattern.test(what))?.[1] ?? QUESTIONS) if (question !== 'authorization' || !settled || /later route|^a handler|another router/.test(what)) doubt(question, what);
  if (trace.unknowns.some(({ what }) => /^calls more than/.test(what))) reached.add('depth');
  if (trace.unknowns.some(({ what }) => /^functions beyond/.test(what))) reached.add('functions');

  // --- Page, action and client --------------------------------------------

  const callers = new Map(view.callers.map((edge) => [edge.from, edge]));
  const routes = new Set(found.results.map((one) => one.route.id)).size;
  add({ id: 'route', step: 'route', from: null, edge: 'answers', symbol: trace.route.id, text: `${entry.method} ${trace.route.path} is answered here${view.mounts.length ? `, behind ${view.mounts.length} mount(s)` : ''}`, ambiguity: routes - 1, ref: trace.route.ref });
  const action = answers.get('action')!;
  browser(view, callers);
  function browser(route: RouteView, senders: Map<string, GraphEdge>): void {
    const loader = loaderFor(graph, source, options.errors);
    for (const [symbol, edge] of senders) {
      const users = trace.edges.filter((one) => one.kind === 'renders' && one.to === symbol);
      // A component that sends the request itself is the action and the client in one.
      const id = `client:${symbol}`;
      const itself = !users.length && HANDLES.test(symbol);
      if (!add({ id, step: itself ? 'action' : 'client', from: 'route', edge: 'requests', symbol, text: `${symbol.split('#')[1]} sends ${edge.label}${edge.reason ? ` (${edge.reason})` : ''}`, ambiguity: 0, ref: edge.ref })) continue;
      action.hops.push(id);
      for (const use of users) if (add({ id: `action:${use.from}>${symbol}`, step: 'action', from: id, edge: 'renders', symbol: use.from, text: `${use.from.split('#')[1] ?? use.from} uses ${symbol.split('#')[1]}`, ambiguity: 0, ref: use.ref })) action.hops.push(`action:${use.from}>${symbol}`);
      for (const top of itself ? [symbol] : users.map((use) => use.from)) for (const page of pagesOf(graph, top, loader.users.bind(loader))) if (add({ id: `page:${page.path}`, step: 'page', from: itself ? id : `action:${top}>${symbol}`, edge: 'renders', symbol: page.symbol, text: `page ${page.path} shows it`, ambiguity: 0, ref: page.ref })) action.hops.push(`page:${page.path}`);
    }
    if (route.callers.length) action.says.push(`${action.hops.map((id) => hops.find((hop) => hop.id === id)!).filter((hop) => hop.step === 'action').map((hop) => hop.symbol).join(', ') || 'no component was found'} by way of ${[...senders.keys()].join(', ')}`);
    if (route.callers.some((edge) => edge.resolution !== 'resolved')) doubt('action', 'the address of a request is put together at run time');
  }

  // --- What stands before the handler -------------------------------------

  const authorization = answers.get('authorization')!;
  view.mounts.forEach((edge, i) => { add({ id: `mount:${i}`, step: 'route', from: i === 0 ? 'route' : `mount:${i - 1}`, edge: 'mounts', symbol: edge.from, text: `mounted at ${edge.label}`, ambiguity: 0, ref: edge.ref }); });
  view.middleware.forEach((use, i) => {
    if (add({ id: `middleware:${i}`, step: 'middleware', from: 'route', edge: 'passes', symbol: use.target ?? use.text, text: `${use.text} runs before it${use.applies === 'maybe' ? ', for some addresses only' : ''}`, ambiguity: use.target === null ? 1 : 0, ref: use.ref })) return;
  });
  const word = (guard: Guard): string => `${guard.in.split('#')[1]} refuses with ${guard.status}${guard.code ? ` ${guard.code}` : ''}${guard.condition ? ` when ${guard.condition}` : ''}${guard.basis.length ? `, and compares ${[...new Set(guard.basis.map((item) => item.kind))].join(', ')}` : ''}${guard.conditional || guard.avoidable ? '. Some requests miss it' : ''}${guard.beforeFirstWrite === false ? '. A write comes first' : ''}`;
  for (const guard of access) {
    if (!add({ id: `guard:${guard.id}`, step: 'guard', from: 'route', edge: 'guards', symbol: guard.in, text: word(guard), ambiguity: 0, ref: guard.ref })) continue;
    authorization.hops.push(`guard:${guard.id}`);
    for (const [i, basis] of guard.basis.entries()) if (add({ id: `basis:${guard.id}:${i}`, step: 'guard', from: `guard:${guard.id}`, edge: 'guards', symbol: guard.decidedBy[0] ?? guard.in, text: `${basis.kind}: ${basis.detail}`, ambiguity: 0, ref: basis.ref })) authorization.hops.push(`basis:${guard.id}:${i}`);
  }
  if (trace.access.authentication !== 'shown') doubt('authorization', trace.access.authentication === 'partial' ? 'some requests can miss the sign-in check' : 'no sign-in check was found');
  if (!strong.length) doubt('authorization', access.some((guard) => guard.beforeFirstWrite === false && guard.kind === 'authorization') ? 'the check comes after the first write' : access.some((guard) => guard.kind === 'authorization' && guard.basis.length) ? 'every check that compares something can be missed or changed by a catch' : 'no refusal was found that compares a role, a person, a project or a sponsor');
  else authorization.says.push(`it compares ${[...new Set(strong.flatMap((guard) => guard.basis.map((item) => item.kind)))].sort().join(', ')} before ${trace.transitions.length ? 'the first write' : 'it answers'}`);
  if (trace.access.authentication === 'shown') authorization.says.unshift('it refuses a request that is not signed in');

  // --- Databases, statements and rows -------------------------------------

  const functions = trace.inputs.filter((item) => item.kind === 'function').length;
  if (late()) { reached.add('milliseconds'); return finish(trace.route.id, functions); }
  const origins = await Origins.of(trace, options);
  const changes = trace.effects.some((effect) => effect.phase === 'handler' && ['insert', 'update', 'delete'].includes(effect.op));
  const ties = await rowTies(trace, { graph, source, origins, reads: !changes, ...(options.errors ? { errors: options.errors } : {}) });
  const database = answers.get('database')!;
  const isolation = answers.get('isolation')!;
  const rules = options.databases ?? STUDIOOS_DATABASES;
  const reachedDatabases = new Map<string, Set<string>>();
  const handled = trace.effects.filter((effect) => effect.phase === 'handler' && ['select', 'insert', 'update', 'delete'].includes(effect.op) && ['read', 'write', 'notification'].includes(effect.kind));
  for (const effect of [...handled].sort((a, b) => Number(a.op === 'select') - Number(b.op === 'select'))) {
    const target = databaseOf(effect.in, effect.ref);
    const from = target.hop ?? 'route';
    const id = `statement:${effect.id}`;
    const where = target.names.length === 1 ? `${effect.target ?? 'a table that is chosen at run time'} of ${target.names[0]}` : `${effect.target ?? 'a table that is chosen at run time'}, in ${target.names.length ? `one of ${target.names.join(', ')}` : 'a database that is not known'}`;
    const kept = add({ id, step: 'statement', from, edge: effect.op === 'select' ? 'reads' : 'writes', symbol: effect.in, text: `${effect.op} ${where}${effect.conditional ? ', in some cases' : ''}`, ambiguity: Math.max(0, target.names.length - 1), ref: effect.ref });
    if (target.names.length !== 1) doubt('database', target.names.length ? 'a statement can go to one of several databases, and the binding is not named' : 'the database of a statement is not known');
    if (target.names.length === 1 && !target.hop) doubt('database', 'no cited configuration binding for this statement');
    if (!kept) continue;
    if (target.hop && !database.hops.includes(target.hop)) database.hops.push(target.hop);
    database.hops.push(id);
    if (target.names.length === 1) reachedDatabases.set(target.names[0]!, (reachedDatabases.get(target.names[0]!) ?? new Set()).add(effect.target ?? '(chosen at run time)'));
    const tie = ties.rows.find((row) => row.effect === effect.id);
    if (tie) isolate(tie, id, target.names.length > 1);
  }
  if (!handled.length) doubt('database', 'no statement was found');
  for (const [name, tables] of reachedDatabases) database.says.push(`${name}: ${[...tables].sort().join(', ')}`);

  function databaseOf(symbol: string, ref: SourceRef): { names: string[]; hop: string | null } {
    const body = origins.bodies.get(symbol);
    const sql = body?.facts.sql.find((one) => one.place.startByte === ref.startByte && one.on);
    const names = sql?.on ? origins.resolve(symbol, sql.on).map((one) => (one.kind === 'config' ? one.name : null)) : [null];
    const here = rules.flatMap((rule) => rule.bindings.filter((one) => ref.path.startsWith(one.sources)).map((one) => ({ rule, one })));
    // A name that no rule knows is another database, never the usual one.
    if (names.some((name) => name !== null && !here.some(({ one }) => one.name === name))) return { names: [], hop: null };
    const fits = here.filter(({ one }) => names.includes(null) || names.includes(one.name));
    const databases = [...new Set(fits.map(({ rule }) => rule.database))].sort();
    if (databases.length !== 1) return { names: databases, hop: null };
    const { one } = fits[0]!;
    const id = `database:${databases[0]}`;
    const edge = graph.outgoing(one.config, ['binds']).results.find((item) => item.label === one.name);
    if (!edge) return { names: databases, hop: null };
    return { names: databases, hop: add({ id, step: 'database', from: 'route', edge: 'binds', symbol: edge.to ?? one.name, text: `${one.config} gives the Worker ${databases[0]} as env.${one.name}`, ambiguity: 0, ref: edge.ref }) ? id : null };
  }

  // --- The field that keeps a row with one tenant -------------------------

  function isolate(tie: RowTie, from: string, several: boolean): void {
    // A table without an owner has nothing to hold. What its rows point at was judged by `owned`.
    if (!tie.owned || tie.verdict === 'no-value') return;
    // A new line in a log or an inbox opens no record of anybody.
    if (tie.op === 'insert' && TRAIL.test(tie.table ?? '')) return;
    const holding = tie.values.filter((value) => ['asker', 'checked', 'secret'].includes(value.standing));
    const text = tie.verdict === 'held'
      ? holding.length ? `${tie.table} is held by ${holding.map((value) => `${value.column} (${value.standing === 'asker' ? 'who asks' : value.standing === 'secret' ? 'a secret' : `checked: ${value.from}`})`).join(', ')}` : tie.op === 'select' ? `the row of ${tie.table} is compared after it is read` : `the row of ${tie.table} is new`
      : `${tie.op} ${tie.table}: ${{ 'other-value': 'a check was made of something else than the values that choose the row', 'role-only': 'only a role is checked, so everybody with it reaches every row', 'no-check': 'no check of a person, a project or a sponsor was found', unsettled: tie.open[0] ?? 'a value could not be followed' }[tie.verdict]}`;
    if (add({ id: `isolation:${tie.effect}`, step: 'isolation', from, edge: 'ties', symbol: tie.table ?? '(chosen at run time)', text, ambiguity: several ? 1 : 0, ref: tie.ref })) isolation.hops.push(`isolation:${tie.effect}`);
    if (tie.verdict === 'held') { for (const value of holding) isolation.says.push(`${tie.table}.${value.column}`); if (several) doubt('isolation', 'the same table name stands in several databases'); }
    else doubt('isolation', `${tie.op} ${tie.table ?? 'of a table chosen at run time'}: ${tie.verdict === 'unsettled' ? 'a value could not be followed' : tie.verdict === 'other-value' ? 'the row is chosen by a value that was not checked' : tie.verdict === 'role-only' ? 'only a role is checked' : 'no check was found'}`);
  }
  isolation.says = [...new Set(isolation.says)].sort();
  const columns = tableColumns(graph);
  // A sponsor column that nothing compares is a question of its own: a person of the right project can still have the wrong sponsor.
  const compares = new Set<AuthorityBasis>(strong.flatMap((guard) => guard.basis.map((item) => item.kind)));
  for (const table of new Set(handled.filter((effect) => effect.op !== 'insert' && effect.target !== null).map((effect) => effect.target!))) {
    const sponsor = [...(columns.get(table) ?? [])].filter((column) => /sponsor/.test(column));
    if (sponsor.length && !compares.has('sponsor') && !ties.rows.some((row) => row.table === table && row.values.some((value) => /sponsor/.test(value.column) && (value.standing === 'asker' || value.standing === 'checked')))) doubt('isolation', `${table} has ${sponsor.join(', ')}, and nothing compares it`);
  }
  if (!isolation.hops.length) doubt('isolation', 'no statement on a table that belongs to somebody was found');

  // --- Tests --------------------------------------------------------------

  const tests = answers.get('tests')!;
  const texts = new Map<string, string>();
  if (late()) reached.add('milliseconds');
  else await source.readBlobs([...new Set(trace.tests.map((test) => test.ref.blob))].sort(), (id, content) => { texts.set(id, content.toString('utf8')); });
  // The mounts are cut off one after the other: a test of the router alone sends the rest of the path.
  const tails = [trace.route.path];
  for (const mount of view.mounts) { const before = tails.at(-1)!; const prefix = mount.label.replace(/\/$/, ''); if (prefix && before.startsWith(`${prefix}/`)) tails.push(before.slice(prefix.length)); }
  const refusals = access.filter((guard) => guard.kind === 'authorization');
  // A route that everybody who is signed in may use refuses nobody else.
  const expected = refusals.length ? refusals : access.filter((guard) => guard.kind === 'authentication');
  /** Whether this route answers a path. The graph is asked only when another route could answer it as well. */
  const others = graph.endpoints('/', 1_000_000).results.filter((one) => one.path !== trace.route.path && samePath(one.path.replace(/:[^/]+/g, '1'), trace.route.path) && (one.method === entry.method || one.method === 'ALL')).map((one) => one.path);
  const told = new Map<string, boolean>();
  const isAnswered = (path: string): boolean => {
    if (!others.some((one) => samePath(path, one))) return true;
    const known = told.get(path) ?? graph.route(entry.method, path.replaceAll('\u0001', '1')).results[0]?.route.id === trace.route.id;
    told.set(path, known);
    return known;
  };
  const read = trace.tests.map((test) => {
    const text = texts.get(test.ref.blob) ?? '';
    // Each path under which this test can reach the route, and what stands before it in the whole product.
    const ways = tails.flatMap((tail, i): { path: string; cut: string; put: string }[] => {
      const put = trace.route.path.slice(0, trace.route.path.length - tail.length);
      if (i === 0) return [{ path: tail, cut: '', put }];
      if (test.relation !== 'direct') return [];
      const alone = tail.split('/').some((part) => part && !part.startsWith(':')) || !severalRouters(text);
      return [...(alone ? [{ path: tail, cut: '', put }] : []), ...mountsIn(text, trace.route.ref.path).map((mount) => ({ path: mount + tail, cut: mount, put }))];
    });
    /** `/deals/new` fits `/deals/:id` too, and is another route. */
    const reaches = (path: string): boolean => ways.some((way) => samePath(path, way.path) && isAnswered(way.put + path.slice(way.cut.length)));
    // A file that lacks a fixed word of the path sends nothing to it, and need not be parsed.
    const words = (test.relation === 'direct' ? tails.at(-1)! : tails[0]!).split('/').filter((part) => part && !part.startsWith(':'));
    const sent = (words.every((one) => text.includes(one)) ? assertedRequests(text, /x$/.test(test.path)) : []).filter((one) => (one.method === null || one.method === entry.method) && reaches(one.path));
    /** The guard that an expected refusal can come from. A 404 is also what a missing record gives, so there the code has to be named. */
    const guardOf = (one: Asserted): Guard | undefined => expected.find((guard) => guard.code !== null && one.texts.some((text) => text.includes(guard.code!)) && (!one.statuses.length || one.statuses.includes(guard.status!))) ?? expected.find((guard) => guard.status !== null && guard.status !== 404 && one.statuses.includes(guard.status));
    const known = sent.filter((one) => one.method !== null && one.name !== null && !one.skipped);
    const refused = known.flatMap((one) => { const guard = guardOf(one); return guard && one.compared ? [{ one, guard }] : []; });
    const answered = known.filter((one) => one.compared);
    return { test, sent, refused, answered, weight: refused.length ? 3 : answered.length ? 2 : sent.length ? 1 : 0 };
  }).sort((a, b) => b.weight - a.weight || (a.test.path < b.test.path ? -1 : 1));
  for (const { test, sent, refused, answered, weight } of read) {
    // The most telling place: the comparison of the refusal, then of any answer, then the request, then the import.
    const shown = refused[0]?.one ?? answered[0] ?? sent[0];
    const place = shown ? { ...test.ref, ...(shown.compared ?? shown.sent) } : test.ref;
    const live = sent.filter((one) => !one.skipped);
    const sends: TestSends = weight === 3 ? 'refusal' : weight === 2 ? 'answer' : weight === 0 ? 'nothing' : !live.length ? 'skipped' : live.every((one) => one.method === null) ? 'no-method' : 'request';
    const text = weight === 3 ? `"${refused[0]!.one.name}" sends this request and expects ${refused[0]!.guard.status}${refused[0]!.guard.code ? ` (${refused[0]!.guard.code})` : ''}${refused.length > 1 ? `, and ${refused.length - 1} more expect a refusal` : ''}`
      : weight === 2 ? `"${answered[0]!.name}" sends this request and compares ${answered[0]!.statuses.length ? answered[0]!.statuses.join(', ') : 'its answer'}, which is not a refusal that was found`
        : weight === 1 ? (sends === 'skipped' ? 'the case that sends this request is skipped' : sends === 'no-method' ? 'it sends something to this path, and the method is not written beside it' : 'it sends this request, and no comparison of its answer was found')
          : 'it only imports the file of the route';
    if (add({ id: `test:${test.path}`, step: 'test', from: 'route', edge: 'tests', symbol: test.path, sends, text, ambiguity: weight === 3 ? expected.filter((guard) => guard !== refused[0]!.guard && guard.status === refused[0]!.guard.status).length : weight === 1 ? 1 : 0, ref: place })) tests.hops.push(`test:${test.path}`);
  }
  const covers = read.filter((one) => one.weight === 3).length;
  if (covers) tests.says.push(`${covers} test file(s) send this request and expect a refusal of it. They were not run here, so whether they pass is not known. Where several refusals have that status, the test does not say which one it meets`);
  else if (read.length) doubt('tests', !read.some((one) => one.weight > 0) ? 'no test that was read sends this request' : !expected.length ? 'no refusal of this request was found that a test could expect' : 'no test that was read expects a refusal of this request');
  return finish(trace.route.id, functions);
}

interface PagePlace { path: string; symbol: string; ref: SourceRef }
const PAGES = new WeakMap<Graph, Map<string, PagePlace[]>>();
/** Pages that lead to a component, by way of at most six others. */
function pagesOf(graph: Graph, symbol: string, users: (id: string) => GraphEdge[]): PagePlace[] {
  let pages = PAGES.get(graph);
  if (!pages) {
    pages = new Map();
    for (const view of graph.pages(undefined, 100_000).results) for (const edge of view.renders) if (edge.to) pages.set(edge.to, [...(pages.get(edge.to) ?? []), { path: view.path, symbol: edge.to, ref: edge.ref }]);
    PAGES.set(graph, pages);
  }
  const seen = new Set([symbol]);
  let level = [symbol];
  for (let depth = 0; depth < 6 && level.length && seen.size < 200; depth += 1) {
    const here = level.flatMap((id) => pages.get(id) ?? []);
    if (here.length) return here.sort((a, b) => (a.path < b.path ? -1 : 1));
    level = level.flatMap((id) => users(id).map((edge) => edge.from)).filter((id) => !seen.has(id) && (seen.add(id), true));
  }
  return [];
}

/** What to read next: first what stands between a question and its answer, with the fewest places to look at. */
function nextOf(answers: readonly ChainAnswer[], uncertain: readonly Unknown[], reached: readonly LimitName[]): NextEvidence[] {
  const out: NextEvidence[] = reached.map((name) => ({ question: null, need: `ask again with a higher limit for ${name}, or about a smaller part`, count: 1, at: [] }));
  for (const answer of answers) for (const why of answer.because) { const known = uncertain.find((item) => item.what === why); out.push({ question: answer.question, need: why, count: known?.count ?? 1, at: known?.examples.slice(0, 3) ?? [] }); }
  return out.sort((a, b) => Number(a.question !== null) - Number(b.question !== null) || QUESTIONS.indexOf(a.question!) - QUESTIONS.indexOf(b.question!) || a.count - b.count || (a.need < b.need ? -1 : 1)).slice(0, 12);
}

/** Checks a chain that came from somewhere else before it is used: one commit, known hops, no loop, and the digest of what it says. */
export function assertChain(chain: EvidenceChain): void {
  const fail = (why: string): never => { throw new AxalError('CHAIN_INVALID', why); };
  if (chain.schemaVersion !== CHAIN_SCHEMA) fail('another schema version');
  const { digest, ...body } = chain;
  if (digestOf(body) !== digest) fail('the digest does not fit');
  const ids = new Set<string>();
  for (const hop of chain.hops) {
    if (hop.ref.commit !== chain.commit || hop.ref.repository !== chain.repository) fail(`${hop.id} cites another commit or repository`);
    if (hop.from !== null && !ids.has(hop.from)) fail(`${hop.id} follows from a hop that does not come before it`);
    ids.add(hop.id);
  }
  for (const answer of chain.answers) {
    if (answer.hops.some((id) => !ids.has(id))) fail(`${answer.question} cites a hop that is not there`);
    if (answer.state === 'shown' && (!answer.hops.length || answer.because.length)) fail(`${answer.question} is shown without proof`);
  }
  if (chain.complete !== chain.answers.every((answer) => answer.state === 'shown')) fail('complete does not fit the answers');
}

/** The requests that a component or a function of the browser app leads to, nearest first. */
export function requestsOf(graph: Graph, symbol: string, limits: { depth?: number; visited?: number } = {}): { requests: { method: string; path: string; route: string; via: string[]; ref: SourceRef }[]; reached: boolean } {
  const { depth = 4, visited = 200 } = limits;
  const seen = new Set([symbol]);
  const requests: ReturnType<typeof requestsOf>['requests'] = [];
  const served = new Map(graph.endpoints('/', 1_000_000).results.map((one) => [one.route, one] as const).reverse());
  let level = [{ id: symbol, via: [symbol] }];
  let more = false;
  for (let step = 0; level.length; step += 1) {
    const next: typeof level = [];
    for (const { id, via } of level) for (const edge of graph.outgoing(id, ['requests', 'calls', 'references']).results) {
      if (edge.to === null) continue;
      const route = edge.kind === 'requests' ? served.get(edge.to) : undefined;
      if (route) { if (!requests.some((one) => one.route === route.route)) requests.push({ method: route.method, path: route.path, route: route.route, via, ref: edge.ref }); continue; }
      if (edge.kind === 'requests' || seen.has(edge.to) || !edge.to.includes('#')) continue;
      if (step >= depth || seen.size >= visited) { more = true; continue; }
      seen.add(edge.to);
      next.push({ id: edge.to, via: [...via, edge.to] });
    }
    level = next;
  }
  return { requests, reached: more };
}

/** The chain as statements for `answerQuestion`: one for each link, each at its place, and what is open as gaps. */
export function requestChain(graph: Graph, source: BlobReader, clock: Clock, options: Omit<ChainOptions, 'graph' | 'source' | 'clock'> = {}): RequestChain {
  return async (method, path) => {
    const chain = await evidenceChain({ method, path }, { ...options, graph, source, clock });
    return {
      statements: chain.hops.map((hop) => ({ text: `${hop.step}: ${hop.text}${hop.ambiguity ? ` (${hop.ambiguity} other target(s) are possible)` : ''}`, symbol: hop.symbol.includes('#') ? hop.symbol : null, evidence: hop.ref })),
      missing: chain.next.map((item) => ({ reason: `${item.question ?? 'other'}: ${item.need}`, count: item.count, examples: item.at })),
    };
  };
}

export function renderChain(chain: EvidenceChain): string {
  const at = (ref: SourceRef): string => `${ref.path}:${ref.startLine}`;
  return [
    `# ${chain.request.method} ${chain.request.path}`, '', `${chain.repository} at \`${chain.commit}\`. ${chain.complete ? 'Every question is answered.' : 'Some questions are open.'}${chain.reached.length ? ` Limits that were reached: ${chain.reached.join(', ')}.` : ''}`, '',
    ...chain.answers.flatMap((answer) => [`## ${answer.asks}`, '', `**${answer.state}**${answer.says.length ? `: ${answer.says.join('; ')}` : ''}`, '', ...answer.hops.map((id) => chain.hops.find((hop) => hop.id === id)!).map((hop) => `- ${hop.text} (${at(hop.ref)})`), ...answer.because.map((why) => `- Open: ${why}`), '']),
    '## What to read next', '', ...chain.next.map((item) => `- ${item.need}${item.at.length ? ` (${item.at.map(at).join(', ')})` : ''}`), '',
  ].join('\n');
}

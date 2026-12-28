/**
 * Follows one route from the page that calls it to the rows it changes.
 *
 * The graph says which function a call reaches. The source of each function says
 * where it refuses and what it writes. The two are joined by exact byte places,
 * and a call or a condition that cannot be joined is listed as unknown.
 */
import { AxalError, digestOf } from '#shared';
import type { EdgeKind, GraphEdge, GraphQueries, RouteView, SymbolNode } from '../../graph/index.ts';
import type { SourceRef } from '../../mirror/index.ts';
import { WORKFLOW_SCHEMA, type Access, type AuthorityBasis, type Effect, type Exit, type Guard, type GuardKind, type Idempotency, type Transition, type Unknown, type WorkflowEdge, type WorkflowTrace } from './contract.ts';
import { SourceFile, type CallFact, type FunctionFacts, type Place, type RefusalFact, type ValueFact } from './source.ts';

/** Reads blobs by id at the graph's commit. `ReadOnlyGit` fits. */
export interface BlobReader { readBlobs(ids: string[], onBlob: (id: string, content: Buffer) => void): Promise<void> }
export interface TraceOptions { graph: GraphQueries; source: BlobReader; /** Calls followed from the handler. */ depth?: number; /** Most functions read. */ functions?: number; errors?: ThrownErrors; /** Called before each function is read. It may throw, to end a trace that takes too long. */ onVisit?: () => void }

const DEPTH = 5;
const FUNCTIONS = 400;
/** Values that the server makes new for each request, or that move on. A key with one of them holds nothing back. */
const MADE = /^(?:id|uid|uuid)$|(?:^|_)(?:token|hash|slug|nonce|seq|revision|version|at|date|day)$/;
const NOTIFY = /(?:^|_)(?:notifications?|notices?|outbox|mail_queue|email_queue|mail_sends?)(?:_|$)/;
const REPLAY = /(?:^|_)(?:request_id|idempotency_key|idempotency|idem_key|run_key|client_request_id|dedupe_key|replay_key|nonce)$/;
/** The handler itself names a replay key, so the caller can send one. */
const ASKS = /\b(?:request_?id|idempotency_?key|client_?request_?id|dedupe_?key|replay_?key)\b|idempotency-key/i;
const PERSON = /^(?:user_id|owner_id|founder_id|member_id|created_by|.*_user_id)$/;
const PROJECT = /^(?:project_id|venture_id|company_id|org_id|team_id|room_id)$/;
/** A column that names an advisor, partner, investor or founder record. */
const PARTY = /(?:^|_)(advisor|partner|investor|founder)_id$/;
const SYMBOLS: EdgeKind[] = ['calls', 'references', 'reads', 'writes', 'uses-binding'];

/** The constant that gives a status to a thrown message. */
export interface ThrownErrors { path: string; constant: string }
export const STUDIOOS_ERRORS: ThrownErrors = { path: 'cloudflare-worker/src/util/authErrors.ts', constant: 'AUTH_ERROR_STATUSES' };

/** One function in the walk. Its order says where it runs, by the places of the calls that lead to it. */
interface Visit { id: string; depth: number; order: number[]; chain: SourceRef[]; conditional: boolean; caught: boolean; /** After such a catch the request can go on, or a caller decides what it means. */ resumes: boolean; /** Functions that answer for an error thrown here. */ catchers: string[]; /** It runs in a promise nobody waits for. */ lost: boolean; /** Functions from the handler to this one. */ path: string[]; /** Null at the top; else how the caller uses the result. */ used: 'answered' | 'assumed' | null; via: string | null; decides: string | null }
interface Loaded { node: SymbolNode; facts: FunctionFacts | null; edges: GraphEdge[]; calls: Map<string, GraphEdge>; /** Every target, for a call that picks one at run time. */ targets: Map<string, GraphEdge[]>; gap: string | null }

const before = (a: number[], b: number[]): boolean => { for (let i = 0; i < Math.max(a.length, b.length); i += 1) { const x = a[i] ?? -1; const y = b[i] ?? -1; if (x !== y) return x < y; } return false; };

/** Reads functions once each, with the graph's edges out of them. */
export class Loader {
  private readonly files = new Map<string, SourceFile>();
  private readonly loaded = new Map<string, Loaded | null>();
  private readonly graph: GraphQueries;
  private readonly source: BlobReader;
  private readonly thrown: ThrownErrors;
  constructor(graph: GraphQueries, source: BlobReader, thrown: ThrownErrors = STUDIOOS_ERRORS) { this.graph = graph; this.source = source; this.thrown = thrown; }
  async load(id: string): Promise<Loaded | null> {
    const known = this.loaded.get(id);
    if (known !== undefined) return known;
    const [path, q] = [id.slice(0, id.indexOf('#')), id.slice(id.indexOf('#') + 1)];
    const node = this.nodeOf(path, q);
    if (!node) { this.loaded.set(id, null); return null; }
    const out = this.graph.outgoing(id, SYMBOLS);
    const calls = new Map(out.results.filter((edge) => edge.kind === 'calls').map((edge) => [`${edge.ref.startByte}-${edge.ref.endByte}`, edge]));
    const targets = new Map<string, GraphEdge[]>();
    for (const edge of out.results) if (edge.kind === 'calls') { const key = `${edge.ref.startByte}-${edge.ref.endByte}`; targets.set(key, [...(targets.get(key) ?? []), edge]); }
    const language = /\.tsx$/.test(path) ? 'tsx' : /\.jsx$/.test(path) ? 'jsx' : /\.[cm]?js$/.test(path) ? 'javascript' : /\.[cm]?ts$/.test(path) ? 'typescript' : null;
    let facts: FunctionFacts | null = null;
    let gap = out.truncated ? 'a function with more edges than one answer holds' : null;
    if (language === null) gap = 'a function in a language the tracer does not read';
    else {
      let file = this.files.get(node.ref.blob);
      if (!file) {
        let text: string | null = null;
        await this.source.readBlobs([node.ref.blob], (_, content) => { text = content.toString('utf8'); });
        if (text === null) throw new AxalError('WORKFLOW_SOURCE_MISSING', path);
        file = new SourceFile(text, language);
        this.files.set(node.ref.blob, file);
      }
      facts = file.facts(node.ref.startByte, node.ref.endByte);
      if (!facts) gap = 'a function whose place in the graph is not a function in the source';
    }
    if (facts) for (const refusal of facts.refusals) if (refusal.message !== null) {
      const known = (await this.errors()).get(refusal.message);
      if (known) { refusal.status = known.status; refusal.condition = [refusal.condition, `throws ${refusal.message}`].filter(Boolean).join('; '); }
    }
    const result = { node, facts, edges: out.results, calls, targets, gap };
    this.loaded.set(id, result);
    for (const sql of facts?.sql ?? []) if (sql.holes.length) sql.scoped = [...new Set((await Promise.all(sql.holes.map((key) => this.condition(calls.get(key), 2)))).flat())].filter((column) => !sql.where.includes(column)).sort();
    return result;
  }
  /** Columns that tie a row to somebody, in the piece of SQL that a function gives: `return { sql: 'p.founder_id = ?', … }`. */
  private async condition(edge: GraphEdge | undefined, depth: number): Promise<string[]> {
    if (edge?.resolution !== 'resolved' || !edge.to?.includes('#') || depth < 0) return [];
    const facts = (await this.load(edge.to))?.facts;
    // A function that runs whole statements reads them for itself. Only text that is no statement goes into another one.
    if (!facts || facts.sql.some((sql) => sql.op !== 'select')) return [];
    const targets = (await this.load(edge.to))!.calls;
    return [...facts.compared.filter((column) => PERSON.test(column) || PROJECT.test(column) || PARTY.test(column) || /sponsor/.test(column)), ...(await Promise.all(facts.joins.map((key) => this.condition(targets.get(key), depth - 1)))).flat()];
  }
  /** The text of a file's own constant, or null. Call it only for a file whose function was loaded. */
  async constant(id: string): Promise<string | null> {
    const [path, name] = [id.slice(0, id.indexOf('#')), id.slice(id.indexOf('#') + 1)];
    const known = this.values.get(id);
    if (known !== undefined) return known;
    const node = this.graph.definition({ name, path, includeNonProduction: true }).results.find((item) => item.id === id);
    let text: string | null = null;
    let file = node && this.files.get(node.ref.blob);
    if (node && !file) await this.source.readBlobs([node.ref.blob], (_, content) => { file = new SourceFile(content.toString('utf8'), /\.tsx$/.test(path) ? 'tsx' : /\.jsx?$/.test(path) ? 'jsx' : 'typescript'); });
    if (node && file) { this.files.set(node.ref.blob, file); text = file.valueText(name); }
    this.values.set(id, text);
    return text;
  }
  private readonly values = new Map<string, string | null>();
  /** Constants a function uses, from its own file and from others. */
  constantsOf(body: Loaded): string[] {
    const own = (body.facts?.constants ?? []).map((name) => `${body.node.id.split('#')[0]}#${name}`);
    const imported = body.edges.filter((edge) => edge.kind === 'references' && edge.resolution === 'resolved' && edge.to?.includes('#') && /^[A-Z][A-Z0-9_]*$/.test(edge.to.split('#')[1]!)).map((edge) => edge.to!);
    return [...new Set([...own, ...imported])];
  }
  get errorTable(): string { return `${this.thrown.path}#${this.thrown.constant}`; }
  private readonly schemas = new Map<string, string>();
  schema(table: string): string { let digest = this.schemas.get(table); if (digest === undefined) this.schemas.set(table, digest = schemaDigest(this.graph, table)); return digest; }
  private readonly used = new Map<string, GraphEdge[]>();
  /** Calls and references to a symbol outside tests. */
  users(symbol: string): GraphEdge[] {
    let edges = this.used.get(symbol);
    if (!edges) this.used.set(symbol, edges = this.graph.references(symbol).results.filter((edge) => (edge.kind === 'calls' || edge.kind === 'references') && edge.from.includes('#') && !/(?:^|\/)tests?\/|\.(?:test|spec)\./.test(edge.ref.path)));
    return edges;
  }
  private table: Promise<Map<string, { status: number }>> | null = null;
  /** The status the app's error handler gives to each thrown message, read from the table that states it. */
  private errors(): Promise<Map<string, { status: number }>> {
    this.table ??= (async () => {
      const { path, constant } = this.thrown;
      const node = this.graph.definition({ name: constant, path }).results[0];
      if (!node) return new Map<string, { status: number }>();
      let found = new Map<string, { status: number }>();
      await this.source.readBlobs([node.ref.blob], (_, content) => { found = new SourceFile(content.toString('utf8'), 'typescript').statuses(node.ref.startByte, node.ref.endByte); });
      return found;
    })();
    return this.table;
  }
  private nodeOf(path: string, q: string): SymbolNode | null {
    const plain = q.replace(/~\d+$/, '');
    const id = `${path}#${q}`;
    for (const name of new Set([plain, plain.split('.').at(-1)!, plain.replace(/^(?:route|use|tool):/, ''), plain.replace(/^use:/, 'use ')])) {
      const found = this.graph.definition({ name, path, includeNonProduction: true, limit: 500 }).results.find((node) => node.id === id);
      if (found) return found;
    }
    return null;
  }
}

const loaders = new WeakMap<GraphQueries, { source: BlobReader; thrown: ThrownErrors; loader: Loader }>();
/** One loader for each open graph. A graph and its blobs never change, so what was read stays true. */
export function loaderFor(graph: GraphQueries, source: BlobReader, errors: ThrownErrors = STUDIOOS_ERRORS): Loader {
  const kept = loaders.get(graph);
  if (kept && kept.source === source && kept.thrown.path === errors.path && kept.thrown.constant === errors.constant) return kept.loader;
  const loader = new Loader(graph, source, errors);
  loaders.set(graph, { source, thrown: errors, loader });
  return loader;
}

function kindOf(status: number): GuardKind {
  if (status === 401) return 'authentication';
  if (status === 402) return 'plan';
  if (status === 403 || status === 404) return 'authorization';
  if (status === 409 || status === 410 || status === 412 || status === 428 || status === 423) return 'state';
  if (status === 429) return 'rate';
  return status >= 500 ? 'availability' : 'validation';
}

export async function traceWorkflow(entry: { method: string; path: string }, options: TraceOptions): Promise<WorkflowTrace> {
  const { graph } = options;
  const info = graph.info();
  const loader = loaderFor(graph, options.source, options.errors);
  const answer = graph.route(entry.method, entry.path);
  // Several apps can answer one URL. Only code that ships counts, and two shipping answers are not a choice this tool makes.
  const shipping = answer.results.filter((view) => view.route.status === 'production' || view.route.status === 'staged' || view.route.status === 'preview');
  const views = shipping.length ? shipping : answer.results;
  const view = views[0];
  if (!view) throw new AxalError('WORKFLOW_ROUTE_UNKNOWN', `${entry.method} ${entry.path}: ${answer.gaps.map((gap) => gap.reason).join('; ') || 'no route at this commit'}`);
  const unknown = new Map<string, Unknown>();
  const missing = (what: string, ref: SourceRef | null, count = 1): void => {
    const known = unknown.get(what) ?? { what, count: 0, examples: [] };
    known.count += count;
    if (ref && known.examples.length < 3) known.examples.push(ref);
    unknown.set(what, known);
  };
  const distinct = new Set(views.map((other) => other.route.id));
  if (distinct.size > 1) missing(`the URL also reaches ${distinct.size - 1} later route(s), which run only if this one passes the request on`, views[1]!.route.ref, distinct.size - 1);
  for (const gap of answer.gaps) missing(gap.reason, gap.examples[0] ?? null, gap.count);

  const edges: WorkflowEdge[] = [];
  const link = (kind: WorkflowEdge['kind'], from: string, to: string | null, ref: SourceRef, reason: string | null = null): void => { edges.push({ kind, from, to, resolution: to === null ? 'unknown' : 'resolved', reason, ref }); };

  // --- The page side ------------------------------------------------------

  const frontend: WorkflowTrace['frontend'] = [];
  let level = view.callers.map((edge) => ({ symbol: edge.from, ref: edge.ref }));
  for (const edge of view.callers) link('requests', edge.from, view.route.id, edge.ref, edge.reason);
  if (!level.length) missing('no caller in the frontend was found', view.route.ref);
  const seen = new Set<string>();
  for (let distance = 0; distance <= 3 && level.length; distance += 1) {
    const next: typeof level = [];
    for (const item of level) {
      if (seen.has(item.symbol)) continue;
      seen.add(item.symbol);
      frontend.push({ symbol: item.symbol, distance, ref: item.ref });
      if (distance === 3) continue;
      const users = loader.users(item.symbol).filter((edge) => !seen.has(edge.from));
      if (distance === 0 && !users.length) missing('the page that uses this API method was not found', item.ref);
      for (const edge of users) { link('renders', edge.from, item.symbol, edge.ref, edge.reason); next.push({ symbol: edge.from, ref: edge.ref }); }
    }
    level = next;
  }

  // --- The handler and what it calls --------------------------------------

  for (const mount of view.mounts) link('mounts', mount.from, mount.to, mount.ref, mount.reason);
  const visits: Visit[] = [];
  view.middleware.forEach((use, index) => {
    link('passes', view.route.id, use.target, use.ref, use.target ? null : 'the middleware function is not known');
    if (use.target === null) missing('middleware whose function is not known', use.ref);
    else if (use.target.startsWith('pkg:')) missing(QUIET.test(use.target) ? 'middleware from a package that sets headers or a size limit' : 'middleware from a package, whose source is not indexed', use.ref);
    else visits.push({ id: use.target, depth: 0, order: [-1000 + index], chain: [use.ref], conditional: use.applies === 'maybe', caught: false, resumes: false, catchers: [], lost: false, path: [], used: 'answered', via: view.route.id, decides: null });
  });
  const handlers = view.handlers.filter((edge) => edge.to !== null);
  for (const edge of view.handlers) if (edge.to === null) missing('a handler whose function is not known', edge.ref);
  // An inline handler belongs to the route symbol. Named handlers run in the order they are written.
  handlers.forEach((edge, index) => { if (edge.resolution === 'resolved') visits.push({ id: edge.to!, depth: 0, order: [index], chain: [], conditional: false, caught: false, resumes: false, catchers: [], lost: false, path: [], used: null, via: view.route.id, decides: null }); else missing('a handler from a package, whose source is not indexed', edge.ref); });
  visits.push({ id: view.route.id, depth: 0, order: [handlers.length], chain: [], conditional: false, caught: false, resumes: false, catchers: [], lost: false, path: [], used: null, via: null, decides: null });

  const limit = options.functions ?? FUNCTIONS;
  const maxDepth = options.depth ?? DEPTH;
  const place = (node: SymbolNode, at: Place): SourceRef => ({ ...node.ref, startLine: at.startLine, endLine: at.endLine, startByte: at.startByte, endByte: at.endByte });
  const handlerIds = new Set([view.route.id, ...handlers.map((edge) => edge.to!)]);
  const done = new Map<string, Visit>();
  const bodies = new Map<string, Loaded>();
  const guards: Guard[] = [];
  const effects: (Effect & { order: number[] })[] = [];
  const exits: (Exit & { order: number[]; path: string[] })[] = [];
  const guardOrder = new Map<string, number[]>();
  const guardPath = new Map<string, string[]>();
  /** Every followed call between two functions, so that a function called twice counts from its first call. */
  const sites: { from: string; to: string; at: number; key: string }[] = [];
  /** Later calls of a function that was already read, which every request meets. */
  const firmer: { visit: Visit }[] = [];
  /** Refusals whose comparison can only be read once every caller is known. */
  const pending: { guard: Guard; body: Loaded; refusal: RefusalFact; rows: FunctionFacts['sql'] }[] = [];
  /** What a decision read, beyond the functions of the walk. */
  const read = new Map<string, Loaded>();

  const roleCalls = async (body: Loaded): Promise<Guard['basis']> => {
    const out: Guard['basis'] = [];
    for (const call of body.facts!.roleCalls) { const edge = body.calls.get(call.key); if (edge?.resolution === 'resolved' && edge.to?.includes('#') && (await loader.load(edge.to))?.facts?.givesRole) out.push({ kind: 'role', detail: call.literals.join(', '), ref: place(body.node, call.place) }); }
    return out;
  };
  /** What a deciding function reads to decide: roles, sponsors, and rows tied to a person or a project. */
  const basisOf = async (id: string, depth: number, visited: Set<string>): Promise<Guard['basis']> => {
    if (visited.has(id) || depth < 0) return [];
    visited.add(id);
    const body = await loader.load(id);
    if (body) read.set(id, body);
    if (!body?.facts) return [];
    // A function that only finds out who is asking does not decide what they may do.
    // One that throws its own 401 or 403 has decided already, and is a guard of its own.
    if (body.facts.refusals.some((item) => item.thrown && (item.status === 401 || item.status === 403)) || (body.facts.refusals.some((item) => item.status === 401) && !body.facts.refusals.some((item) => item.status === 403 || item.status === 404))) return [];
    return [...factsBasis(body.node, body.facts, depth === 2), ...(await roleCalls(body)), ...(await Promise.all([...new Set(body.facts.gates)].flatMap((key) => body.targets.get(key) ?? []).filter((edge) => edge.resolution === 'resolved' && edge.to?.includes('#')).map((edge) => basisOf(edge.to!, depth - 1, visited)))).flat()];
  };
  const factsBasis = (node: SymbolNode, facts: FunctionFacts, near: boolean): Guard['basis'] => {
    const out: Guard['basis'] = [];
    const add = (kind: AuthorityBasis, detail: string, at: Place): void => { out.push({ kind, detail, ref: place(node, at) }); };
    for (const role of facts.roles) add('role', role.literals.join(', '), role.place);
    for (const mark of facts.marks) add(mark.name, mark.text, mark.place);
    for (const sql of facts.sql) {
      if (sql.op !== 'select' || sql.table === null) continue;
      const where = [...sql.where, ...sql.scoped];
      const project = where.filter((column) => PROJECT.test(column));
      const person = where.filter((column) => PERSON.test(column) || (sql.scoped.includes(column) && PARTY.test(column)));
      const sponsor = where.filter((column) => /sponsor/.test(column));
      const token = sql.where.filter((column) => /(?:^|_)token(?:_hash)?$/.test(column));
      const key = sql.where.some((column) => /^u?id$/.test(column));
      // A row that ties a person to a project is membership. A row found by project alone, or a person's own setting, shows no right.
      if (sponsor.length) add('sponsor', `${sql.table}: ${sponsor.join(', ')}`, sql.place);
      else if (project.length && person.length) add('project', `${sql.table}: ${[...project, ...person].join(', ')}`, sql.place);
      else if (token.length) add('person', `${sql.table}: ${token.join(', ')}, whoever holds the token`, sql.place);
      else if (person.some((column) => column !== 'user_id') || (person.length > 0 && key && near)) add('person', `${sql.table}: ${person.join(', ')}`, sql.place);
    }
    return out;
  };

  /**
   * `if (row === 'notfound') return 404`: what the helper tested before it gave that word, and not everything else it
   * can test. Null when the condition says more than that, or when some way to the word is not a test of its own.
   */
  const wordBasis = async (deciders: string[], refusal: RefusalFact): Promise<{ basis: Guard['basis']; visited: Set<string> } | null> => {
    const word = /^(?:\(?await )?[\w.?!]+\s*===\s*'(\w+)'$/.exec(refusal.condition ?? '')?.[1];
    const body = word && deciders.length === 1 ? await loader.load(deciders[0]!) : null;
    const given = body?.facts?.words.filter((item) => item.word === word) ?? [];
    if (!body?.facts || !given.length || given.some((item) => item.condition === null)) return null;
    read.set(deciders[0]!, body);
    const visited = new Set([deciders[0]!]);
    const basis: Guard['basis'] = [];
    for (const item of given) {
      const rows = item.reads.flatMap((at) => body.facts!.sql.filter((sql) => sql.op === 'select' && sql.place.startByte >= at.startByte && sql.place.endByte <= at.endByte));
      basis.push(...conditionBasis(body.node, body.facts, item), ...factsBasis(body.node, { ...body.facts, roles: [], marks: [], sql: rows }, true));
      const asked = item.decidedBy.length ? item.decidedBy : item.inputs;
      for (const id of new Set(asked.flatMap((key) => body.targets.get(key) ?? []).filter((edge) => edge.resolution === 'resolved' && edge.to?.includes('#')).map((edge) => edge.to!))) basis.push(...await basisOf(id, 1, visited));
    }
    return { basis, visited };
  };

  /** Refusals another function writes for this one, as `notFound(c)` does. */
  const chosen = async (body: Loaded, refusal: RefusalFact, depth: number): Promise<{ status: number; code: string | null; ref: SourceRef; in: string }[]> => {
    const out: { status: number; code: string | null; ref: SourceRef; in: string }[] = [];
    for (const key of refusal.via) {
      const edge = body.calls.get(key);
      if (!edge?.to || edge.resolution !== 'resolved' || depth < 0) continue;
      const target = await loader.load(edge.to);
      if (!target?.facts) continue;
      // Only a function that does nothing but refuse is a way to write the refusal here. Others are guards of their own.
      const values = target.facts.refusals;
      if (!values.length || values.some((value) => value.condition !== null)) continue;
      for (const value of values) if (value.status !== null) out.push({ status: value.status, code: value.code ?? refusal.codes[key] ?? null, ref: target.node.ref, in: edge.to }); else out.push(...(await chosen(target, value, depth - 1)).map((item) => ({ ...item, code: item.code ?? refusal.codes[key] ?? null })));
    }
    return out;
  };

  /** `write(save)` and `safe(async (c) => …)`: the wrapper runs what the route gave it, at the place where it calls it. */
  const handOver = async (visit: Visit, body: Loaded, call: CallFact): Promise<void> => {
    const catchers = call.catchers.map((key) => body.calls.get(key)).map((edge) => (edge?.resolution === 'resolved' ? edge.to : null));
    const next = (id: string): Visit => ({ id, depth: 0, order: [...visit.order, call.place.endByte], chain: [...visit.chain, place(body.node, call.place)], conditional: visit.conditional || call.conditional, caught: visit.caught || call.caught || catchers.includes(null), resumes: visit.resumes || call.resumes || ((call.caught || catchers.length > 0) && visit.used !== null), catchers: [...catchers.filter((by) => by !== null), ...visit.catchers], lost: visit.lost, path: [...visit.path, visit.id], used: call.returned ? null : 'assumed', via: visit.id, decides: null });
    const waiting = visits.findIndex((item) => item.id === view.route.id && item.path.length === 0);
    const route = await loader.load(view.route.id);
    if (!route || waiting < 0) return;
    if (route.facts?.text) { visits.splice(waiting, 1, next(view.route.id)); return; }
    let found = false;
    for (const edge of route.edges) if (edge.kind === 'references' && edge.resolution === 'resolved' && edge.to?.includes('#') && (await loader.load(edge.to))?.node.kind === 'function') { visits.push(next(edge.to)); found = true; }
    if (!found) missing('a wrapper runs a function whose name is not known', view.route.ref);
  };

  /** Whether an error thrown here comes out as the refusal it states: nothing swallows it, and each function that answers for it knows it. */
  const arrives = async (visit: Visit, body: Loaded, refusal: RefusalFact): Promise<boolean> => {
    if (visit.caught || refusal.caught) return false;
    const by = refusal.catchers.map((key) => body.calls.get(key)).map((edge) => (edge?.resolution === 'resolved' ? edge.to : null));
    for (const id of [...by, ...visit.catchers]) if (id === null || !(await answersFor(id, refusal, 1))) return false;
    return true;
  };
  const answersFor = async (id: string, refusal: RefusalFact, depth: number): Promise<boolean> => {
    const body = await loader.load(id);
    if (!body?.facts) return false;
    // An answer for a thrown message is known when the function reads the table that gives statuses to messages.
    if (refusal.message !== null ? loader.constantsOf(body).includes(loader.errorTable) : refusal.made !== null && new RegExp(`instanceof ${refusal.made.replace(/\W/g, '')}\\b`).test(body.facts.text)) return true;
    if (depth > 0) for (const call of body.facts.calls) { const next = body.calls.get(call.key); if (call.returned && next?.resolution === 'resolved' && next.to?.includes('#') && (await answersFor(next.to, refusal, depth - 1))) return true; }
    return false;
  };

  while (visits.length) {
    // Breadth first, so that a limit cuts the far end and never the handler.
    visits.sort((a, b) => a.depth - b.depth || (before(a.order, b.order) ? -1 : before(b.order, a.order) ? 1 : 0));
    const visit = visits.shift()!;
    options.onVisit?.();
    if (done.has(visit.id)) { if (visit.order[0]! >= 0 && !visit.conditional) firmer.push({ visit }); continue; }
    if (done.size >= limit) { missing(`functions beyond the limit of ${limit} were not read`, null, visits.length + 1); break; }
    done.set(visit.id, visit);
    const body = await loader.load(visit.id);
    if (!body) { missing('a function the graph names but does not hold', visit.chain.at(-1) ?? view.route.ref); continue; }
    bodies.set(visit.id, body);
    if (body.gap) missing(body.gap, body.node.ref);
    const facts = body.facts;
    if (!facts) continue;
    // By its end: the arguments of a call run before the call does.
    const orderOf = (at: Place): number[] => [...visit.order, at.endByte];

    const guardsAt = new Set<string>();
    for (const refusal of facts.refusals) {
      const written = refusal.status !== null ? [{ status: refusal.status, code: refusal.code, ref: place(body.node, refusal.place), in: visit.id }] : (await chosen(body, refusal, 2)).map((item) => ({ ...item, ref: place(body.node, refusal.place) }));
      if (refusal.condition === null && visit.depth > 0) {
        // A function that only refuses is reported where it is used, with the condition that leads there.
        if (facts.refusals.length === 1) continue;
      }
      const resolved = (keys: string[]): string[] => [...new Set(keys.flatMap((key) => body.targets.get(key) ?? []).filter((edge) => edge.resolution === 'resolved' && edge.to?.includes('#')).map((edge) => edge.to!))];
      const direct = resolved(refusal.decidedBy);
      const deciders = direct.length ? direct : resolved(refusal.inputs);
      if (refusal.thrown && !written.length && (visit.used === null || visit.used === 'answered')) missing(refusal.made !== null && refusal.made !== 'Error' && !/^(?:Type|Range|Syntax)Error$/.test(refusal.made) || ABOUT_ACCESS.test(refusal.message ?? '') ? 'a refusal is thrown, and its status is not known' : 'a thrown error whose status is not known', place(body.node, refusal.place));
      if (written.length && refusal.returnedAt !== null) guardsAt.add(`${visit.id}@${refusal.returnedAt}`);
      for (const item of written) {
        const kind = kindOf(item.status);
        // Authentication asks who it is, not what they may do. When the condition itself tests an authority, only calls written in it add to that.
        // A row that this function read itself, tied to the person who asks, is what a refusal for its absence rests on.
        const rows = refusal.reads.flatMap((at) => facts.sql.filter((sql) => sql.op === 'select' && sql.place.startByte >= at.startByte && sql.place.endByte <= at.endByte));
        const stated = kind === 'authorization' || kind === 'plan' ? [...conditionBasis(body.node, facts, refusal), ...factsBasis(body.node, { ...facts, roles: [], marks: [], sql: rows }, true)] : [];
        const worded = kind === 'authorization' && !stated.length ? await wordBasis(deciders, refusal) : null;
        const asked = worded ? [] : stated.length ? resolved(refusal.direct) : deciders;
        const strong = kind === 'authentication' || kind === 'authorization' || kind === 'plan';
        const visited = new Set<string>(worded?.visited);
        const basis = kind === 'authorization' || kind === 'plan' ? [...stated, ...(worded?.basis ?? []), ...(await Promise.all(asked.map((id) => { const own = new Set<string>(); return basisOf(id, 2, own).then((found) => { for (const one of own) visited.add(one); return found; }); }))).flat()] : [];
        if (strong) for (const one of deciders) { const other = await loader.load(one); if (other) { read.set(one, other); visited.add(one); } }
        // The function that holds the refusal can let a caller pass before it. A handler does that in plain sight.
        if (strong && visit.depth > 0 || strong && visit.order[0]! < 0) visited.add(visit.id);
        const restsOn = strong ? [...new Set([...visited].filter((one) => !handlerIds.has(one)).flatMap((one) => [one, ...loader.constantsOf(read.get(one) ?? body)]).concat(loader.constantsOf(body)))].sort() : [];
        const id = `guard:${visit.id}@${refusal.place.startByte}:${item.status}`;
        if (guardOrder.has(id)) continue;
        guardOrder.set(id, orderOf(refusal.place));
        guardPath.set(id, [...visit.path, visit.id]);
        const top = visit.used === null;
        guards.push({
          id, kind, status: item.status, code: item.code, condition: refusal.condition, // A plan counts what an account has used. That those rows are its own gives nobody a right to the record.
          basis: unique(kind === 'plan' ? basis.filter((one) => one.kind !== 'person' && one.kind !== 'project') : basis), decidedBy: deciders, restsOn, in: visit.id, phase: visit.order[0]! < 0 ? 'middleware' : 'handler',
          // A returned refusal passes through a `try`. Only a thrown one meets its `catch`.
          reaches: visit.lost ? 'assumed' : refusal.thrown && !(await arrives(visit, body, refusal)) ? 'caught' : top || refusal.thrown || visit.used === 'answered' ? 'answered' : 'assumed',
          beforeFirstWrite: null, conditional: visit.conditional, ref: item.ref, chain: visit.chain,
        });
        const guard = guards.at(-1)!;
        if (refusal.avoidable) guard.avoidable = true;
        if (guard.reaches === 'caught' && !visit.resumes && !refusal.resumes && !((refusal.caught || refusal.catchers.length) && visit.used !== null)) guard.stops = true;
        if (strong) pending.push({ guard: guards.at(-1)!, body, refusal, rows });
      }
    }

    // Only a handler and a middleware answer the request themselves. An early return of a helper is part of what its guard rests on.
    if (visit.depth === 0) for (const exit of facts.exits) {
      if (!exit.mixed && guardsAt.has(`${visit.id}@${exit.at}`)) continue;
      // `if (user instanceof Response) return user` hands on what a helper refused. Its refusals are listed already.
      if (!exit.passes && exit.status === null && /instanceof Response\b|\brefus|!\s*[\w.]+\.ok\b|\bkilled\b|\bdenied\b/i.test(exit.condition) && (await Promise.all(exit.via.flatMap((key) => body.targets.get(key) ?? []).filter((edge) => edge.to?.includes('#') && edge.resolution === 'resolved').map((edge) => loader.load(edge.to!)))).some((other) => other?.facts?.refusals.some((item) => item.status !== null || item.via.length))) continue;
      if (exit.caught && exit.status === null) { missing('an answer to a caught error whose status is computed', place(body.node, exit.place)); continue; }
      exits.push({ id: `exit:${visit.id}@${exit.place.startByte}`, in: visit.id, phase: visit.order[0]! < 0 ? 'middleware' : 'handler', condition: exit.condition, status: exit.status, passes: exit.passes, skips: [], beforeFirstWrite: null, ref: place(body.node, exit.place), order: [...visit.order, exit.place.endByte], path: [...visit.path, visit.id] });
    }

    for (const at of facts.computed) missing('an answer whose status is computed', place(body.node, at));
    for (const sql of facts.sql) {
      const ref = place(body.node, sql.place);
      const notifies = sql.op !== 'select' && sql.table !== null && NOTIFY.test(sql.table.toLowerCase());
      if (sql.table === null) missing('a statement on a table whose name is computed', ref);
      else if (sql.partial && sql.op !== 'select') missing('a write whose statement is partly built at run time', ref);
      effects.push({ id: `effect:${visit.id}@${sql.place.startByte}:${sql.op}:${sql.table ?? '?'}`, kind: notifies ? 'notification' : sql.op === 'select' ? 'read' : 'write', op: sql.op, target: sql.table?.toLowerCase() ?? null, in: visit.id, phase: visit.order[0]! < 0 ? 'middleware' : 'handler', set: sql.set, where: sql.where, conflict: sql.conflict, partial: sql.partial, conditional: visit.conditional, basis: notifies ? 'the table holds notices to send' : null, ref, chain: visit.chain, order: orderOf(sql.place) });
    }
    for (const call of facts.external) effects.push({ id: `effect:${visit.id}@${call.place.startByte}:request`, kind: 'external', op: 'request', target: call.host, in: visit.id, phase: visit.order[0]! < 0 ? 'middleware' : 'handler', set: [], where: [], conflict: null, partial: call.host === null, conditional: visit.conditional, basis: null, ref: place(body.node, call.place), chain: visit.chain, order: orderOf(call.place) });
    for (const edge of body.edges.filter((item) => item.kind === 'uses-binding')) {
      if (edge.label === 'DB') continue; // Every statement above goes through it.
      const at = [...visit.order, edge.ref.startByte];
      effects.push({ id: `effect:${visit.id}@${edge.ref.startByte}:use:${edge.label}`, kind: 'binding', op: 'use', target: edge.label, in: visit.id, phase: visit.order[0]! < 0 ? 'middleware' : 'handler', set: [], where: [], conflict: null, partial: false, conditional: visit.conditional, basis: null, ref: edge.ref, chain: visit.chain, order: at });
    }

    const deciding = new Map<string, true>();
    for (const refusal of facts.refusals) for (const key of [...refusal.via, ...refusal.decidedBy, ...refusal.inputs]) deciding.set(key, true);
    for (const call of facts.calls) {
      // `progress.fetch(new Request(…), c.env)` runs another route of this Worker. Its path is made at run time, so its checks are not read.
      if (/^[A-Za-z_$][\w$]*\.fetch$/.test(call.text) && !/^(?:env|globalThis|window|self|ctx)\./.test(call.text) && call.args.length > 1) missing('the request is handed to another router, whose checks were not read', place(body.node, call.place));
      if (call.handed && visit.used === null) await handOver(visit, body, call);
      const several = body.targets.get(call.key) ?? [];
      for (const edge of several) {
      if (edge.resolution === 'unresolved') { missing('a call whose target is not known', edge.ref); continue; }
      if (edge.resolution === 'external' || !edge.to?.includes('#')) continue;
      sites.push({ from: visit.id, to: edge.to, at: call.place.endByte, key: call.key });
      if (done.has(edge.to)) {
        // Middleware may call the sign-in check in some cases only. A later call that every request meets is the one that holds.
        if (visit.order[0]! >= 0 && !visit.conditional && !call.conditional && several.length === 1) firmer.push({ visit: nextVisit(visit, call, edge, deciding.has(call.key), place(body.node, call.place), (await loader.load(edge.to))?.facts?.async ?? false, call.catchers.map((key) => body.calls.get(key)).map((by) => (by?.resolution === 'resolved' ? by.to : null))) });
        continue;
      }
      if (visit.depth + 1 > maxDepth) { missing(`calls more than ${maxDepth} steps from the handler were not followed`, edge.ref); continue; }
      const target = call.floating || visit.lost ? await loader.load(edge.to) : null;
      visits.push(nextVisit(visit, several.length > 1 ? { ...call, conditional: true } : call, edge, deciding.has(call.key), place(body.node, call.place), target?.facts?.async ?? false, call.catchers.map((key) => body.calls.get(key)).map((by) => (by?.resolution === 'resolved' ? by.to : null))));
      }
    }
    if (facts.dynamic) missing('calls through a value whose function is not known', body.node.ref, facts.dynamic);
  }

  // A function runs first where its earliest caller calls it, which need not be the shortest way to it.
  const firstRun = new Map<string, { order: number[]; path: string[] }>([...done].map(([id, visit]) => [id, { order: visit.order, path: visit.path }]));
  for (let changed = true, round = 0; changed && round < 50; round += 1) {
    changed = false;
    for (const site of sites) {
      const [from, to] = [firstRun.get(site.from), firstRun.get(site.to)];
      // What middleware also runs, such as the sign-in that touches the session, has run before any handler.
      if (!from || !to || from.path.includes(site.to) || from.order[0]! < 0 || to.order[0]! < 0) continue;
      const order = [...from.order, site.at];
      if (before(order, to.order)) { firstRun.set(site.to, { order, path: [...from.path, site.from] }); changed = true; }
    }
  }
  // What such a call always runs is met by every request too, as `requireRole` runs `requireAuth`.
  for (const { visit } of firmer) {
    const body = bodies.get(visit.id);
    if (body?.facts && visit.depth < maxDepth) for (const call of body.facts.calls) {
      const edge = body.calls.get(call.key);
      if (call.conditional || edge?.resolution !== 'resolved' || !edge.to || !bodies.has(edge.to) || (body.targets.get(call.key)?.length ?? 0) !== 1 || visit.path.includes(edge.to) || firmer.length > 500) continue;
      firmer.push({ visit: nextVisit(visit, call, edge, false, place(body.node, call.place), bodies.get(edge.to)?.facts?.async ?? false, call.catchers.map((key) => body.calls.get(key)).map((by) => (by?.resolution === 'resolved' ? by.to : null))) });
    }
  }
  for (const { guard, body, refusal } of pending) {
    if (guard.phase === 'handler' && firm(guard)) continue;
    for (const { visit } of firmer) {
      if (visit.id !== guard.in || visit.path.includes(visit.id) || visit.lost || !refusal.thrown || !(await arrives(visit, body, refusal))) continue;
      Object.assign(guard, { reaches: 'answered', conditional: false, phase: 'handler', chain: visit.chain });
      guardOrder.set(guard.id, [...visit.order, refusal.place.endByte]);
      guardPath.set(guard.id, [...visit.path, visit.id]);
      break;
    }
  }
  // Every caller is known now, so a parameter can be followed to what each of them passes.
  for (const item of pending) {
    const { guard, body, refusal, rows } = item;
    if (guard.kind === 'authentication') continue;
    const visited = new Set<string>();
    const facts = body.facts!;
    const passed = <T>(id: string, param: string, depth: number, ask: (from: Loaded, value: ValueFact, depth: number) => Promise<T | null>): Promise<T[] | null> => {
      const index = bodies.get(id)?.facts?.params.indexOf(param) ?? -1;
      const callers = sites.filter((site) => site.to === id);
      if (index < 0 || !callers.length || depth < 0) return Promise.resolve(null);
      return Promise.all(callers.map(async (site) => {
        const from = bodies.get(site.from);
        const value = from?.facts?.calls.find((call) => call.key === site.key)?.args[index];
        return from && value ? ask(from, value, depth - 1) : null;
      })).then((found) => (found.every((one) => one !== null) ? found as T[] : null));
    };
    /** The function looks its answer up in the caller's own advisor, partner, investor or founder record. */
    const ownRecord = async (id: string, party: string, depth: number): Promise<boolean> => {
      const other = await loader.load(id);
      if (!other?.facts || depth < 0) return false;
      const mine = other.facts.sql.some((sql) => sql.op === 'select' && sql.table?.toLowerCase() === `${party}s` && (sql.where.some((column) => PERSON.test(column)) || (sql.where.includes('id') && sql.binds.some((value) => value.asker))));
      let shown = mine;
      if (!shown) for (const key of new Set([...other.facts.gates, ...other.facts.feeds])) { const edge = other.calls.get(key); if (edge?.resolution === 'resolved' && edge.to?.includes('#') && (await ownRecord(edge.to, party, depth - 1))) { shown = true; break; } }
      if (shown) { read.set(id, other); visited.add(id); }
      return shown;
    };
    /** The value names the person who asks: their id, or the id of their own record. Null when a caller passes something else. */
    const asks = async (from: Loaded, value: ValueFact, column: string, depth: number): Promise<true | null> => {
      if (value.asker) return true;
      const party = PARTY.exec(column)?.[1];
      const edge = value.call === null ? undefined : from.calls.get(value.call);
      if (party && edge?.resolution === 'resolved' && edge.to?.includes('#')) return (await ownRecord(edge.to, party, 3)) ? true : null;
      return value.param !== null && (await passed(from.node.id, value.param, depth, (next, given, left) => asks(next, given, column, left))) ? true : null;
    };
    const found: Guard['basis'] = [];
    const text = refusal.condition ?? '';
    for (const tie of facts.ties) {
      const close = tie.place.startByte <= refusal.place.startByte && tie.place.startLine >= refusal.place.startLine - 12;
      if (close && (tie.held === null ? text.includes(tie.text) : new RegExp(`\\b${tie.held}\\b`).test(text)) && (await asks(body, tie.value, tie.field, 3))) found.push({ kind: tie.name, detail: tie.text, ref: place(body.node, tie.place) });
    }
    for (const row of rows) {
      const column = row.where.find((one) => PARTY.test(one)) ?? (row.table?.toLowerCase() === 'users' && row.where.includes('id') ? 'id' : undefined);
      if (column === undefined) continue;
      for (const value of row.binds) if (await asks(body, value, column, 3)) { found.push({ kind: 'person', detail: `${row.table}: ${column}, the record of who asks`, ref: place(body.node, row.place) }); break; }
    }
    // `scope(c, id, canWrite)`: the caller chose the check that decides here.
    const checks = async (from: Loaded, value: ValueFact, depth: number): Promise<Guard['basis'] | null> => {
      const edge = value.name === null ? undefined : from.edges.find((one) => one.ref.startByte === value.name && one.resolution === 'resolved' && one.to?.includes('#'));
      if (edge) { const own = new Set<string>(); const basis = await basisOf(edge.to!, 2, own); for (const one of own) visited.add(one); return basis.length ? basis : null; }
      return value.param === null ? null : common(await passed(from.node.id, value.param, depth, checks));
    };
    for (const key of refusal.direct) {
      const param = facts.calls.find((call) => call.key === key)?.param;
      if (param) found.push(...(common(await passed(body.node.id, param, 3, checks)) ?? []));
    }
    // `requireRole(c, 'founder')`: the caller names who may pass, and the check only compares.
    const named = /\b(\w+)\.includes\([^)]*\brole\b/.exec(text)?.[1];
    const slot = named ? facts.params.indexOf(named) : -1;
    if (slot >= 0) {
      const lists = sites.filter((site) => site.to === body.node.id).map((site) => bodies.get(site.from)?.facts?.calls.find((call) => call.key === site.key)?.words.slice(slot, facts.rest && slot === facts.params.length - 1 ? undefined : slot + 1) ?? [null]);
      const written = lists.map((list) => (list.length && list.every((word) => word !== null) ? [...new Set(list)].sort().join(' ') : null));
      if (written.length && written[0] !== null && written.every((one) => one === written[0])) guard.allows = written[0]!.split(' ');
    }
    if (guard.kind === 'plan' || !found.length) continue;
    guard.basis = unique([...guard.basis, ...found]);
    guard.restsOn = [...new Set([...guard.restsOn, ...[...visited].filter((one) => !handlerIds.has(one)).flatMap((one) => [one, ...loader.constantsOf(read.get(one)!)])])].sort();
  }
  const effectPath = new Map<Effect, string[]>();
  for (const effect of effects) {
    const run = firstRun.get(effect.in)!;
    effect.order = [...run.order, effect.order.at(-1)!];
    effectPath.set(effect, [...run.path, effect.in]);
  }
  /** The write stands in a branch that leaves, so what comes after that branch never follows it. */
  // `diverted` answers that for two places on the way through the handler.
  /** Both stand in one loop, so a later turn of the guard comes after an earlier write. */
  const diverted = (write: number[], other: number[], path: string[], otherPath: string[]): boolean => {
    for (let i = 0; i < path.length && path[i] === otherPath[i]; i += 1) {
      const [x, y] = [write[i + 1], other[i + 1]];
      if (x === undefined || y === undefined) return false;
      if (x === y) continue;
      if ((bodies.get(path[i]!)?.facts?.leaves ?? []).some((branch) => branch.startByte <= x && x <= branch.endByte && !(branch.startByte <= y && y <= branch.endByte))) return true;
      // A helper that writes and then throws ends its callers too, if none of them catches it.
      return path.slice(i + 1).some((id, k) => done.get(id)?.caught === false && (bodies.get(id)?.facts?.throwing ?? []).some((branch) => branch.startByte <= write[i + k + 2]! && write[i + k + 2]! <= branch.endByte));
    }
    return false;
  };
  const share = (a: number[], b: number[], path: string[], other: string[]): boolean => {
    for (let i = 0; i < path.length && path[i] === other[i]; i += 1) {
      const [x, y] = [a[i + 1], b[i + 1]];
      if (x === undefined || y === undefined) return false;
      if ((bodies.get(path[i]!)?.facts?.loops ?? []).some((loop) => loop.startByte <= Math.min(x, y) && loop.endByte >= Math.max(x, y))) return true;
      if (x !== y) return false;
    }
    return false;
  };
  const writes = effects.filter((effect) => effect.kind === 'write' || effect.kind === 'notification').sort((a, b) => (before(a.order, b.order) ? -1 : 1));
  // A log or counter that middleware writes comes before every handler, so only the handler's own writes count here.
  const first = writes.find((effect) => effect.order[0]! >= 0);
  const clean = (order: number[], path: string[]): boolean => !writes.some((write) => write.order[0]! >= 0 && ((before(write.order, order) && !diverted(write.order, order, effectPath.get(write)!, path)) || share(order, write.order, path, effectPath.get(write)!)));
  for (const guard of guards) guard.beforeFirstWrite = first ? clean(guardOrder.get(guard.id)!, guardPath.get(guard.id)!) : null;
  guards.sort((a, b) => (before(guardOrder.get(a.id)!, guardOrder.get(b.id)!) ? -1 : 1));
  effects.sort((a, b) => (before(a.order, b.order) ? -1 : 1));

  const strong = guards.filter((guard) => ['authentication', 'authorization', 'plan'].includes(guard.kind));
  for (const exit of exits) {
    // A middleware that leaves early passes over its own later guards only. A handler passes over all that would come after.
    exit.skips = strong.filter((guard) => guard.reaches !== 'assumed' && (exit.phase === 'handler' ? guardOrder.get(guard.id)![0]! >= 0 : guardPath.get(guard.id)![0] === exit.in) && before(exit.order, guardOrder.get(guard.id)!)).map((guard) => guard.id);
    exit.beforeFirstWrite = first ? clean(exit.order, exit.path) : null;
  }
  exits.sort((a, b) => (before(a.order, b.order) ? -1 : 1));

  for (const guard of guards) link('guards', guard.in, view.route.id, guard.ref, `${guard.status}${guard.code ? ` ${guard.code}` : ''}`);
  for (const [id, visit] of done) if (visit.via && id !== visit.via && visit.chain.length) link('calls', visit.via, id, visit.chain.at(-1)!);
  const verbs = { read: 'reads', write: 'writes', notification: 'notifies', binding: 'uses', external: 'sends' } as const;
  for (const effect of effects) link(verbs[effect.kind], effect.in, effect.target === null ? null : `${effect.kind === 'binding' ? 'binding' : effect.kind === 'external' ? 'host' : 'table'}:${effect.target}`, effect.ref, effect.target === null ? 'the name is computed' : effect.basis);

  const tables = [...new Set(effects.filter((effect) => ['read', 'write', 'notification'].includes(effect.kind) && effect.target).map((effect) => effect.target!))].sort();
  const { idempotency, keys } = replay(graph, loader, effects, tables, [...bodies].filter(([id]) => id === view.route.id || handlers.some((edge) => edge.to === id)).map(([, body]) => body.facts?.text ?? '').join('\n'));
  if (idempotency.status === 'one-row') missing('a unique key keeps one row for each pair, and what else a repeated request does is not known', view.route.ref);
  if ((idempotency.status === 'none-found' || idempotency.status === 'internal') && writes.length) missing('no replay key was found for the writes; whether one is needed is not known', view.route.ref);

  // --- Tests and inputs ---------------------------------------------------

  const files = [...new Set([view.route.ref.path, ...done.keys()].map((id) => id.split('#')[0]!))].filter((path) => path === view.route.ref.path);
  const found = graph.applicableTests(files, 1);
  const tests = found.results.map((test) => ({ path: test.path, relation: test.relation, ref: test.ref }));
  for (const test of tests) link('tests', test.path, view.route.id, test.ref);
  if (!tests.length) missing('no test imports the route file', view.route.ref);

  const decisive = [...new Set(guards.flatMap((guard) => guard.restsOn))];
  for (const [id, body] of read) if (decisive.includes(id) && !bodies.has(id)) bodies.set(id, body);
  const constants: WorkflowTrace['inputs'] = [];
  for (const id of new Set([...[...bodies.values()].flatMap((body) => loader.constantsOf(body)), loader.errorTable])) { const text = await loader.constant(id); if (text !== null) constants.push({ kind: 'constant', id, digest: digestOf(text) }); }
  const held = new Set([...bodies.keys(), ...constants.map((item) => item.id)]);
  for (const guard of guards) guard.restsOn = guard.restsOn.filter((id) => held.has(id));

  const inputs: WorkflowTrace['inputs'] = [
    ...constants,
    { kind: 'route' as const, id: `${entry.method.toUpperCase()} ${entry.path}`, digest: digestRoute(answer.results) },
    ...[...bodies].map(([id, body]) => ({ kind: 'function' as const, id, digest: digestOf(body.facts?.text ?? body.node.ref.blob) })),
    ...tables.map((table) => ({ kind: 'schema' as const, id: table, digest: keys.get(table)! })),
    ...tests.map((test) => ({ kind: 'test' as const, id: test.path, digest: digestOf(test.ref.blob) })),
  ];
  inputs.sort((a, b) => (a.kind + a.id < b.kind + b.id ? -1 : 1));

  const trace: Omit<WorkflowTrace, 'digest'> = {
    schemaVersion: WORKFLOW_SCHEMA, repository: info.repository, commit: info.commit, graphDigest: info.digest,
    entry: { method: entry.method.toUpperCase(), path: entry.path },
    route: { id: view.route.id, path: view.path, status: view.route.status, ref: view.route.ref },
    frontend, middleware: view.middleware.map(({ target, pattern, text, applies, ref }) => ({ target, pattern, text, applies, ref })),
    guards, exits: exits.map(({ order: _, path: __, ...exit }) => exit), access: accessOf(guards, exits, [...unknown.keys()]), effects: effects.map(({ order: _, ...effect }) => effect), transitions: transitions(effects), idempotency,
    edges, tests, unknowns: [...unknown.values()].sort((a, b) => (a.what < b.what ? -1 : 1)), completeness: unknown.size ? 'partial' : 'complete', inputs,
  };
  return { ...trace, digest: digestOf(trace) };
}

/** Parts of Hono that never look at who asks. `cors` tells a browser what it may read, and `bodyLimit` refuses by size. */
const QUIET = /^pkg:hono#(?:cors|bodyLimit)$/;
/** A plain error is a fault of the program, unless its text is about who may do something. */
const ABOUT_ACCESS = /access|permi|allow|account|sign(?:ed)?[ -]?in|forbid|denied|unauthori|your|owner|member|role|only/i;
/** Unknowns that can hide a guard or its absence. */
const HIDES = /^(?!middleware from a package that sets)(?:middleware |a handler |a function |functions beyond|calls |a call whose|the URL also|the request is handed|a refusal is thrown|an answer whose status)/;
function accessOf(guards: Guard[], exits: Exit[], unknowns: string[]): Access {
  const missed = new Set(exits.flatMap((exit) => exit.skips));
  const state = (list: Guard[]): Access['authentication'] => {
    if (list.some((guard) => firm(guard) && !missed.has(guard.id))) return 'shown';
    return list.length ? 'partial' : 'not-shown';
  };
  const reached = guards.filter((guard) => guard.reaches !== 'assumed');
  const asks = reached.filter((guard) => guard.kind === 'authentication');
  const allows = reached.filter((guard) => guard.kind === 'authorization' || guard.kind === 'plan');
  // Refusing a support session says nothing about who else may pass. A 404 for a missing row and a 403 without a comparison are refusals, and no proof of who may pass.
  const based = allows.filter((guard) => guard.basis.some((item) => item.kind !== 'feature-flag' && item.kind !== 'support-session'));
  const count = (n: number, one: string): string[] => (n ? [`${n} ${one}`] : []);
  return {
    authentication: state(asks), authorization: based.length ? state(based) : allows.length ? 'partial' : 'not-shown',
    basis: [...new Set(based.filter((guard) => firm(guard) && !missed.has(guard.id)).flatMap((guard) => guard.basis.map((item) => item.kind)))].sort(),
    limits: [
      ...count(allows.length - based.length, 'authorization refusal(s) show nothing that they compare'),
      ...count([...asks, ...allows].filter((guard) => guard.conditional).length, 'access guard(s) run in some branches only'),
      ...count([...asks, ...allows].filter((guard) => guard.avoidable).length, 'access guard(s) run only for what the caller chooses to send'),
      ...count([...asks, ...allows].filter((guard) => guard.reaches === 'caught').length, 'access guard(s) can be swallowed by a catch'),
      ...count(guards.filter((guard) => guard.reaches === 'assumed' && ['authentication', 'authorization', 'plan'].includes(guard.kind)).length, 'access refusal(s) in helpers whose use was not followed'),
      ...count(based.filter((guard) => guard.beforeFirstWrite === false).length, 'authorization guard(s) come after the first write'),
      ...count(exits.filter((exit) => exit.skips.length && !exit.passes).length, 'early answer(s) come before an access guard'),
      ...count(exits.filter((exit) => exit.skips.length && exit.passes).length, 'place(s) where middleware passes a request on before its own check'),
      ...unknowns.filter((what) => HIDES.test(what)).sort(),
    ],
  };
}
/** Every request that comes this far meets the refusal, and the caller gets it. */
const firm = (guard: Guard): boolean => guard.reaches === 'answered' && !guard.conditional && !guard.avoidable;

/** Authority facts written in the refusing condition itself. */
function conditionBasis(node: SymbolNode, facts: FunctionFacts, refusal: RefusalFact): Guard['basis'] {
  if (refusal.condition === null) return [];
  const text = refusal.condition;
  const ref = (at: Place): SourceRef => ({ ...node.ref, startLine: at.startLine, endLine: at.endLine, startByte: at.startByte, endByte: at.endByte });
  // The mark must stand close before the refusal and be named in its condition.
  const near = (at: Place): boolean => at.startByte <= refusal.place.startByte && at.startLine >= refusal.place.startLine - 12;
  return [
    ...(/\.role\b/.test(text) ? facts.roles.filter((role) => near(role.place)).slice(-1).map((role) => ({ kind: 'role' as const, detail: role.literals.join(', '), ref: ref(role.place) })) : []),
    ...facts.marks.filter((mark) => near(mark.place) && (mark.held === null ? text.includes(mark.text) : new RegExp(`\\b${mark.held}\\b`).test(text))).slice(-2).map((mark) => ({ kind: mark.name, detail: mark.text, ref: ref(mark.place) })),
  ];
}
/** What every caller's check compares. A kind that only some of them compare is not shown. */
function common(lists: Guard['basis'][] | null): Guard['basis'] | null {
  if (!lists?.length) return null;
  const kept = lists.flat().filter((item) => lists.every((list) => list.some((other) => other.kind === item.kind)));
  return kept.length ? kept : null;
}
function unique(basis: Guard['basis']): Guard['basis'] {
  const seen = new Set<string>();
  return basis.filter((item) => { const key = `${item.kind} ${item.ref.path}:${item.ref.startByte}`; if (seen.has(key)) return false; seen.add(key); return true; }).slice(0, 12);
}
function nextVisit(visit: Visit, call: CallFact, edge: GraphEdge, decides: boolean, ref: SourceRef, async: boolean, catchers: (string | null)[]): Visit {
  // A result that is returned, or that a refusing condition reads, reaches the caller. Any other use is not followed.
  const used = decides || call.returned ? (visit.used === null ? 'answered' : visit.used) : 'assumed';
  return { id: edge.to!, depth: visit.depth + 1, order: [...visit.order, call.place.endByte], chain: [...visit.chain, ref], conditional: visit.conditional || call.conditional, caught: visit.caught || call.caught || catchers.includes(null), resumes: visit.resumes || call.resumes || ((call.caught || catchers.length > 0) && visit.used !== null), catchers: [...catchers.filter((id) => id !== null), ...visit.catchers],
    // Only an async function rejects. A plain one throws at once, waited for or not.
    lost: visit.lost || (call.floating && async), path: [...visit.path, visit.id], used, via: visit.id, decides: null };
}

function transitions(effects: Effect[]): Transition[] {
  return effects.filter((effect) => effect.kind === 'write' && effect.target !== null).map((effect) => ({
    table: effect.target!, phase: effect.phase, op: effect.op as Transition['op'], columns: effect.set,
    compareAndSet: effect.op === 'insert' ? [] : effect.where.filter((column) => effect.set.includes(column) || /(?:^|_)(?:status|state|revision|version|assignment_uid)$/.test(column)),
    scopedBy: (effect.op === 'insert' ? [] : effect.where).filter((column) => PERSON.test(column) || PROJECT.test(column) || /sponsor/.test(column)), effect: effect.id,
  }));
}

export const schemaDigest = (graph: GraphQueries, table: string): string => {
  const ddl = graph.tableHistory(table).results.filter((edge) => ['creates', 'alters', 'drops'].includes(edge.kind)).map((edge) => [edge.kind, edge.label, edge.reason, edge.ref.path, edge.ref.blob]);
  return digestOf([ddl, graph.tableKeys(table).results.filter((edge) => edge.from === `table:${table}`).map((edge) => [edge.kind, edge.label])]);
};
export const routeDigest = (graph: GraphQueries, entry: { method: string; path: string }): string => digestRoute(graph.route(entry.method, entry.path).results);
function digestRoute(results: RouteView[]): string {
  return digestOf(results.map((view) => [view.route.id, view.path, view.route.status, view.middleware.map((use) => [use.pattern, use.text, use.target, use.applies]), view.handlers.map((edge) => edge.to), view.callers.map((edge) => [edge.from, edge.label])]));
}

function replay(graph: GraphQueries, loader: Loader, effects: Effect[], tables: string[], handler: string): { idempotency: Idempotency; keys: Map<string, string> } {
  const written = new Set(effects.filter((effect) => effect.kind === 'write').map((effect) => effect.target));
  const proven: Idempotency['keys'] = [];
  const loose: Idempotency['keys'] = [];
  for (const table of tables) {
    if (!written.has(table)) continue;
    const uses = effects.filter((effect) => effect.target === table && [...effect.where, ...effect.set].some((column) => REPLAY.test(column)));
    if (!uses.length) continue;
    const read = uses.find((effect) => effect.op === 'select' && effect.where.some((column) => REPLAY.test(column)));
    const covering = graph.tableKeys(table).results.filter((edge) => edge.kind === 'unique' && edge.from === `table:${table}` && columnsOf(edge.label).some((column) => REPLAY.test(column)));
    for (const edge of covering) proven.push({ table, columns: columnsOf(edge.label), ref: edge.ref, readAt: read?.ref ?? null });
    if (!covering.length) loose.push({ table, columns: [...new Set(uses.flatMap((effect) => [...effect.where, ...effect.set]).filter((column) => REPLAY.test(column)))], ref: uses[0]!.ref, readAt: read?.ref ?? null });
  }
  // One row for each person and record: a second insert of the same pair is refused by the database, whatever the code does with that.
  // Rows that helpers far from the handler keep, such as a budget, say nothing about the request. An upsert changes the row again.
  const single = tables.flatMap((table) => {
    const inserted = effects.filter((effect) => effect.kind === 'write' && effect.op === 'insert' && effect.target === table && !effect.partial && effect.conflict !== 'update' && effect.chain.length <= 1);
    return graph.tableKeys(table).results.filter((edge) => edge.kind === 'unique' && edge.from === `table:${table}` && !/ partial index$/.test(edge.label)).map((edge) => ({ edge, columns: columnsOf(edge.label) }))
      .filter(({ columns }) => columns.some((column) => PERSON.test(column) || PROJECT.test(column) || PARTY.test(column)) && !columns.some((column) => MADE.test(column)) && inserted.some((effect) => columns.every((column) => effect.set.includes(column))))
      .map(({ edge, columns }) => ({ table, columns, ref: edge.ref, readAt: null }));
  });
  const asked = ASKS.test(handler);
  if (!(proven.length && asked) && single.length) return { idempotency: { status: 'one-row', keys: single }, keys: new Map(tables.map((table) => [table, loader.schema(table)])) };
  return { idempotency: proven.length ? { status: asked ? 'proven' : 'internal', keys: proven } : loose.length ? { status: 'unproven', keys: loose } : { status: 'none-found', keys: [] }, keys: new Map(tables.map((table) => [table, loader.schema(table)])) };
}
const columnsOf = (label: string): string[] => (/^\(([^)]*)\)/.exec(label)?.[1] ?? '').split(', ').map((name) => name.toLowerCase());

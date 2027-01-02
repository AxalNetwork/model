/**
 * What a change of the D1 schema does to the Worker (#98).
 *
 * It compares the schema that the files of two commits declare, checks the statements of both Workers against both
 * schemas, and follows what breaks to routes, guards and tests. No database is opened and no SQL is run. A finding is
 * about the declared schema: what production holds is not known here.
 */
import ts from 'typescript';
import { AxalError, digestOf } from '#shared';
import type { CommitSha, Digest, Manifest, SourceRef } from '../../mirror/index.ts';
import type { GraphQueries } from '../contract.ts';
import { rankTests, type RankedChange, type RankedTest, type Step } from '../rank.ts';
import { HOLE, looksLikeSql } from '../extract/sql.ts';
import { Positions } from '../facts.ts';
import type { SourceReader } from '../scans.ts';
import { bindingOf, consumersOf, fieldsOf, Sources, type Consumer, type Pieces } from './consumers.ts';
import { diffSchemas, type SchemaChangeKind, type SchemaDifference } from './diff.ts';
import { orderMigrations, replaySchema, type DatabaseRule, type GapCode, type Schema } from './history.ts';
import { checkStatement, type ColumnUse, type Problem, type StatementCheck } from './statement.ts';

export const SCHEMA_IMPACT = 'axal.schema-impact/1' as const;
/**
 * `definite`: SQLite refuses the statement on that schema. `probable`: it runs, or a part that is not known may save it,
 * and what it gives can differ. `unknown`: the text does not say whether it meets the change. `unsupported`: the change
 * itself could not be read.
 */
export type FindingClass = 'definite' | 'probable' | 'unknown' | 'unsupported';
export const FINDING_CLASSES: FindingClass[] = ['definite', 'probable', 'unknown', 'unsupported'];
export type Side = 'base' | 'candidate';

export interface SchemaChangeView { id: string; database: string; kind: SchemaChangeKind; table: string; name: string | null; to: string | null; detail: string; definition: SourceRef; was: SourceRef | null }
export interface RouteReach { method: string; path: string; route: string; /** Uses from the statement up to the route. */ chain: Step[]; frontend: { symbol: string; ref: SourceRef }[] }
/** A refusal of a route, as the workflow tracer reads it. */
export interface BoundaryGuard { text: string; kind: string; /** What it compares: a role, a person, a project, a sponsor. */ basis: string[]; ref: SourceRef; /** Functions it rests on. */ functions: string[]; /** Places it reads. */ places: SourceRef[] }
export interface RouteBoundary { workflow: string | null; authentication: string; authorization: string; guards: BoundaryGuard[]; limits: string[] }
/** Reads the guards of a route. `src/workflows/map` has one; without it the report says that no guard was read. */
export type BoundaryReader = (method: string, path: string) => Promise<RouteBoundary | null>;

export interface SchemaFinding {
  id: string;
  class: FindingClass;
  /** Ids of the schema changes it comes from. Empty when no change explains it: the migration itself, or a statement that is new in the candidate and does not fit. */
  changes: string[];
  database: string;
  /** Which Worker on which schema. */
  worker: Side | 'both';
  schema: Side;
  what: string;
  consumer: { symbol: string; ref: SourceRef; kind: 'statement' | 'field' | 'view' | 'trigger' | 'migration'; role: ColumnUse['role'] | null; text: string | null };
  /** SQLite cannot return any row from this SELECT on the stated schema. The caller's fallback is separate. */
  queryResult?: 'no-rows-query-error';
  definition: SourceRef | null;
  routes: RouteReach[];
  /** Guards of those routes that rest on the consumer: a break here changes who is let in or refused. */
  decides: { method: string; path: string; workflow: string | null; guard: string; basis: string[]; ref: SourceRef }[];
}
/** A call of `prepare` or `exec` whose SQL is not written where it can be read. Nothing was compared for it. */
export interface UntoldSql { worker: Side; database: string; /** The schemas that lack something or changed, so that the statement may not fit. */ schemas: Side[]; ref: SourceRef }
export type AdviceKind = 'tenant-scope' | 'nullability' | 'write-order' | 'rollback' | 'query-plan';
export interface Advice { kind: AdviceKind; text: string; findings: string[]; refs: SourceRef[] }
export interface Combination { worker: Side; schema: Side; definite: number; probable: number; /** `fits` only when nothing definite, probable or unknown was found, and each statement was read or cannot meet a change. */ verdict: 'breaks' | 'at-risk' | 'fits' }

export interface SchemaImpact {
  schemaVersion: typeof SCHEMA_IMPACT;
  repository: string;
  base: { commit: CommitSha; graphDigest: Digest; manifestDigest: Digest };
  candidate: { commit: CommitSha; graphDigest: Digest; manifestDigest: Digest };
  databases: { database: string; statedIn: string; bindings: DatabaseRule['bindings']; files: { base: number; candidate: number }; tables: { base: number; candidate: number }; newMigrations: string[] }[];
  changes: SchemaChangeView[];
  findings: SchemaFinding[];
  untold: UntoldSql[];
  combinations: Combination[];
  /** The order that no combination above breaks, or the reason there is none. */
  sequence: string[];
  advice: Advice[];
  tests: { first: RankedTest[]; others: number; scope: string };
  gaps: { code: GapCode | 'not-followed' | 'guards-not-read' | 'other-language'; detail: string; ref: SourceRef | null }[];
  counts: Record<FindingClass, number>;
  digest: Digest;
}

export interface ImpactSide { graph: GraphQueries; manifest: Manifest; source: SourceReader }
export interface ImpactOptions {
  rules: readonly DatabaseRule[];
  boundaries?: BoundaryReader;
  /** Checks every statement of every Worker, not only those in files that name a changed table. The findings are the same. */
  everything?: boolean;
  maxRoutes?: number;
  tests?: number;
}

const HOLDER = /(?:^|_)(?:user|owner|sponsor|founder|partner|investor|advisor|member|tenant|org|organisation|organization|company|project|venture|fund|account|team|created|uploaded)(?:_\w+)?_(?:id|uid|email)$|^(?:user|owner|tenant|project|created_by|owner_id)$/;
const lowSpan = (ref: SourceRef): string => `${ref.path}:${ref.startByte}-${ref.endByte}`;
/** A column name in at most this many tables is looked up in all code. */
const RARE = 3;
const overlaps = (a: SourceRef, b: SourceRef): boolean => a.path === b.path && a.startByte < b.endByte && b.startByte < a.endByte;
const squeeze = (text: string): string => { const one = text.replace(/\u0001+/g, '…').replace(/\s+/g, ' ').trim(); return one.length > 180 ? `${one.slice(0, 179)}…` : one; };

/** One text for all of them, so that a report can count them. */
export const COMPUTED = 'names its table at run time, so it may meet any of the changes';

interface Loaded { side: Side; graph: GraphQueries; sources: Sources; schema: Schema; files: string[]; statements: { consumer: Consumer }[] }
type Draft = Omit<SchemaFinding, 'id' | 'routes' | 'decides'>;

/** Uses upwards from one symbol until a route, breadth first. */
function routesOf(graph: GraphQueries, symbol: string, limit: number): { routes: { id: string; chain: Step[] }[]; cut: boolean } {
  const routes: { id: string; chain: Step[] }[] = [];
  const seen = new Map<string, Step[]>([[symbol, []]]);
  let frontier = [symbol];
  if (symbol.includes('#route:')) return { routes: [{ id: symbol, chain: [] }], cut: false };
  let cut = false;
  for (let step = 0; step < 10 && frontier.length; step += 1) {
    const next: string[] = [];
    for (const id of frontier) for (const use of graph.usersOf(id).results) {
      if (use.test || seen.has(use.from) || use.kind === 'requests' || use.kind === 'reads' || use.kind === 'writes') continue;
      if (routes.length >= limit || seen.size > 3000) { cut = true; continue; }
      const chain = [...seen.get(id)!, { at: use.from, edge: use.kind, ref: use.ref }];
      seen.set(use.from, chain);
      if (use.from.includes('#route:')) routes.push({ id: use.from, chain }); else if (use.from.includes('#')) next.push(use.from);
    }
    frontier = next;
  }
  return { routes, cut: cut || frontier.length > 0 };
}

/** The changes a problem comes from: those of its table and column first, then those of its table. */
function causes(problem: { table: string | null; column: string | null; kind: Problem['kind']; among?: string[] | undefined; via?: string | undefined }, changes: SchemaDifference[], /** What the statement names. A column that a view lacks comes without the name of the view. */ named: readonly string[] = []): SchemaDifference[] {
  const names = new Set((problem.column ?? '').split(', '));
  const at = changes.filter((change) => (problem.table === null ? !problem.among || problem.among.includes(change.table) || problem.among.includes(change.to ?? '') : change.table === problem.table || change.to === problem.table) && change.kind !== 'table-added');
  const exact = at.filter((change) => (change.name !== null && (names.has(change.name) || (change.to !== null && names.has(change.to)))) || (problem.column === null && change.name === null));
  if (exact.length) return exact;
  const kinds: Partial<Record<Problem['kind'], SchemaChangeKind[]>> = { 'conflict-target-missing': ['unique-dropped'], 'insert-count': ['column-added', 'column-dropped'], 'index-missing': ['index-dropped', 'unique-dropped'], 'parent-missing': ['table-dropped', 'table-renamed'], 'view-write': ['view-added', 'trigger-dropped'], 'view-circular': ['view-added', 'view-changed', 'table-renamed'], 'column-count': ['column-added', 'column-dropped', 'view-changed'], 'insert-omits-required': ['column-added', 'not-null-added', 'default-removed'], 'table-missing': ['table-dropped', 'table-renamed'] };
  // A view that went, or was made again as something else, can lack the name itself and each of its columns.
  const near = at.filter((change) => (kinds[problem.kind]?.includes(change.kind) ?? change.kind.startsWith('column')) || ((change.kind === 'view-dropped' || change.kind === 'view-changed') && (problem.table !== null || named.includes(change.table))));
  // What is written in a new or changed view or trigger comes with it, also when the table that it names never changed.
  return near.length ? near : changes.filter((change) => ['view-added', 'view-changed', 'trigger-added', 'trigger-changed'].includes(change.kind) && problem.via === `${change.kind.split('-')[0]} ${change.name}`);
}

const SAY: Record<Problem['kind'], (problem: Problem) => string> = {
  'table-missing': (one) => `names the table ${one.table}, which is not there`,
  'column-missing': (one) => `names ${one.table ?? 'a column'}${one.table ? '.' : ' '}${one.column}, which is not there`,
  'insert-omits-required': (one) => `adds a row to ${one.table} without ${one.column}, which is required and has no default`,
  'insert-count': (one) => `adds a row to ${one.table} without naming columns, and the number of values no longer fits`,
  'conflict-target-missing': (one) => `uses ON CONFLICT(${one.column}) on ${one.table}, and no unique key covers it`,
  'column-ambiguous': (one) => `names ${one.column}, which ${one.among && one.among.length > 1 ? `${one.among.join(' and ')} have` : 'more than one table has'}`,
  'column-count': (one) => `joins or names results${one.table ? ` of ${one.table}` : ''} with another number of columns`,
  'generated-write': (one) => `writes ${one.table}.${one.column}, which is generated`,
  'view-write': (one) => `writes to the view ${one.table}, and no trigger takes the write`,
  'view-circular': (one) => `reads the view ${one.table}, which reads itself`,
  'parent-missing': (one) => `writes a row with a key to ${one.table}, which is not there, and SQLite refuses it if the database enforces foreign keys, as D1 does`,
  'index-missing': (one) => `asks for an index of ${one.table ?? 'a table'} that is not there`,
};

type Text = ts.Expression | undefined;
const bare = (node: Text): Text => { let now = node; while (now && (ts.isParenthesizedExpression(now) || ts.isAsExpression(now) || ts.isSatisfiesExpression(now) || ts.isNonNullExpression(now) || ts.isTypeAssertionExpression(now))) now = now.expression; return now; };
const namesOf = (name: ts.BindingName): string[] => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((item) => (ts.isBindingElement(item) ? namesOf(item.name) : [])));
/** What a name holds: one value, or each member of a list. */
interface Holds { value: Text; each: boolean; path: string }

/**
 * Finds the calls whose SQL text cannot be read: a parameter, a joined list, a text that grows in a `let`. It reads syntax only, so
 * a text that comes from a function counts as not read. A text with a part that is put in is read, and is judged with the others.
 */
class Untold {
  private readonly files = new Map<string, ts.SourceFile | null>();
  private readonly sources: Sources;
  constructor(sources: Sources) { this.sources = sources; }
  private file(path: string): ts.SourceFile | null {
    let file = this.files.get(path);
    if (file === undefined) { const text = this.sources.text(path); this.files.set(path, file = text === null ? null : ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)); }
    return file;
  }
  private holds(id: ts.Identifier, path: string): Holds | null {
    for (let at: ts.Node = id.parent; at; at = at.parent) {
      if (ts.isFunctionLike(at)) {
        const index = at.parameters.findIndex((one) => namesOf(one.name).includes(id.text));
        if (index >= 0) { const call = at.parent; return index === 0 && ts.isIdentifier(at.parameters[0]!.name) && ts.isCallExpression(call) && call.arguments[0] === at && ts.isPropertyAccessExpression(call.expression) && ['map', 'forEach', 'flatMap'].includes(call.expression.name.text) ? { value: call.expression.expression, each: true, path } : null; }
      } else if (ts.isForOfStatement(at) && ts.isVariableDeclarationList(at.initializer) && at.initializer.declarations.some((one) => namesOf(one.name).includes(id.text))) return ts.isIdentifier(at.initializer.declarations[0]!.name) && at.initializer.flags & ts.NodeFlags.Const ? { value: at.expression, each: true, path } : null;
      else if (ts.isSourceFile(at) || ts.isBlock(at) || ts.isModuleBlock(at) || ts.isCaseOrDefaultClause(at)) {
        for (const statement of at.statements) {
          if (ts.isVariableStatement(statement)) for (const one of statement.declarationList.declarations) if (namesOf(one.name).includes(id.text)) return ts.isIdentifier(one.name) && statement.declarationList.flags & ts.NodeFlags.Const ? { value: one.initializer, each: false, path } : null;
          if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) for (const one of statement.importClause.namedBindings.elements) if (one.name.text === id.text) return this.exported(path, statement.moduleSpecifier.text, (one.propertyName ?? one.name).text);
        }
      }
    }
    return null;
  }
  private exported(from: string, specifier: string, name: string): Holds | null {
    if (!specifier.startsWith('.')) return null;
    const parts = from.split('/').slice(0, -1);
    for (const part of specifier.split('/')) if (part === '..') parts.pop(); else if (part !== '.') parts.push(part);
    const at = parts.join('/');
    const path = [at, `${at}.ts`, `${at}.js`, at.replace(/\.js$/, '.ts'), `${at}/index.ts`].find((one) => this.sources.text(one) !== null);
    for (const statement of path ? this.file(path)!.statements : []) if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) for (const one of statement.declarationList.declarations) if (ts.isIdentifier(one.name) && one.name.text === name) return { value: one.initializer, each: false, path: path! };
    return null;
  }
  /** Something is put into the list or the object after it was made, so what it was made with does not tell what it holds. */
  private filled(id: ts.Identifier, ...paths: string[]): boolean {
    const name = id.text.replaceAll('$', '\\$');
    const later = new RegExp(`(?<![\\w$.])${name}\\s*(?:\\.\\s*(?:push|unshift|splice|fill|copyWithin)\\b|(?:\\.\\s*[\\w$]+|\\[[^\\]]*\\])\\s*(?:\\+|\\?\\?|\\|\\||&&)?=(?![=>]))|\\bassign\\s*\\(\\s*${name}(?![\\w$])`);
    return paths.some((path) => later.test(this.sources.text(path) ?? ''));
  }
  private object(node: Text, path: string): { value: ts.ObjectLiteralExpression; path: string } | null {
    const at = bare(node);
    const held = at && ts.isIdentifier(at) ? this.holds(at, path) : null;
    const value = held && !held.each && !this.filled(at as ts.Identifier, path, held.path) ? bare(held.value) : undefined;
    return value && ts.isObjectLiteralExpression(value) ? { value, path: held!.path } : null;
  }
  private members(node: Text, path: string, depth: number): boolean {
    const at = bare(node);
    if (!at || depth < 0) return false;
    if (ts.isArrayLiteralExpression(at)) return at.elements.length > 0 && at.elements.every((one) => this.known(one, path, depth - 1));
    const held = ts.isIdentifier(at) ? this.holds(at, path) : null;
    return held !== null && !held.each && !this.filled(at as ts.Identifier, path, held.path) && this.members(held.value, held.path, depth - 1);
  }
  private known(node: Text, path: string, depth = 6): boolean {
    const at = bare(node);
    if (!at || depth < 0) return false;
    if (ts.isConditionalExpression(at)) return this.known(at.whenTrue, path, depth - 1) && this.known(at.whenFalse, path, depth - 1);
    if (ts.isIdentifier(at)) { const held = this.holds(at, path); return held !== null && (held.each ? this.members(held.value, held.path, depth - 1) : this.known(held.value, held.path, depth - 1)); }
    if (ts.isPropertyAccessExpression(at)) {
      const held = this.object(at.expression, path);
      const field = held?.value.properties.find((one) => one.name !== undefined && (ts.isIdentifier(one.name) || ts.isStringLiteral(one.name)) && one.name.text === at.name.text);
      return field !== undefined && ts.isPropertyAssignment(field) && !held!.value.properties.some(ts.isSpreadAssignment) && this.known(field.initializer, held!.path, depth - 1);
    }
    const text = (one: Text): string => {
      const part = bare(one);
      if (part && ts.isStringLiteralLike(part)) return part.text;
      if (part && ts.isTemplateExpression(part)) return part.head.text + part.templateSpans.map((span) => HOLE + span.literal.text).join('');
      return part && ts.isBinaryExpression(part) && part.operatorToken.kind === ts.SyntaxKind.PlusToken ? text(part.left) + text(part.right) : HOLE;
    };
    const sql = text(at);
    return looksLikeSql(sql) || /^\s*PRAGMA\b/i.test(sql);
  }
  in(path: string, names: ReadonlySet<string>): { receiver: string; ref: SourceRef }[] {
    if (!/\.\s*(?:prepare|exec)\b/.test(this.sources.text(path) ?? '')) return [];
    // Syntax trees of a whole Worker would take gigabytes, so only a few stay.
    if (this.files.size > 50) this.files.clear();
    const file = this.file(path)!;
    const positions = new Positions(file.text);
    const out: { receiver: string; ref: SourceRef }[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length) {
        const receiver = node.expression.expression.getText(file).replace(/\s+/g, '').slice(0, 80);
        const own = receiver.slice(receiver.lastIndexOf('.') + 1);
        // `exec` is also what a regular expression does, so there the receiver has to look like a database.
        if ((node.expression.name.text === 'prepare' || (node.expression.name.text === 'exec' && (names.has(own) || /^(?:db|database)$/i.test(own)))) && !this.known(node.arguments[0], path)) out.push({ receiver, ref: this.sources.ref(path, positions.span(node.getStart(file), node.getEnd())) });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return out;
  }
}

export async function schemaImpact(base: ImpactSide, candidate: ImpactSide, options: ImpactOptions): Promise<SchemaImpact> {
  for (const side of [base, candidate]) if (side.graph.info().commit !== side.manifest.commit || side.graph.info().manifestDigest !== side.manifest.digest) throw new AxalError('GRAPH_COMMIT_MISMATCH', 'a graph and its manifest are of different commits');
  if (base.manifest.repository !== candidate.manifest.repository) throw new AxalError('GRAPH_REPOSITORY_MISMATCH', `${base.manifest.repository} and ${candidate.manifest.repository}`);
  if (!options.rules.length) throw new AxalError('INVALID_INPUT', 'no database is described');
  const all: Record<Side, Sources> = { base: new Sources(base.manifest, base.source), candidate: new Sources(candidate.manifest, candidate.source) };
  const out = { databases: [] as SchemaImpact['databases'], changes: [] as SchemaChangeView[], gaps: [] as SchemaImpact['gaps'], drafts: [] as Draft[], untold: [] as UntoldSql[] };
  const pieces: Pieces = new Map();
  const silent: Record<Side, Untold> = { base: new Untold(all.base), candidate: new Untold(all.candidate) };
  const touched = new Set<string>();
  const planOnly: { change: string; ref: SourceRef }[] = [];
  const tightened: { change: string; ref: SourceRef; text: string }[] = [];

  for (const rule of [...options.rules].sort((a, b) => (a.database < b.database ? -1 : 1))) {
    const load = async (side: Side, graph: GraphQueries): Promise<Loaded> => {
      const sources = all[side];
      const paths = sources.manifest.entries.filter((entry) => (entry.path.startsWith(`${rule.migrations}/`) && entry.path.endsWith('.sql')) || entry.path === rule.baseline?.path).map((entry) => entry.path);
      await sources.load(paths);
      const { schema, files } = replaySchema(rule, paths.flatMap((path) => { const text = sources.text(path); return text === null ? [] : [{ path, text }]; }));
      return { side, graph, sources, schema, files, statements: [] };
    };
    const [from, to] = [await load('base', base.graph), await load('candidate', candidate.graph)];
    const gap = (code: SchemaImpact['gaps'][number]['code'], detail: string, ref: SourceRef | null): void => { out.gaps.push({ code, detail: `${rule.database}: ${detail}`, ref }); };
    /** Tables whose history was rewritten, so a database that already ran the old text does not have the new shape. */
    const rewritten = new Map<string, string>();
    const had = new Set(from.files);
    for (const path of from.files) {
      const now = to.sources.entry(path);
      if (now && now.blob === from.sources.entry(path)!.blob) continue;
      gap(now ? 'modified-migration' : 'removed-migration', `${path} was ${now ? 'edited' : 'removed'} after it was committed. A database that ran it keeps the old result`, now ? to.sources.ref(path, [1, 1, 0, 0]) : from.sources.ref(path, [1, 1, 0, 0]));
      for (const one of [from, to]) for (const edge of one.graph.info() && one.sources.entry(path) ? one.graph.schemaOf(path) : []) if (edge.to) rewritten.set(edge.to.replace(/^\w+:/, ''), path);
    }
    const added = to.files.filter((path) => !had.has(path));
    const last = orderMigrations(from.files.filter((path) => path !== rule.baseline?.path)).at(-1);
    for (const path of added) if (last && path !== rule.baseline?.path && orderMigrations([last, path])[0] === path) gap('unordered-migration', `${path} sorts before ${last}, which is there already. A database that has run the later one gets this one after it`, to.sources.ref(path, [1, 1, 0, 0]));
    for (const one of to.schema.gaps) {
      const old = from.schema.gaps.some((other) => other.code === one.code && other.detail === one.detail && other.origin?.path === one.origin?.path && other.origin?.at.start === one.origin?.at.start);
      const ref = one.origin ? to.sources.origin(one.origin) : null;
      if (old && one.code !== 'baseline-unknown') continue;
      gap(one.code, one.detail, ref);
      if (one.code === 'unsupported-sql' || one.code === 'does-not-apply' || one.code === 'may-not-apply') out.drafts.push({ class: one.code === 'unsupported-sql' ? 'unsupported' : one.code === 'does-not-apply' ? 'definite' : 'probable', changes: [], database: rule.database, worker: 'candidate', schema: 'candidate', what: one.code === 'unsupported-sql' ? `${one.detail}: what it does to ${one.table ?? 'the schema'} is not known` : `the migration ${one.code === 'does-not-apply' ? 'does not apply' : 'may not apply'}: ${one.detail}`, consumer: { symbol: one.origin!.path, ref: ref!, kind: 'migration', role: null, text: null }, definition: ref });
    }
    const differences = diffSchemas(from.schema, to.schema);
    const idOf = new Map(differences.map((change) => [change, digestOf([rule.database, change.kind, change.table, change.name, change.to]).slice(7, 19)]));
    for (const change of differences) out.changes.push({ id: idOf.get(change)!, database: rule.database, kind: change.kind, table: change.table, name: change.name, to: change.to, detail: change.detail, definition: to.sources.entry(change.origin.path) ? to.sources.origin(change.origin) : from.sources.origin(change.origin), was: change.was ? from.sources.origin(change.was) : null });
    out.databases.push({ database: rule.database, statedIn: rule.statedIn, bindings: rule.bindings, files: { base: from.files.length, candidate: to.files.length }, tables: { base: from.schema.tables.size, candidate: to.schema.tables.size }, newMigrations: added });
    for (const path of added) touched.add(path);
    const tables = new Set(differences.flatMap((change) => (change.to && change.kind === 'table-renamed' ? [change.table, change.to] : change.to && change.kind.startsWith('foreign-key-') ? [change.table, change.to, ...(from.schema.tables.get(change.table)?.foreign.filter((key) => key.columns.join(', ') === change.name).map((key) => key.to) ?? [])] : [change.table])));

    // A row of a table with a key to one that went or lost its key is refused, so who writes that table matters too.
    const parents = new Set(differences.filter((change) => ['table-dropped', 'table-renamed', 'column-dropped', 'column-renamed', 'unique-dropped'].includes(change.kind)).flatMap((change) => (change.kind === 'table-renamed' ? [change.table, change.to!] : [change.table])));
    const children = [from.schema, to.schema].flatMap((schema) => [...schema.tables].filter(([, table]) => table.foreign.some((key) => parents.has(key.to))).map(([name]) => name));
    const objects = [...new Set([...[...tables, ...children].map((name) => `table:${name}`), ...differences.filter((change) => change.kind.startsWith('view-')).map((change) => `view:${change.name}`)])];

    // Statements: a file matters when it names a changed table or view, or a table that is computed. What the commit itself
    // changed is read too, because a new statement can be wrong without any change of the schema.
    const roots = [...new Set(rule.bindings.map((binding) => binding.sources))];
    for (const one of [from, to]) {
      const inside = (path: string): boolean => roots.some((root) => path.startsWith(root)) && one.sources.entry(path)?.role !== 'test';
      const files = new Set<string>();
      if (options.everything) for (const entry of one.sources.manifest.entries) { if (inside(entry.path)) files.add(entry.path); }
      else {
        for (const object of objects) for (const use of one.graph.usersOf(object).results) if (inside(use.path)) files.add(use.path);
        const other = one === from ? to : from;
        for (const entry of one.sources.manifest.entries) if (inside(entry.path) && other.sources.entry(entry.path)?.blob !== entry.blob) files.add(entry.path);
        if (differences.length) for (const edge of one.graph.unresolved('reads').concat(one.graph.unresolved('writes'))) if (inside(edge.ref.path)) files.add(edge.ref.path);
      }
      const sorted = [...files].sort();
      await one.sources.load(sorted);
      for (const path of sorted) for (const consumer of consumersOf(one.sources, path, rule, options.rules, pieces)) one.statements.push({ consumer });
    }
    if (differences.length) for (const one of [from, to]) {
      const paths = one.sources.manifest.entries.filter((entry) => roots.some((root) => entry.path.startsWith(root)) && entry.role !== 'test' && entry.exclusion === null && ['typescript', 'tsx', 'javascript', 'jsx'].includes(entry.language ?? '')).map((entry) => entry.path).sort();
      await one.sources.load(paths);
      // What is only taken away was still there before, so the schema of the base lacks nothing for it.
      const schemas: Side[] = differences.some((change) => !/^(?:table|column|view|index)-dropped$/.test(change.kind)) ? ['base', 'candidate'] : ['candidate'];
      const names = new Set(options.rules.flatMap((other) => other.bindings.map((binding) => binding.name)));
      for (const path of paths) for (const call of silent[one.side].in(path, names)) if (bindingOf(path, call.receiver, rule, options.rules)) out.untold.push({ worker: one.side, database: rule.database, schemas, ref: call.ref });
    }
    const refOf = (change: SchemaDifference): SourceRef => out.changes.find((view) => view.id === idOf.get(change))!.definition;
    const certain = (consumer: Consumer, table: string | null, from_: FindingClass): FindingClass => (consumer.binding === 'unknown' ? 'unknown' : from_ === 'definite' && table !== null && rewritten.has(table) ? 'probable' : from_);
    const report = (one: Loaded, schema: Side, consumer: Consumer, ref: SourceRef, cls: FindingClass, table: string | null, role: ColumnUse['role'] | null, what: string, by: SchemaDifference[]): void => {
      const cls_ = certain(consumer, table, cls);
      const why = cls_ === cls ? '' : consumer.binding === 'unknown' ? '. The database it goes to is not written beside it' : `. ${rewritten.get(table!)} was edited, so an existing database may differ`;
      out.drafts.push({ class: cls_, changes: by.map((change) => idOf.get(change)!).sort(), database: rule.database, worker: one.side, schema, what: `${what}${why}`, consumer: { symbol: consumer.symbol, ref, kind: 'statement', role, text: squeeze(consumer.text) }, definition: by[0] ? refOf(by[0]) : null });
    };
    const key = (problem: Problem): string => `${problem.kind} ${problem.table} ${problem.column} ${problem.via ?? ''}`;
    const say = (problem: Problem): string => `${SAY[problem.kind](problem)}${problem.via ? `, in the ${problem.via}` : ''}`;
    const seen = new Map<string, [StatementCheck, StatementCheck]>();
    const checked = (text: string): [StatementCheck, StatementCheck] => {
      let both = seen.get(text);
      if (!both) seen.set(text, both = [checkStatement(text, from.schema), checkStatement(text, to.schema)]);
      return both;
    };
    const starred: Record<Side, { symbol: string; tables: string[] }[]> = { base: [], candidate: [] };
    const written = new Set(from.statements.map(({ consumer }) => consumer.text));
    for (const one of [from, to]) for (const { consumer } of one.statements) {
      const told = new Set<string>();
      const [old, now] = checked(consumer.text);
      const compare = (schema: Side, bad: StatementCheck, good: StatementCheck): void => {
        const known = new Set(good.problems.map(key));
        for (const problem of bad.problems) {
          if (known.has(key(problem))) continue;
          const by = causes(problem, differences, bad.tables.map((item) => item.name));
          if (!by.length) continue;
          told.add(`${schema} ${key(problem)}`);
          // SQLite rewrites nothing in code, so a use is lost with the name.
          const use = good.uses.find((item) => item.column === problem.column && item.at.start === problem.at.start);
          report(one, schema, consumer, consumer.place(problem.at.start, problem.at.end), problem.certainty, problem.table, use?.role ?? null, say(problem), by);
        }
      };
      compare('candidate', now, old);
      // The other way round is the new Worker before the migration, or after the schema was put back.
      compare('base', old, now);
      // A statement that is new in this Worker can be wrong by itself. With several databases and none written beside it, nobody can say.
      if (one === to && consumer.binding !== 'unknown' && !written.has(consumer.text)) for (const [schema, check] of [['base', old], ['candidate', now]] as const) for (const problem of check.problems) {
        if (problem.skips || told.has(`${schema} ${key(problem)}`)) continue;
        report(one, schema, consumer, consumer.place(problem.at.start, problem.at.end), 'probable', problem.table, null, `${say(problem)}. The statement is new, and whether something outside of the migrations makes up for it is not known`, []);
      }
      const fits = one.side === 'base' ? old : now;
      for (const change of differences) {
        const table = one.side === 'candidate' && change.kind === 'table-renamed' ? change.to! : change.table;
        const op = fits.tables.filter((item) => item.name === table).map((item) => item.op);
        if (!op.length) continue;
        const uses = fits.uses.filter((use) => use.table === table && use.column === change.name);
        const writes = op.some((name) => name !== 'read');
        const place = (use?: ColumnUse): SourceRef => (use ? consumer.place(use.at.start, use.at.end) : consumer.whole);
        const probable = (what: string, use?: ColumnUse): void => report(one, 'candidate', consumer, place(use), 'probable', table, use?.role ?? null, what, [change]);
        if (change.kind === 'type-changed') for (const use of uses.slice(0, 1)) probable(`uses ${table}.${change.name}, whose type changed: ${change.detail}. A stored or compared value can differ`, use);
        else if (change.kind === 'not-null-removed') for (const use of uses.filter((item) => item.role === 'filter' || item.role === 'join').slice(0, 1)) probable(`compares ${table}.${change.name}, which may now be null, and a comparison with null is never true`, use);
        else if (change.kind === 'not-null-added') for (const use of uses.filter((item) => item.role === 'set' || item.role === 'insert').slice(0, 1)) probable(`writes ${table}.${change.name}, and a null is now refused`, use);
        else if (change.kind === 'unique-added') { if (op.includes('insert') || uses.some((use) => use.role === 'set')) probable(`adds rows to ${table}, and ${change.detail}, so a second row now fails`); }
        else if (change.kind === 'trigger-added' || change.kind === 'trigger-changed' || change.kind === 'trigger-dropped') { if (writes) probable(`writes ${table}, and ${change.detail}, so more or less happens with the write`); }
        else if (change.kind === 'view-changed') probable(`reads the view ${table}, and ${change.detail}`);
      }
      // A key between two tables is met from both ends: a row that points somewhere, and a row that is pointed to.
      for (const change of differences) if (change.kind.startsWith('foreign-key-')) {
        const columns = change.name!.split(', ');
        const [old, now] = [from.schema.tables.get(change.table), to.schema.tables.get(change.table) ?? [...to.schema.tables.values()].find((table) => table.foreign.some((key) => key.origin.path === change.origin.path && key.origin.at.start === change.origin.at.start))].map((table) => table?.foreign.find((key) => key.columns.join(', ') === change.name));
        const ops = (name: string): string[] => fits.tables.filter((item) => item.name === name).map((item) => item.op);
        const probable = (table: string, what: string): void => report(one, 'candidate', consumer, consumer.whole, 'probable', table, null, `${what}, if the database enforces foreign keys, as D1 does`, [change]);
        if (now && now.to !== old?.to && (fits.uses.some((use) => use.table === change.table && columns.includes(use.column) && (use.role === 'set' || use.role === 'insert')) || (ops(change.table).includes('insert') && !fits.uses.some((use) => use.table === change.table && use.role === 'insert')))) probable(change.table, `writes ${change.table}.${change.name}, and a value that ${now.to} does not have is now refused`);
        const does = { 'NO ACTION': 'is refused', RESTRICT: 'is refused', CASCADE: 'also deletes those rows', 'SET NULL': 'empties the column', 'SET DEFAULT': 'puts the default in the column' };
        const parent = now?.to ?? old!.to;
        if (ops(parent).includes('delete') && (now?.onDelete !== old?.onDelete || now?.to !== old?.to)) probable(parent, now ? `deletes from ${parent}, and for a row that ${change.table}.${change.name} points to this now ${does[now.onDelete]}${old?.to === now.to ? `; before it ${does[old.onDelete]}` : ''}` : `deletes from ${parent}, and rows of ${change.table} that point to it now stay; before, such a delete ${does[old!.onDelete]}`);
      }
      const met = fits.tables.map((item) => item.name).filter((name) => tables.has(name));
      const lost = differences.filter((change) => ['column-dropped', 'column-renamed', 'type-changed'].includes(change.kind));
      if (fits.stars.some((name) => lost.some((change) => change.table === name))) starred[one.side].push({ symbol: consumer.symbol, tables: fits.stars });
      // A piece of SQL, or a change of the schema in code, was not read. When it names a changed table, that is said.
      const near = fits.unread.length ? [...tables].filter((name) => !met.includes(name) && new RegExp(`\\b${name.replace(/[^\w]/g, '\\$&')}\\b`, 'i').test(consumer.text)) : [];
      const about = differences.filter((change) => near.includes(change.table) && !['table-added', 'index-added', 'index-dropped'].includes(change.kind));
      if (about.length) report(one, 'candidate', consumer, consumer.whole, 'unknown', null, null, `names ${[...new Set(about.map((change) => change.table))].join(', ')} in a text that was not read: ${fits.unread.join(', ')}`, about);
      if (met.length && fits.partial) {
        const hidden = differences.filter((change) => met.includes(change.table) && (change.kind.startsWith('column-') || change.kind === 'type-changed') && !fits.uses.some((use) => use.table === change.table && use.column === change.name));
        if (hidden.length) report(one, 'candidate', consumer, consumer.whole, 'unknown', null, null, `uses ${[...new Set(hidden.map((change) => change.table))].join(', ')}, and part of its text is put together at run time, so it may name ${hidden.map((change) => change.name).join(', ')}`, hidden);
      } else if (fits.computed && differences.some((change) => !change.kind.startsWith('index-'))) report(one, 'candidate', consumer, consumer.whole, 'unknown', null, null, COMPUTED, differences.filter((change) => !change.kind.startsWith('index-')));
    }

    // `SELECT *` still runs without the column. The code that reads the row is where it is missed.
    for (const one of [from, to]) {
      const lost = differences.filter((change) => ['column-dropped', 'column-renamed', 'type-changed'].includes(change.kind));
      if (!lost.length) continue;
      const near = new Map<string, Set<string>>();
      const reach = (symbol: string, names: string[], depth: number): void => {
        const known = near.get(symbol) ?? new Set<string>();
        if (names.every((name) => known.has(name)) && known.size) return;
        for (const name of names) known.add(name);
        near.set(symbol, known);
        if (depth < 2) for (const use of one.graph.usersOf(symbol).results) if (!use.test && use.from.includes('#') && (use.kind === 'calls' || use.kind === 'handles')) reach(use.from, names, depth + 1);
      };
      for (const star of starred[one.side]) reach(star.symbol, star.tables.filter((name) => lost.some((change) => change.table === name)), 0);
      // A name that many tables use says little about where a row comes from, so only rare names are looked up everywhere.
      const holders = (name: string): number => [...from.schema.tables.values()].filter((table) => table.columns.has(name)).length;
      const rare = lost.filter((change) => change.kind !== 'type-changed' && holders(change.name!) <= RARE);
      const common = [...new Set(lost.filter((change) => change.kind !== 'type-changed' && !rare.includes(change)).map((change) => change.name!))].sort();
      if (common.length && one.side === 'candidate') gap('not-followed', `${common.join(', ')} ${common.length === 1 ? 'is a column' : 'are columns'} of more than ${RARE} tables, so a read of a row was followed only near its query`, null);
      const every = rare.length ? one.sources.manifest.entries.filter((entry) => roots.some((root) => entry.path.startsWith(root)) && entry.role !== 'test' && entry.exclusion === null).map((entry) => entry.path) : [];
      const paths = [...new Set([...[...near.keys()].map((symbol) => symbol.split('#')[0]!), ...every])].sort();
      await one.sources.load(paths);
      const names = new Set(lost.map((change) => change.name!));
      const written = [...names];
      for (const path of paths) for (const field of written.some((name) => one.sources.text(path)?.includes(name)) ? fieldsOf(one.sources, path, names) : []) {
        const known = near.get(field.symbol);
        const by = lost.filter((change) => change.name === field.name && known?.has(change.table));
        if (!by.length) {
          const maybe = rare.filter((change) => change.name === field.name);
          if (maybe.length) out.drafts.push({ class: 'unknown', changes: maybe.map((change) => idOf.get(change)!).sort(), database: rule.database, worker: one.side, schema: 'candidate', what: `reads .${field.name}, and where that value comes from was not followed`, consumer: { symbol: field.symbol, ref: field.ref, kind: 'field', role: field.compared ? 'filter' : 'read', text: squeeze(field.text) }, definition: refOf(maybe[0]!) });
          continue;
        }
        const gone = by.some((change) => change.kind !== 'type-changed');
        out.drafts.push({ class: 'probable', changes: by.map((change) => idOf.get(change)!).sort(), database: rule.database, worker: one.side, schema: 'candidate', what: `reads .${field.name} near a query that returns every column of ${by[0]!.table}. ${gone ? `The row will not have it${field.compared ? ', and the comparison then uses undefined' : ''}` : 'Its value can have another type'}`, consumer: { symbol: field.symbol, ref: field.ref, kind: 'field', role: field.compared ? 'filter' : 'read', text: squeeze(field.text) }, definition: refOf(by[0]!) });
      }
    }

    // Views and triggers are part of the schema, and break with it.
    for (const item of to.schema.attached.values()) {
      if (!item.body) continue;
      const known = from.schema.attached.get(`${item.kind}:${item.name}`);
      const before = known ? new Set(checkStatement(known.body, from.schema, { table: known.table }).problems.map(key)) : new Set<string>();
      for (const problem of checkStatement(item.body, to.schema, { table: item.table }).problems) {
        if (before.has(key(problem))) continue;
        const by = causes({ ...problem, via: problem.via ?? `${item.kind} ${item.name}` }, differences);
        if (!by.length) continue;
        out.drafts.push({ class: problem.certainty, changes: by.map((change) => idOf.get(change)!).sort(), database: rule.database, worker: 'both', schema: 'candidate', what: `${item.kind} ${item.name} ${say(problem)}`, consumer: { symbol: item.origin.path, ref: to.sources.origin(item.origin), kind: item.kind as 'view' | 'trigger', role: null, text: squeeze(item.body) }, definition: refOf(by[0]!) });
      }
    }
    for (const change of differences) {
      if (change.kind === 'index-dropped' || change.kind === 'index-added') planOnly.push({ change: idOf.get(change)!, ref: refOf(change) });
      if (change.kind === 'not-null-added' || change.kind === 'not-null-removed') tightened.push({ change: idOf.get(change)!, ref: refOf(change), text: change.detail });
    }
    // Readers in another language are outside of what is checked.
    const others = [...new Set([...tables].flatMap((table) => to.graph.usersOf(`table:${table}`).results.filter((use) => use.path.endsWith('.py') && !use.test).map((use) => use.path)))].sort();
    if (others.length) gap('other-language', `${others.length} Python files name a changed table and were not checked: ${others.slice(0, 5).join(', ')}`, null);
  }

  // The same place in both Workers is one finding.
  const merged = new Map<string, Draft>();
  for (const draft of out.drafts) {
    const ref = draft.consumer.ref;
    const id = JSON.stringify([draft.class, draft.changes, draft.schema, draft.what, draft.consumer.symbol, draft.consumer.text, ref.endByte - ref.startByte]);
    const known = merged.get(id);
    if (!known) merged.set(id, draft);
    else if (known.worker !== draft.worker) { known.worker = 'both'; if (draft.worker === 'candidate') known.consumer = draft.consumer; }
  }

  const graphs: Record<Side, GraphQueries> = { base: base.graph, candidate: candidate.graph };
  const limit = options.maxRoutes ?? 40;
  const reached = new Map<string, { routes: RouteReach[]; cut: boolean }>();
  const served = new Map<Side, Map<string, { method: string; path: string }[]>>();
  const followed = (side: Side, symbol: string): { routes: RouteReach[]; cut: boolean } => {
    const id = `${side} ${symbol}`;
    const known = reached.get(id);
    if (known) return known;
    const graph = graphs[side];
    if (!served.has(side)) { const map = new Map<string, { method: string; path: string }[]>(); for (const end of graph.endpoints('/', 100_000).results) { const list = map.get(end.route); if (list) list.push(end); else map.set(end.route, [end]); } served.set(side, map); }
    const { routes, cut } = routesOf(graph, symbol, limit);
    const list = routes.flatMap(({ id: route, chain }) => (served.get(side)!.get(route) ?? []).map(({ method, path }): RouteReach => ({ method, path, route, chain, frontend: graph.usersOf(route).results.filter((use) => use.kind === 'requests' && !use.test).slice(0, 10).map((use) => ({ symbol: use.from, ref: use.ref })) })));
    const answer = { routes: list.sort((a, b) => (`${a.path} ${a.method}` < `${b.path} ${b.method}` ? -1 : 1)).slice(0, limit), cut: cut || list.length > limit };
    reached.set(id, answer);
    return answer;
  };
  const boundary = new Map<string, RouteBoundary | null>();
  const findings: SchemaFinding[] = [];
  let cuts = 0;
  let unread = 0;
  for (const draft of merged.values()) {
    const side: Side = draft.worker === 'base' ? 'base' : 'candidate';
    const { routes, cut } = draft.consumer.kind === 'statement' || draft.consumer.kind === 'field' ? followed(side, draft.consumer.symbol) : { routes: [], cut: false };
    if (cut) cuts += 1;
    const decides: SchemaFinding['decides'] = [];
    if (options.boundaries && draft.class !== 'unknown' && side === 'candidate') for (const route of routes) {
      const at = `${route.method} ${route.path}`;
      if (!boundary.has(at)) boundary.set(at, await options.boundaries(route.method, route.path));
      const view = boundary.get(at);
      if (!view) { unread += 1; continue; }
      for (const guard of view.guards) if (guard.places.some((place) => overlaps(place, draft.consumer.ref)) || (guard.functions.includes(draft.consumer.symbol) && draft.consumer.role !== 'set' && draft.consumer.role !== 'insert')) decides.push({ method: route.method, path: route.path, workflow: view.workflow, guard: guard.text, basis: guard.basis, ref: guard.ref });
    }
    const queryResult = draft.class === 'definite' && draft.consumer.kind === 'statement' && /^SELECT\b/i.test(draft.consumer.text ?? '')
      ? 'no-rows-query-error' as const : null;
    findings.push({ id: digestOf([draft.class, draft.changes, draft.worker, draft.schema, draft.what, lowSpan(draft.consumer.ref)]).slice(7, 19), ...draft, ...(queryResult ? { queryResult } : {}), routes, decides });
  }
  findings.sort((a, b) => FINDING_CLASSES.indexOf(a.class) - FINDING_CLASSES.indexOf(b.class) || Number(b.decides.length > 0) - Number(a.decides.length > 0) || (lowSpan(a.consumer.ref) < lowSpan(b.consumer.ref) ? -1 : lowSpan(a.consumer.ref) > lowSpan(b.consumer.ref) ? 1 : a.id < b.id ? -1 : 1));
  if (cuts) out.gaps.push({ code: 'not-followed', detail: `the routes of ${cuts} findings were not followed to the end`, ref: null });
  if (unread) out.gaps.push({ code: 'guards-not-read', detail: `the guards of ${unread} reached routes could not be read`, ref: null });
  if (!options.boundaries) out.gaps.push({ code: 'guards-not-read', detail: 'no workflow reader was given, so no guard was read', ref: null });

  const of = (worker: Side, schema: Side): SchemaFinding[] => findings.filter((item) => item.schema === schema && (item.worker === worker || item.worker === 'both'));
  const combinations = (['base', 'candidate'] as const).flatMap((worker) => (['base', 'candidate'] as const).map((schema): Combination => {
    const list = of(worker, schema);
    const count = (cls: FindingClass): number => list.filter((item) => item.class === cls).length;
    return { worker, schema, definite: count('definite'), probable: count('probable'), verdict: count('definite') ? 'breaks' : list.length || out.untold.some((item) => item.worker === worker && item.schemas.includes(schema)) ? 'at-risk' : 'fits' };
  }));
  const breaks = (worker: Side, schema: Side): boolean => combinations.find((item) => item.worker === worker && item.schema === schema)!.verdict === 'breaks';
  const sequence: string[] = [];
  if (!out.changes.length) sequence.push('The declared schema does not change, so no order is needed.');
  else if (breaks('candidate', 'candidate')) sequence.push('Do not release this: the new Worker does not fit the new schema. Fix the definite findings first.');
  else if (!breaks('base', 'candidate')) sequence.push('Apply the migration first. No definite break was found for the Worker that is running now.', 'Deploy the new Worker.', 'If the Worker is put back, the schema can stay: no definite break was found for the old Worker on it.');
  else if (!breaks('candidate', 'base')) sequence.push('Deploy the new Worker first. No definite break was found for it on the schema that is there now.', 'Apply the migration when no old Worker is left. The old Worker breaks on the new schema.', 'After the migration, going back to the old Worker is not safe.');
  else sequence.push('Both mixed Worker and schema combinations break. Rehearse the intermediate schemas and restore on a disposable copy before scheduling a release.', 'Expand with both shapes and reconcile a restartable backfill and dual writes.', 'Switch reads while keeping the earlier shape current throughout the rollback window.', 'Remove the earlier shape after each supported Worker and rollback target fits the final schema.');
  if (out.changes.length && findings.some((item) => item.class === 'unknown' || item.class === 'unsupported')) sequence.push('Some statements or migrations could not be judged. Read the unknown and unsupported findings before relying on this order.');

  if (out.untold.length) sequence.push(`The SQL of ${out.untold.length} calls is not written where it can be read. Nothing was compared for them.`);

  const advice: Advice[] = [];
  const advise = (kind: AdviceKind, text: string, list: SchemaFinding[], refs: SourceRef[] = []): void => { if (list.length || refs.length) advice.push({ kind, text, findings: list.map((item) => item.id), refs: refs.length ? refs : list.slice(0, 5).map((item) => item.consumer.ref) }); };
  const scoped = findings.filter((item) => item.class !== 'unknown' && (item.decides.length > 0 || ((item.consumer.role === 'filter' || item.consumer.role === 'join') && item.changes.some((id) => HOLDER.test(out.changes.find((change) => change.id === id)?.name ?? '')))));
  advise('tenant-scope', 'These choose rows or let somebody in by a column that changes. The replacement must keep the same scope: test that another person, another venture and a non-sponsor are still refused.', scoped);
  if (tightened.length) advise('nullability', `Rows that are there already decide whether this is safe, and they are not known here: ${tightened.map((item) => item.text).join('; ')}.`, findings.filter((item) => item.changes.some((id) => tightened.some((one) => one.change === id))), tightened.map((item) => item.ref));
  advise('write-order', 'The new Worker needs the migration before it runs. These statements fail until it is applied.', of('candidate', 'base').filter((item) => item.class === 'definite'));
  advise('rollback', 'Putting the old Worker back after the migration breaks these statements.', of('base', 'candidate').filter((item) => item.class === 'definite'));
  if (planOnly.length) advise('query-plan', 'An index is added or gone. The same rows come back; how fast was not measured.', [], planOnly.map((item) => item.ref));

  const symbols = new Map<string, Set<string>>();
  for (const item of findings) if (item.class !== 'unknown' && item.worker !== 'base' && item.consumer.symbol.includes('#')) { const [path, name] = item.consumer.symbol.split('#') as [string, string]; symbols.set(path, (symbols.get(path) ?? new Set()).add(name)); }
  const inputs: RankedChange[] = [...[...touched].sort().map((path): RankedChange => ({ path, change: 'added' })), ...[...symbols].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, names]): RankedChange => ({ path, change: 'modified', symbols: [...names].sort() }))];
  const ranking = inputs.length ? rankTests(candidate.graph, inputs, { before: base.graph, maxDistance: 2 }) : null;
  const most = options.tests ?? 25;
  const info = (side: ImpactSide): SchemaImpact['base'] => ({ commit: side.manifest.commit, graphDigest: side.graph.info().digest, manifestDigest: side.manifest.digest });
  const body: Omit<SchemaImpact, 'digest'> = {
    schemaVersion: SCHEMA_IMPACT, repository: base.manifest.repository, base: info(base), candidate: info(candidate), databases: out.databases, changes: out.changes, findings, untold: out.untold, combinations, sequence, advice,
    tests: { first: ranking?.first.slice(0, most) ?? [], others: ranking ? Math.max(0, ranking.first.length - most) + ranking.then.length : 0, scope: ranking?.scope ?? 'full-suite' },
    gaps: out.gaps, counts: Object.fromEntries(FINDING_CLASSES.map((cls) => [cls, findings.filter((item) => item.class === cls).length])) as Record<FindingClass, number>,
  };
  return { ...body, digest: digestOf(body) };
}

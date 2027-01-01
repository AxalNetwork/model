/**
 * Does one SQL statement of the code fit one schema?
 *
 * Names are bound as SQLite binds them: an alias first, then the tables of the same `SELECT`, then those around it.
 * A column counts as missing only when every table that could give it is known and none has it. What this reader does not
 * understand is listed in `unread`: a statement without a problem fits only when that list is empty.
 */
import { HOLE, isName, statements, tokenize, type Token } from '../extract/sql.ts';
import { items, nameOf, RESERVED } from './ddl.ts';
import type { Attached, Schema, Table } from './history.ts';

export type ProblemKind = 'table-missing' | 'column-missing' | 'column-ambiguous' | 'insert-omits-required' | 'insert-count' | 'column-count' | 'conflict-target-missing' | 'index-missing' | 'generated-write' | 'view-write' | 'view-circular' | 'parent-missing';
/** `definite`: SQLite refuses the statement. `probable`: a part that is not known could still supply the name, or the rows or an option decide. */
export interface Problem { kind: ProblemKind; table: string | null; column: string | null; certainty: 'definite' | 'probable'; /** Offset in the text. */ at: { start: number; end: number }; /** The view it reads or the trigger it fires, when the fault is written there. */ via?: string; /** The tables that have an ambiguous name. */ among?: string[]; /** A column that is written to, and not read. */ written?: boolean; /** SQLite leaves the row out and refuses nothing. */ skips?: boolean }
export interface ColumnUse { table: string; column: string; /** `filter` chooses rows, `join` ties them, `set` and `insert` change them, `read` returns or orders them. */ role: 'read' | 'filter' | 'join' | 'set' | 'insert' | 'conflict'; at: { start: number; end: number } }
export interface StatementCheck { problems: Problem[]; uses: ColumnUse[]; /** Tables whose every column is returned, so a reader of the row is where a lost column shows. */ stars: string[]; /** Tables the statement names. */ tables: { name: string; op: 'read' | 'insert' | 'update' | 'delete' }[]; /** Every place that writes the name of a table, also in front of a column. */ names: { table: string; at: { start: number; end: number } }[]; /** What was not understood, in fixed words. */ unread: string[]; /** Part of the text is put together at run time. */ partial: boolean; /** A table name itself is computed. */ computed: boolean }

/** Words that have a meaning of their own in an expression. Those that are not reserved can also be the name of a column. */
const WORDS = new Set([...RESERVED, 'LIKE', 'GLOB', 'MATCH', 'REGEXP', 'END', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'INNER', 'CROSS', 'NATURAL', 'BY', 'OFFSET', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST', 'EXCEPT', 'REPLACE', 'IGNORE', 'ABORT', 'FAIL', 'ROLLBACK', 'CONFLICT', 'DO', 'WITH', 'RECURSIVE', 'MATERIALIZED', 'NOCASE', 'BINARY', 'RTRIM', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'OVER', 'PARTITION', 'ROWS', 'RANGE', 'GROUPS', 'PRECEDING', 'FOLLOWING', 'UNBOUNDED', 'CURRENT', 'ROW', 'EXCLUDE', 'TIES', 'OTHERS', 'NO', 'WINDOW', 'FILTER', 'INDEXED', 'CAST', 'INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'INT', 'RAISE']);
/** Words that are never a column, although SQL does not reserve them. */
const NEVER = new Set([...RESERVED, 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'CAST', 'RAISE', 'END', 'EXCEPT', 'LIKE', 'GLOB', 'MATCH', 'REGEXP']);
/** After one of these an operand starts, so the next word is a name there, whatever else it can mean. */
const BEFORE_OPERAND = new Set(['AND', 'OR', 'NOT', 'WHEN', 'THEN', 'ELSE', 'CASE', 'DISTINCT', 'ALL', 'BETWEEN', 'LIKE', 'IS', 'BY', 'ESCAPE']);
const HIDDEN = new Set(['rowid', 'oid', '_rowid_']);
const AFTER_TABLE = new Set(['WHERE', 'JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'NATURAL', 'ON', 'USING', 'GROUP', 'ORDER', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING', 'WINDOW', 'HAVING', 'SET', 'INDEXED', 'NOT', 'VALUES', 'SELECT', 'DEFAULT', 'AS']);
/** The functions of SQLite 3.54. Another one can exist in the database, or not. */
const FUNCTIONS = new Set('abs acos acosh asin asinh atan atan2 atanh avg bm25 ceil ceiling changes char coalesce concat concat_ws cos cosh count cume_dist current_date current_time current_timestamp date datetime degrees dense_rank exp first_value floor format glob group_concat hex highlight if ifnull iif instr json json_array json_array_insert json_array_length json_error_position json_extract json_group_array json_group_object json_insert json_object json_patch json_pretty json_quote json_remove json_replace json_set json_type json_valid jsonb jsonb_array jsonb_array_insert jsonb_extract jsonb_group_array jsonb_group_object jsonb_insert jsonb_object jsonb_patch jsonb_remove jsonb_replace jsonb_set julianday lag last_insert_rowid last_value lead length like likelihood likely ln log log10 log2 lower ltrim match max min mod nth_value ntile nullif octet_length percent_rank pi pow power printf quote radians random randomblob rank replace round row_number rtrim sign sin sinh snippet sqlite_version sqrt strftime string_agg substr substring sum tan tanh time timediff total total_changes trim trunc typeof unhex unicode unistr unistr_quote unixepoch unlikely upper zeroblob'.split(' '));

/** The names that a subquery, a `WITH` name or a view gives. */
class Made extends Set<string> { /** Columns that have another name in the result. */ readonly behind = new Set<string>(); /** How many columns there are. Null when that is not known. */ width: number | null = null }
const madeOf = (names: string[]): Made => { const made = new Made(names); made.width = names.length; return made; };
/** Tables that SQLite has by itself. */
const BUILT_IN = new Map([...['sqlite_master', 'sqlite_schema'].map((name) => [name, madeOf(['type', 'name', 'tbl_name', 'rootpage', 'sql', ...HIDDEN])] as const), ...['json_each', 'json_tree'].map((name) => [name, madeOf(['key', 'value', 'type', 'atom', 'id', 'parent', 'fullkey', 'path', 'json', 'root', ...HIDDEN])] as const)]);
/** One name of a `WITH`. SQLite looks inside it only when something uses the name. */
interface Common { made: Made | null; faults: Problem[] }
type Local = Map<string, Common>;

interface Source { alias: string; table: Table | null; made?: Made | null; /** Its columns need its name in front: `excluded`, `new`, `old`. */ apart?: boolean; /** The alias is the name of the table itself. */ own?: boolean }
/** One place names are looked up: a `SELECT`, or the table a write changes. A null table has columns that are not known here. */
interface Scope { sources: Source[]; named: Set<string>; outer: Scope | null; /** How many joins have this name in `USING`. */ using?: Map<string, number>; natural?: boolean; /** No column can stand here, as in `VALUES`. */ bare?: boolean }

const low = nameOf;
const word = (token: Token | undefined): string => (token?.kind === 'word' ? token.upper : '');
const open = (token: Token | undefined): boolean => token?.kind === 'other' && token.text === '(';
const close = (token: Token | undefined): boolean => token?.kind === 'other' && token.text === ')';
const comma = (token: Token | undefined): boolean => token?.kind === 'other' && token.text === ',';
const dot = (token: Token | undefined): boolean => token?.kind === 'other' && token.text === '.';
/** What an expression can end with, so a name after it is the name of the result. */
const follows = (token: Token | undefined): boolean => close(token) || ['END', 'NULL', 'ISNULL', 'NOTNULL', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME'].includes(word(token)) || (token?.kind === 'other' && token.text === '?') || token?.kind === 'string' || (token?.kind === 'other' && /^\d/.test(token.text)) || (isName(token) && !(token.kind === 'word' && NEVER.has(token.upper)));
/** The index after the bracket that opens at `at`. */
const past = (tokens: Token[], at: number): number => { let depth = 0; for (let i = at; i < tokens.length; i += 1) { if (open(tokens[i])) depth += 1; else if (close(tokens[i])) { depth -= 1; if (depth === 0) return i + 1; } } return tokens.length; };
const spot = (token: Token): { start: number; end: number } => ({ start: token.start, end: token.end });
/** Cuts at the commas that are in no bracket. */
const split = (tokens: Token[]): Token[][] => { const out: Token[][] = [[]]; let depth = 0; for (const token of tokens) { if (open(token)) depth += 1; else if (close(token)) depth -= 1; if (comma(token) && depth === 0) out.push([]); else out.at(-1)!.push(token); } return out; };

const UNKNOWN = 'the columns of a table it reads are not known';
const PIECE = 'it is not a whole statement';
/** A piece of SQL that code joins to others, or text that is broken off. It is a rough test: this is no parser. */
function brokenOff(tokens: Token[], text: string): boolean {
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    if (open(token)) depth += 1; else if (close(token)) depth -= 1;
    if (depth < 0) return true;
    const next = tokens[i + 1];
    if (comma(token) && (next === undefined || comma(next) || close(next) || ['FROM', 'WHERE'].includes(word(next)))) return true;
    if (close(next) && !dot(tokens[i - 1]) && (token.kind === 'other' ? /^[=<>+\-/|]$/.test(token.text) : ['AND', 'OR', 'NOT', 'BETWEEN', 'WHERE', 'FROM'].includes(word(token)))) return true;
    if (token.upper === 'SELECT' && token.kind === 'word' && (next === undefined || word(next) === 'FROM')) return true;
    if (word(token) === 'GROUP' && word(next) !== 'BY' && word(tokens[i - 1]) !== 'NO' && !dot(tokens[i - 1])) return true;
  }
  const last = tokens.at(-1)!;
  const raw = text.slice(last.start, last.end);
  return depth !== 0 || (raw.length === 1 ? /['"`]/.test(raw) : /^['"`]/.test(raw) && raw.at(-1) !== raw[0])
    || ['FROM', 'WHERE', 'AND', 'OR', 'ON', 'SET', 'BY', 'INTO', 'VALUES', 'JOIN', 'IN', 'NOT', 'SELECT', 'UNION', 'LIMIT', 'HAVING', 'AS'].includes(word(last)) && word(tokens.at(-2)) !== 'DEFAULT' || (last.kind === 'other' && /^[=<>+\-/|.]$/.test(last.text));
}

class Reader {
  readonly out: StatementCheck = { problems: [], uses: [], stars: [], tables: [], names: [], unread: [], partial: false, computed: false };
  private readonly schema: Schema;
  private readonly text: string;
  private readonly rows: Map<string, Table | null>;
  /** Views that are being read, so that two that name each other end. */
  private readonly within: ReadonlySet<string>;
  /** Also reads the views and triggers that the statement meets. */
  private readonly deep: boolean;
  /** The body of a view or trigger, which never means a temporary table. */
  private readonly stored: boolean;
  constructor(text: string, schema: Schema, rows: Map<string, Table | null>, deep: boolean, within: ReadonlySet<string> = new Set(), stored = within.size > 0) { this.stored = stored; this.text = text; this.schema = schema; this.rows = rows; this.deep = deep; this.within = within; }

  private unread(why: string): void { if (!this.out.unread.includes(why)) this.out.unread.push(why); }
  private problem(problem: Problem): void { this.out.problems.push(problem); }
  private certain(...tables: (string | null)[]): Problem['certainty'] { return this.out.partial || tables.some((name) => name !== null && this.schema.uncertain.has(name)) ? 'probable' : 'definite'; }

  /** `main.item`: the name of the table and the place after it. Another database than this one is not known. */
  private target(tokens: Token[], at: number): { token: Token; next: number; other: boolean; /** `main.` is in front. */ main: boolean } | null {
    const token = tokens[at];
    if (!isName(token)) return null;
    if (!dot(tokens[at + 1]) || !isName(tokens[at + 2])) return { token, next: at + 1, other: false, main: false };
    const other = !['main', 'temp'].includes(low(token));
    if (other) this.unread('it names another database');
    return { token: tokens[at + 2]!, next: at + 3, other, main: low(token) === 'main' };
  }

  private table(token: Token, op: StatementCheck['tables'][number]['op'], local: Local, main = false): Table | null {
    const name = low(token);
    if (name.includes(HOLE)) { this.out.computed = true; return null; }
    if (op === 'read' && local.has(name)) { const common = local.get(name)!; for (const fault of common.faults.splice(0)) this.problem(fault); return null; }
    if (/^(?:sqlite_|pragma_|json_each$|json_tree$|generate_series$)/.test(name)) return null;
    this.out.tables.push({ name, op });
    this.out.names.push({ table: name, at: spot(token) });
    // A temporary table hides the other one of its name.
    const found = (main || this.stored ? undefined : this.schema.temporary.get(name)) ?? this.schema.tables.get(name);
    if (found) return found.opaque ? null : found;
    if (!this.schema.attached.has(`view:${name}`)) {
      if (this.schema.uncertain.has(name)) this.unread(`the state of a table it names is not certain`);
      else this.problem({ kind: 'table-missing', table: name, column: null, certainty: 'definite', at: spot(token) });
    }
    return null;
  }

  private look(scope: Scope, qualifier: Token | null, token: Token, role: ColumnUse['role']): void {
    const name = low(token);
    if (name.includes(HOLE) || qualifier?.text.includes(HOLE)) return;
    const at = spot(token);
    const missing = (table: string | null, certainty: Problem['certainty']): void => {
      // An unknown name in double quotes is text for SQLite, unless that was switched off.
      this.problem({ kind: 'column-missing', table, column: name, certainty: token.kind === 'quoted' && this.text[token.start] === '"' && !qualifier ? 'probable' : certainty, at });
    };
    let [unknown, open_, any] = [false, false, false];
    for (let here: Scope | null = scope; here; here = here.outer) {
      const seen = here.sources.filter((source) => (qualifier ? source.alias === low(qualifier) : !source.apart));
      any ||= here.sources.some((source) => !qualifier || !source.apart || seen.length > 0);
      open_ ||= here.bare === true || here.sources.some((source) => source.apart);
      const owners = seen.filter((source) => source.table?.columns.has(name) || source.made?.has(name) || (HIDDEN.has(name) && source.table?.rowid));
      if (qualifier && seen[0]?.own && seen[0].table) this.out.names.push({ table: seen[0].table.name, at: spot(qualifier) });
      if (owners.length > 1 && here.natural) this.unread(UNKNOWN);
      else if (owners.length > (here.using?.get(name) ?? 0) + 1) {
        const among = owners.flatMap((source) => (source.table ? [source.table.name] : []));
        this.problem({ kind: 'column-ambiguous', table: null, column: name, certainty: this.certain(...among), at, among });
        return;
      }
      if (owners.length) { for (const { table } of owners) if (table?.columns.has(name)) this.out.uses.push({ table: table.name, column: name, role, at }); return; }
      if (!qualifier && here.named.has(name)) return;
      if (qualifier && seen.length) {
        // The alias names one table, and that table does not have the column.
        const { table, made } = seen[0]!;
        if (table || made) missing(table?.name ?? null, this.certain(table?.name ?? null));
        else this.unread(UNKNOWN);
        return;
      }
      unknown ||= here.sources.some((source) => (source.table === null ? !source.made : this.schema.uncertain.has(source.table.name)));
    }
    if (qualifier) {
      if (any || open_) missing(null, this.certain() === 'definite' && !this.out.computed ? 'definite' : 'probable'); else this.unread(PIECE);
      return;
    }
    const shown = scope.sources.filter((source) => !source.apart);
    if (!any && !open_) { this.unread(PIECE); return; }
    if (any && !shown.some((source) => source.table || source.made) && unknown) { this.unread(UNKNOWN); return; }
    missing(shown.length === 1 ? shown[0]!.table?.name ?? null : null, unknown || this.out.partial ? 'probable' : 'definite');
  }

  /** Names in an expression. A bracket with a `SELECT` is a statement of its own, inside this scope. `frame`: the inside of `OVER (…)`. */
  private expression(tokens: Token[], scope: Scope, local: Local, role: ColumnUse['role'], frame = false): void {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      const before = tokens[i - 1];
      if (open(token)) {
        const end = past(tokens, i);
        const inner = tokens.slice(i + 1, close(tokens[end - 1]) ? end - 1 : end);
        // The type in `CAST(x AS DOUBLE PRECISION)` can have several words.
        const type = word(before) === 'CAST' ? inner.findLastIndex((one, k) => word(one) === 'AS' && !inner.slice(k).some((other, n) => close(other) && !inner.slice(k, k + n).some(open))) : -1;
        if (['SELECT', 'WITH', 'VALUES'].includes(word(inner[0]))) this.query(inner, scope, local); else this.expression(type > 0 ? inner.slice(0, type) : word(before) === 'RAISE' ? inner.slice(1) : inner, scope, local, role, word(before) === 'OVER' || (frame && word(before) === 'AS'));
        i = end - 1;
        continue;
      }
      if (!isName(token) || token.kind === 'string') continue;
      // `x'00'` is a value.
      if (token.upper === 'X' && tokens[i + 1]?.kind === 'string' && tokens[i + 1]!.start === token.end) continue;
      if (['AS', 'COLLATE', 'OVER'].includes(word(before))) continue;
      // `:name`, `@name` and `$name` are values.
      if (before?.kind === 'other' && [':', '@', '$'].includes(before.text)) continue;
      if (dot(tokens[i + 1]) && tokens[i + 2]) {
        const [first, second, third] = [token, tokens[i + 2]!, dot(tokens[i + 3]) ? tokens[i + 4] : undefined];
        if (third) { if (!['main', 'temp'].includes(low(first))) this.unread('it names another database'); else if (isName(second) && isName(third)) this.look(scope, second, third, role); i += 4; continue; }
        if (isName(second)) this.look(scope, first, second, role);
        i += 2;
        continue;
      }
      if (token.kind === 'word' && WORDS.has(token.upper)) {
        if (word(token) === 'IN' && isName(tokens[i + 1])) { const target = this.target(tokens, i + 1); if (target && !target.other && !open(tokens[target.next])) this.table(target.token, 'read', local, target.main); if (target) i = target.next - 1; continue; }
        const starts = before === undefined || BEFORE_OPERAND.has(word(before)) || (before.kind === 'other' && /^[,=<>+\-*/%|&~]$/.test(before.text));
        if (token.upper === 'REGEXP' && (!starts || word(before) === 'NOT')) this.unread('it calls regexp, which SQLite does not have by itself');
        if (NEVER.has(token.upper) || frame || !starts || open(tokens[i + 1])) continue;
        // `BY`, `DO` and the like start no operand on their own.
        if (['BY', 'DO', 'WITH', 'OVER'].includes(token.upper)) continue;
      } else if (open(tokens[i + 1])) {
        if (!FUNCTIONS.has(low(token)) && !token.text.includes(HOLE)) this.unread(`it calls ${low(token)}, which SQLite does not have by itself`);
        continue;
      }
      if (frame && (before === undefined || word(tokens[i + 1]) === 'AS')) continue;
      this.look(scope, null, token, role);
    }
  }

  /** The names and tables of a result list, of a `SELECT` or a `RETURNING`. */
  private results(list: Token[], scope: Scope, local: Local): Made | null {
    // Names that the result gives itself can be used after it. A name inside a bracket belongs to a query of its own.
    let inside = 0;
    const gives = list.map((token, i) => {
      if (open(token)) inside += 1; else if (close(token)) inside -= 1;
      if (inside !== 0 || i === 0 || !isName(token)) return false;
      return word(list[i - 1]) === 'AS' || ((comma(list[i + 1]) || i === list.length - 1) && !(token.kind === 'word' && NEVER.has(token.upper)) && follows(list[i - 1]) && !(token.kind === 'string' && word(list[i - 1]) === 'X'));
    });
    list.forEach((token, i) => { if (gives[i]) scope.named.add(low(token)); });
    list.forEach((token, i) => {
      if (token.text !== '*' || token.kind !== 'other') return;
      if (dot(list[i - 1])) {
        const alias = list[i - 2]!;
        const source = scope.sources.find((item) => item.alias === low(alias));
        if (source?.table) { this.out.stars.push(source.table.name); if (source.own) this.out.names.push({ table: source.table.name, at: spot(alias) }); }
        else if (!source && isName(alias) && !alias.text.includes(HOLE)) { if (scope.sources.length) this.problem({ kind: 'table-missing', table: low(alias), column: null, certainty: this.certain(), at: spot(alias) }); else this.unread(PIECE); }
      } else if (i === 0 || comma(list[i - 1]) || ['DISTINCT', 'ALL'].includes(word(list[i - 1]))) for (const source of scope.sources) if (source.table) this.out.stars.push(source.table.name);
    });
    // The names a result gives are not columns of a table, so they are left out of the list itself.
    const shown = list.filter((_, i) => !gives[i]);
    this.expression(shown, { ...scope, named: new Set() }, local, 'read');
    return this.given(list, scope);
  }

  /** One `SELECT` with everything after it, up to a set operator. */
  private select(tokens: Token[], outer: Scope | null, local: Local, result: Set<string>): Made | null {
    const scope: Scope = { sources: [], named: result, outer, using: new Map() };
    const parts: { word: string; tokens: Token[] }[] = [];
    let part: Token[] = [];
    let name = 'SELECT';
    let depth = 0;
    const clause = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'WINDOW']);
    tokens.forEach((token, i) => {
      if (i === 0) return;
      if (open(token)) depth += 1; else if (close(token)) depth -= 1;
      if (depth === 0 && token.kind === 'word' && clause.has(token.upper) && !dot(tokens[i - 1]) && !(token.upper === 'FROM' && word(tokens[i - 1]) === 'DISTINCT')) { parts.push({ word: name, tokens: part }); name = token.upper; part = []; } else part.push(token);
    });
    parts.push({ word: name, tokens: part });
    const joins: Token[][] = [];
    for (const from of parts.filter((item) => item.word === 'FROM')) this.sources(from.tokens, scope, local, joins);
    const made = this.results(parts[0]!.tokens, scope, local);
    const starred = this.starred(parts[0]!.tokens, scope);
    for (const on of joins) this.expression(on, scope, local, 'join');
    for (const { word: kind, tokens: rest } of parts.slice(1)) {
      if (kind === 'FROM') continue;
      if (kind === 'LIMIT') this.expression(rest, { sources: [], named: new Set(), outer: null, bare: true }, local, 'read');
      else if (kind === 'ORDER') { this.order(rest, scope, local, starred); this.numbers(rest, made?.width ?? null); }
      else this.expression(rest, scope, local, kind === 'WHERE' ? 'filter' : 'read', kind === 'WINDOW');
      if (kind === 'GROUP') this.numbers(rest, made?.width ?? null);
    }
    return made;
  }
  /** `ORDER BY 2` and `GROUP BY 2` mean the second result. */
  private numbers(tokens: Token[], width: number | null): void {
    if (width === null) return;
    for (const [token, next] of split(tokens.slice(word(tokens[0]) === 'BY' ? 1 : 0))) if (token?.kind === 'other' && /^\d+$/.test(token.text) && (next === undefined || ['ASC', 'DESC', 'COLLATE', 'NULLS'].includes(word(next))) && (Number(token.text) < 1 || Number(token.text) > width)) this.problem({ kind: 'column-count', table: null, column: null, certainty: this.certain(), at: spot(token) });
  }
  /** The one name that a term of `ORDER BY` is, also in brackets of its own. */
  private alone(term: Token[]): Token | null {
    const end = open(term[0]) ? past(term, 0) : 1;
    if (term.length > end && !['ASC', 'DESC', 'COLLATE', 'NULLS'].includes(word(term[end]))) return null;
    if (open(term[0])) return this.alone(term.slice(1, end - 1));
    return isName(term[0]) ? term[0] : null;
  }
  /** A term of `ORDER BY` that is one name means the result of that name first, also one that a star gives. */
  private order(tokens: Token[], scope: Scope, local: Local, starred: ReadonlySet<string> | null): void {
    for (const term of split(tokens.slice(word(tokens[0]) === 'BY' ? 1 : 0))) {
      const alone = this.alone(term);
      if (alone && (scope.named.has(low(alone)) || starred?.has(low(alone)))) continue;
      const kept = this.out.problems.length;
      this.expression(term, scope, local, 'read');
      if (alone && !starred && this.out.problems.length > kept) { this.out.problems.length = kept; this.unread(UNKNOWN); }
    }
  }
  /** The names that the stars of a result list give. Null when one stands for columns that are not known. */
  private starred(list: Token[], scope: Scope): Set<string> | null {
    const out = new Set<string>();
    for (const item of split(list.slice(['DISTINCT', 'ALL'].includes(word(list[0])) ? 1 : 0))) {
      if (item.at(-1)?.text !== '*' || item.at(-1)!.kind !== 'other' || !(item.length === 1 || dot(item.at(-2)))) continue;
      const made = this.given(item, scope);
      if (!made) return null;
      for (const name of made) if (!HIDDEN.has(name)) out.add(name);
    }
    return out;
  }

  /** The names one result list gives. */
  private given(list: Token[], scope: Scope): Made | null {
    const made = new Made();
    let width: number | null = 0;
    const from = ['DISTINCT', 'ALL'].includes(word(list[0])) ? 1 : 0;
    for (const item of split(list.slice(from))) {
      const last = item.at(-1);
      if (!last || item.some((token) => token.text.includes(HOLE))) return null;
      if (last.text === '*' && last.kind === 'other') {
        const sources = (item.length === 1 ? scope.sources.filter((one) => !one.apart) : scope.sources.filter((one) => one.alias === low(item[0]!)));
        if (!sources.length || scope.natural || scope.using?.size) width = null;
        for (const source of sources) {
          if (!source.table && !source.made) return null;
          const size = source.table ? source.table.columns.size : source.made!.width;
          width = width === null || size === null ? null : width + size;
          for (const name of source.table ? source.table.columns.keys() : source.made!) made.add(name);
        }
        continue;
      }
      if (width !== null) width += 1;
      const base = dot(item[1]) ? 2 : 0;
      if (isName(item[base]) && (item.length === base + 2 || (item.length === base + 3 && word(item[base + 1]) === 'AS'))) made.behind.add(low(item[base]!));
      if (isName(last) && !(last.kind === 'word' && NEVER.has(last.upper)) && (item.length === 1 || dot(item.at(-2)) || word(item.at(-2)) === 'AS' || follows(item.at(-2)))) made.add(low(last));
    }
    made.width = width;
    return made;
  }

  /** The names a view gives. A fault inside it is a fault of every statement that reads it. */
  private view(token: Token): Made | null {
    const name = low(token);
    const view = this.schema.attached.get(`view:${name}`);
    if (this.within.has(name)) this.problem({ kind: 'view-circular', table: name, column: null, certainty: 'definite', at: spot(token) });
    if (!view?.body || this.within.has(name)) return null;
    const tokens = statements(tokenize(view.body))[0];
    if (!tokens) return null;
    const reader = new Reader(view.body, this.schema, new Map(), this.deep, new Set([...this.within, name]));
    const made = reader.query(tokens, null, new Map());
    for (const fault of reader.out.problems) if (this.deep || fault.kind === 'view-circular') this.problem({ ...fault, certainty: fault.certainty === 'definite' ? this.certain() : 'probable', at: spot(token), via: fault.via ?? `view ${name}` });
    for (const why of reader.out.unread) this.unread(why);
    if (!view.columns.length) return made;
    if (this.deep && made && made.width !== null && made.width !== view.columns.length) this.problem({ kind: 'column-count', table: name, column: null, certainty: this.certain(), at: spot(token), via: `view ${name}` });
    return madeOf(view.columns);
  }

  /** The tables of a `FROM`, and the conditions between them. */
  private sources(tokens: Token[], scope: Scope, local: Local, joins: Token[][]): void {
    let i = 0;
    let group = false;
    let natural = false;
    /** `NATURAL` is a `USING` of every column that both sides have. */
    const add = (source: Source): void => {
      const left = scope.sources.filter((one) => !one.apart);
      scope.sources.push(source);
      if (!natural) return;
      natural = false;
      const has = (one: Source): Iterable<string> | null => (one.table ? one.table.columns.keys() : one.made ?? null);
      const [right, others] = [has(source), left.map(has)];
      if (!right || others.includes(null)) { scope.natural = true; return; }
      const before = new Set(others.flatMap((names) => [...names!]));
      for (const name of right) if (before.has(name) && !HIDDEN.has(name)) scope.using!.set(name, (scope.using!.get(name) ?? 0) + 1);
    };
    const alias = (at: number): { name: string | null; next: number } => {
      const n = word(tokens[at]) === 'AS' ? at + 1 : at;
      const token = tokens[n];
      return isName(token) && !(token.kind === 'word' && AFTER_TABLE.has(token.upper)) && !token.text.includes(HOLE) ? { name: low(token), next: n + 1 } : { name: null, next: at };
    };
    while (i < tokens.length) {
      const token = tokens[i]!;
      const kind = word(token);
      if (kind === 'NATURAL') natural = true;
      if (comma(token) || ['JOIN', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'INNER', 'CROSS', 'NATURAL', 'DISTINCT'].includes(kind)) { i += 1; continue; }
      if (kind === 'USING' && open(tokens[i + 1])) {
        const list = items(tokens, i + 1);
        if (!group) for (const item of list.list) if (isName(item[0]) && !item[0].text.includes(HOLE)) this.shared(scope, item[0]);
        i = list.next;
        continue;
      }
      if (kind === 'ON' || kind === 'USING') {
        let end = i + 1;
        for (let depth = 0; end < tokens.length; end += 1) { if (open(tokens[end])) depth += 1; else if (close(tokens[end])) depth -= 1; if (depth === 0 && (comma(tokens[end]) || ['JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'NATURAL'].includes(word(tokens[end])))) break; }
        joins.push(tokens.slice(i + 1, end));
        i = end;
        continue;
      }
      if (kind === 'INDEXED' && word(tokens[i + 1]) === 'BY' && tokens[i + 2]) { this.indexed(tokens[i + 2]!, scope.sources.at(-1)?.table ?? null); i += 3; continue; }
      if (open(token)) {
        const end = past(tokens, i);
        const inner = tokens.slice(i + 1, end - 1);
        group = false;
        const before = scope.sources.length;
        if (['SELECT', 'WITH', 'VALUES'].includes(word(inner[0])) || inner[0]?.text.includes(HOLE)) { const made = this.query(inner, scope.outer, local); const as = alias(end); add({ alias: as.name ?? '', table: null, made }); i = as.next; }
        else { if (natural) scope.natural = true; natural = false; this.sources(inner, scope, local, joins); group = true; i = end; }
        const as = alias(end);
        if (group && as.name !== null) {
          // `(a) x` is `a` with the name `x`. What a name of a join means differs by the version of SQLite, so it is not read.
          group = false;
          const [one, more] = scope.sources.slice(before);
          if (one && !more) { one.alias = as.name; one.own = false; } else { this.unread('it gives a name to a join in brackets'); scope.sources.push({ alias: as.name, table: null, apart: true }); }
          i = as.next;
        }
        continue;
      }
      if (!isName(token) || (token.kind === 'word' && AFTER_TABLE.has(token.upper))) { i += 1; continue; }
      // A part that follows a table without a comma or `JOIN` is a clause. It can add a join, so names stay uncertain, but it is no table name.
      if (token.text.includes(HOLE) && i > 0 && !comma(tokens[i - 1]) && word(tokens[i - 1]) !== 'JOIN' && !dot(tokens[i + 1])) { add({ alias: '', table: null }); i += 1; continue; }
      const { token: name, next, other, main } = this.target(tokens, i)!;
      group = false;
      if (open(tokens[next])) {
        const after = past(tokens, next);
        const as = alias(after);
        // Its arguments can name the tables beside it.
        joins.push(tokens.slice(next, after));
        add({ alias: as.name ?? low(name), table: null, made: BUILT_IN.get(low(name)) ?? null });
        i = as.next;
        continue;
      }
      const as = alias(next);
      const common = name === token ? local.get(low(name)) : undefined;
      const table = other ? null : this.table(name, 'read', name === token ? local : new Map(), main);
      add({ alias: as.name ?? low(name), table, own: as.name === null, made: table || other ? null : common ? common.made : BUILT_IN.get(low(name)) ?? this.view(name) });
      i = as.next;
    }
  }
  private indexed(token: Token, table: Table | null): void {
    if (this.schema.attached.get(`index:${low(token)}`)?.table !== (table?.name ?? undefined) && !(table === null && this.schema.attached.has(`index:${low(token)}`))) this.problem({ kind: 'index-missing', table: table?.name ?? null, column: null, certainty: this.certain(table?.name ?? null), at: spot(token) });
  }
  /** One name of `USING (…)`: the table on the right has it, and one on the left. */
  private shared(scope: Scope, token: Token): void {
    const name = low(token);
    const right = scope.sources.at(-1);
    const left = scope.sources.slice(0, -1).filter((source) => !source.apart);
    if (!right || !left.length) return;
    const has = (source: Source): boolean | null => (source.table ? source.table.columns.has(name) : source.made ? source.made.has(name) : null);
    for (const side of [[right], left]) {
      const owner = side.find((source) => has(source));
      if (owner?.table) this.out.uses.push({ table: owner.table.name, column: name, role: 'join', at: spot(token) });
      else if (!owner && side.every((source) => has(source) === false)) { const table = side.length === 1 ? side[0]!.table?.name ?? null : null; this.problem({ kind: 'column-missing', table, column: name, certainty: this.certain(...side.map((source) => source.table?.name ?? null)), at: spot(token) }); return; }
    }
    scope.using!.set(name, (scope.using!.get(name) ?? 0) + 1);
  }

  /** A query: `WITH` names, then one or more `SELECT` joined by set operators. */
  query(tokens: Token[], outer: Scope | null, around: Local): Made | null {
    const { rest, local } = this.common(tokens, outer, around);
    if (['INSERT', 'REPLACE', 'UPDATE', 'DELETE'].includes(word(rest[0]))) { this.write(rest, outer, local); return null; }
    const pieces: Token[][] = [[]];
    let depth = 0;
    for (const [i, token] of rest.entries()) {
      if (open(token)) depth += 1; else if (close(token)) depth -= 1;
      if (depth === 0 && ['UNION', 'EXCEPT', 'INTERSECT'].includes(word(token)) && !dot(rest[i - 1])) pieces.push([]);
      else if (!(word(token) === 'ALL' && word(rest[i - 1]) === 'UNION')) pieces.at(-1)!.push(token);
    }
    // `ORDER BY` after a `UNION` uses the names that the parts give.
    let order: Token[] = [];
    const last = pieces.at(-1)!;
    if (pieces.length > 1) { let at = -1; depth = 0; last.forEach((token, i) => { if (open(token)) depth += 1; else if (close(token)) depth -= 1; if (at < 0 && depth === 0 && word(token) === 'ORDER' && !dot(last[i - 1])) at = i; }); if (at >= 0) order = last.splice(at); }
    const all: (Made | null)[] = [];
    const result = new Set<string>();
    for (const piece of pieces) {
      if (word(piece[0]) === 'SELECT') all.push(this.select(piece, outer, local, pieces.length > 1 ? new Set() : result));
      else if (word(piece[0]) === 'VALUES') all.push(this.values(piece.slice(1), outer, local));
      else { this.unread(PIECE); all.push(null); }
    }
    const [first] = all;
    const start = tokens[0];
    if (start && all.some((made) => made && first && made.width !== null && first.width !== null && made.width !== first.width)) this.problem({ kind: 'column-count', table: null, column: null, certainty: this.certain(), at: spot(start) });
    depth = 0;
    const limit = order.findIndex((token) => { if (open(token)) depth += 1; else if (close(token)) depth -= 1; return depth === 0 && word(token) === 'LIMIT'; });
    const terms = order.length ? split(order.slice(2, limit < 0 ? order.length : limit)) : [];
    this.numbers(terms.flatMap((term, i) => (i ? [{ text: ',', upper: ',', kind: 'other' as const, start: 0, end: 0 }, ...term] : term)), first?.width ?? null);
    const written = (list: Token[]): string => list.map((token) => token.text.toLowerCase()).join(' ');
    const shown = terms.length ? pieces.flatMap((piece) => { let deep = 0; const end = piece.findIndex((token) => { if (open(token)) deep += 1; else if (close(token)) deep -= 1; return deep === 0 && word(token) === 'FROM'; }); return split(piece.slice(1, end < 0 ? piece.length : end)).map((item) => `${written(item)} `); }) : [];
    for (const term of terms) {
      const end = term.findLastIndex((token) => !['ASC', 'DESC', 'NULLS', 'FIRST', 'LAST'].includes(word(token)));
      const alone = this.alone(term) ?? (isName(term[0]) && dot(term[1]) && isName(term[2]) && end <= 2 ? term[2] : null);
      if (term.some((token) => token.text.includes(HOLE)) || all.some((made) => !made || (alone && (made.has(low(alone)) || made.behind.has(low(alone)))))) continue;
      // Another expression has to be one of the results. Whether two texts mean the same is not decided here.
      if (alone && !dot(term[1])) this.problem({ kind: 'column-missing', table: null, column: low(alone), certainty: alone.kind === 'quoted' ? 'probable' : this.certain(), at: spot(alone) });
      else if (!(end === 0 && /^\d+$/.test(term[0]!.text)) && !shown.some((item) => item.startsWith(`${written(term.slice(0, end + 1))} `))) this.unread('it orders joined queries by an expression');
    }
    return first ?? null;
  }
  /** `(1, 2), (3, 4)`: rows of one length. Their columns are `column1` and so on. */
  private values(tokens: Token[], outer: Scope | null, local: Local): Made | null {
    this.expression(tokens, { sources: [], named: new Set(), outer, bare: true }, local, 'read');
    if (tokens.some((token) => token.text.includes(HOLE))) return null;
    const widths = split(tokens).map((row) => (open(row[0]) ? split(row.slice(1, -1)).length : -1));
    if (widths.some((width) => width !== widths[0])) this.problem({ kind: 'insert-count', table: null, column: null, certainty: this.certain(), at: spot(tokens[0]!) });
    return madeOf(Array.from({ length: Math.max(0, widths[0] ?? 0) }, (_, i) => `column${i + 1}`));
  }
  private common(tokens: Token[], outer: Scope | null, around: Local): { rest: Token[]; local: Local } {
    if (word(tokens[0]) !== 'WITH') return { rest: tokens, local: around };
    const local: Local = new Map(around);
    let i = word(tokens[1]) === 'RECURSIVE' ? 2 : 1;
    const bodies: { token: Token; body: Token[]; columns: Made | null }[] = [];
    while (i < tokens.length && isName(tokens[i])) {
      const token = tokens[i]!;
      let columns: Made | null = null;
      i += 1;
      if (open(tokens[i])) { columns = madeOf(items(tokens, i).list.flatMap((item) => (item[0] ? [low(item[0])] : []))); i = past(tokens, i); }
      local.set(low(token), { made: columns, faults: [] });
      if (word(tokens[i]) !== 'AS') break;
      i += 1;
      while (['NOT', 'MATERIALIZED'].includes(word(tokens[i]))) i += 1;
      const end = past(tokens, i);
      bodies.push({ token, body: tokens.slice(i + 1, end - 1), columns });
      i = end;
      if (!comma(tokens[i])) break;
      i += 1;
    }
    for (const { token, body, columns } of bodies) {
      const kept = this.out.problems;
      this.out.problems = [];
      const made = this.query(body, outer, local);
      if (columns && made && made.width !== null && made.width !== columns.width) this.problem({ kind: 'column-count', table: low(token), column: null, certainty: this.certain(), at: spot(token) });
      const common = local.get(low(token))!;
      common.faults.push(...this.out.problems);
      if (!columns) common.made = made;
      this.out.problems = kept;
    }
    return { rest: tokens.slice(i), local };
  }

  /** The faults of a trigger and of the triggers that it fires itself. */
  private fired(item: Attached): NonNullable<Attached['fired']> {
    if (item.fired) return item.fired;
    const name = `trigger ${item.name}`;
    if (this.within.has(name)) return { problems: [], unread: [] };
    const row = this.schema.tables.get(item.table ?? '') ?? null;
    const reader = new Reader(item.body, this.schema, new Map([['new', row], ['old', row]]), true, new Set([...this.within, name]));
    reader.read({ table: item.table });
    const found = { problems: reader.out.problems, unread: reader.out.unread };
    if (!this.within.size) item.fired = found;
    return found;
  }
  /** A trigger that this write fires, with a fault inside, or a view that no trigger lets it write to. */
  private fires(token: Token, event: 'INSERT' | 'UPDATE' | 'DELETE', set: ReadonlySet<string>, name = low(token), by: readonly string[] = []): void {
    const mine: (Attached & { fires: NonNullable<Attached['fires']> })[] = [];
    for (const item of this.schema.attached.values()) if (item.kind === 'trigger' && item.table === name && item.fires?.event === event) mine.push(item as (typeof mine)[number]);
    if (this.schema.attached.has(`view:${name}`) && !mine.some((item) => item.fires.instead)) this.problem({ kind: 'view-write', table: name, column: null, certainty: this.certain(name), at: spot(token) });
    if (this.deep) for (const item of mine) {
      if (item.fires.of.length && !item.fires.of.some((column) => set.has(column))) continue;
      const { problems, unread } = this.fired(item);
      // SQLite looks up the names of a trigger before it runs. A required column that is left out shows only when a row fires it.
      for (const fault of problems) this.problem({ ...fault, certainty: by.length || fault.certainty === 'probable' || fault.kind === 'insert-omits-required' ? 'probable' : this.certain(), at: spot(token), via: fault.via ?? `trigger ${item.name}` });
      for (const why of unread) this.unread(why);
    }
    // A key that deletes or empties the rows of another table fires the triggers there, if the database enforces keys.
    if (this.deep && event === 'DELETE' && !by.includes(name)) for (const table of this.schema.tables.values()) for (const key of table.foreign) if (key.to === name && !['NO ACTION', 'RESTRICT'].includes(key.onDelete)) this.fires(token, key.onDelete === 'CASCADE' ? 'DELETE' : 'UPDATE', new Set(key.columns), table.name, [...by, name]);
  }

  private write(all: Token[], outer: Scope | null, local: Local): void {
    const verb = word(all[0]);
    const cutIn = (tokens: Token[], from: number, ...ends: string[]): number => { let depth = 0; for (let j = from; j < tokens.length; j += 1) { if (open(tokens[j])) depth += 1; else if (close(tokens[j])) depth -= 1; else if (depth === 0 && ends.includes(word(tokens[j])) && !(word(tokens[j]) === 'ON' && word(tokens[j + 1]) !== 'CONFLICT')) return j; } return tokens.length; };
    const back = cutIn(all, 1, 'RETURNING');
    const tokens = all.slice(0, back);
    const otherwise = word(tokens[1]) === 'OR' ? word(tokens[2]) : verb === 'REPLACE' ? 'REPLACE' : null;
    const nameAt = verb === 'UPDATE' ? (otherwise ? 3 : 1) : verb === 'DELETE' ? 2 : tokens.findIndex((token) => word(token) === 'INTO') + 1;
    const target = nameAt > 0 ? this.target(tokens, nameAt) : null;
    if (!target) { this.unread(PIECE); return; }
    if (target.other) return;
    const { token } = target;
    const insert = verb === 'INSERT' || verb === 'REPLACE';
    const table = this.table(token, insert ? 'insert' : verb === 'UPDATE' ? 'update' : 'delete', local, target.main);
    // No trigger of this schema is on a temporary table.
    const fires = (event: 'INSERT' | 'UPDATE' | 'DELETE'): void => { if (target.main || !this.schema.temporary.has(low(token))) this.fires(token, event, changed); };
    const view = !table && this.schema.attached.has(`view:${low(token)}`) ? this.view(token) : null;
    let i = target.next;
    let alias: string | null = null;
    if (word(tokens[i]) === 'AS') { alias = low(tokens[i + 1]!); i += 2; } else if (!insert && isName(tokens[i]) && !AFTER_TABLE.has(tokens[i]!.upper) && !tokens[i]!.text.includes(HOLE)) { alias = low(tokens[i]!); i += 1; this.unread('it has an alias without AS, which SQLite does not take in a write'); }
    if (word(tokens[i]) === 'INDEXED' && tokens[i + 2]) { this.indexed(tokens[i + 2]!, table); i += 3; }
    const own: Source = { alias: alias ?? low(token), table, made: view, own: alias === null };
    const scope: Scope = { sources: [own], named: new Set(), outer, using: new Map() };
    const missing = (name: Token, role: ColumnUse['role']): void => {
      if (!isName(name) || name.text.includes(HOLE) || (!table && !view)) return;
      const column = table?.columns.get(low(name));
      if (column) { this.out.uses.push({ table: table!.name, column: low(name), role, at: spot(name) }); if (column.generated && (role === 'set' || role === 'insert')) this.problem({ kind: 'generated-write', table: table!.name, column: column.name, certainty: this.certain(table!.name), at: spot(name) }); }
      else if (!view?.has(low(name)) && !(HIDDEN.has(low(name)) && table?.rowid)) this.problem({ kind: 'column-missing', table: table?.name ?? low(token), column: low(name), certainty: this.certain(table?.name ?? null), at: spot(name), ...(role === 'conflict' ? {} : { written: true }) });
    };
    const certainty = this.certain(table?.name ?? null);
    const changed = new Set<string>();
    const cut = (from: number, ...ends: string[]): number => cutIn(tokens, from, ...ends);
    const sets = (from: number, to: number): void => {
      // `SET a = x, (b, c) = (…)`
      for (const piece of split(tokens.slice(from, to))) {
        const eq = piece.findIndex((item) => item.text === '=');
        if (eq <= 0) continue;
        const names = open(piece[0]) ? items(piece, 0).list.map((item) => item[0]!) : [piece[0]!];
        for (const name of names) { missing(name, 'set'); changed.add(low(name)); }
        this.expression(piece.slice(eq + 1), scope, local, 'read');
      }
    };
    /** Keys of this table to a table that is gone: SQLite looks the parent up for each write, when keys are enforced. */
    const orphan = (columns: ReadonlySet<string> | null): void => { for (const key of table?.foreign ?? []) if (!this.schema.tables.has(key.to) && !this.schema.uncertain.has(key.to) && (!columns || key.columns.some((name) => columns.has(name)))) this.problem({ kind: 'parent-missing', table: key.to, column: null, certainty: 'probable', at: spot(token) }); };
    if (insert) {
      let named: string[] | null = null;
      if (open(tokens[i]) && !['SELECT', 'WITH'].includes(word(tokens[i + 1]))) {
        const list = items(tokens, i);
        for (const item of list.list) if (item[0]) missing(item[0], 'insert');
        named = list.list.map((item) => (item[0] ? low(item[0]) : ''));
        i = list.next;
      }
      const source = tokens.slice(i, cut(i, 'ON'));
      const holes = named?.some((name) => name.includes(HOLE)) || source.some((item) => item.text.includes(HOLE));
      const empty = word(source[0]) === 'DEFAULT';
      // `VALUES` always gives a row. A `SELECT` may give none, and `IGNORE` leaves the row out without a word.
      const row = word(source[0]) === 'VALUES' || empty;
      if (table && (named || empty) && !named?.some((name) => name.includes(HOLE))) for (const column of table.columns.values()) if (column.notNull && !column.hasDefault && !column.rowid && !column.generated && !named?.includes(column.name)) { const skips = otherwise === 'IGNORE' || (otherwise === null && column.skipsNull); this.problem({ kind: 'insert-omits-required', table: table.name, column: column.name, certainty: row && !skips ? certainty : 'probable', at: spot(token), ...(skips ? { skips } : {}) }); }
      if (!source.length) this.unread(PIECE);
      const given = word(source[0]) === 'VALUES' ? this.values(source.slice(1), outer, local) : ['SELECT', 'WITH'].includes(word(source[0])) ? this.query(source, outer, local) : null;
      const wanted = named?.length ?? (table ? [...table.columns.values()].filter((column) => !column.generated).length : view?.width ?? null);
      if (!holes && given && given.width !== null && wanted !== null && given.width !== wanted) this.problem({ kind: 'insert-count', table: table?.name ?? low(token), column: null, certainty, at: spot(token) });
      fires('INSERT');
      orphan(null);
      scope.sources.push({ alias: 'excluded', table, made: view, apart: true });
      for (let conflict = cut(i, 'ON'); conflict < tokens.length;) {
        const next = cut(conflict + 1, 'ON');
        let j = conflict + 2;
        if (open(tokens[j])) {
          const list = items(tokens, j);
          const names = list.list.map((item) => (isName(item[0]) && (item.length === 1 || word(item[1]) === 'COLLATE') ? low(item[0]) : null));
          for (const item of list.list) if (isName(item[0]) && (item.length === 1 || word(item[1]) === 'COLLATE')) missing(item[0], 'conflict');
          const filtered = word(tokens[list.next]) === 'WHERE';
          const keys = table ? [...table.unique, ...[...this.schema.attached.values()].filter((item) => item.kind === 'index' && item.unique && item.table === table.name)] : [];
          const fits = keys.some((key) => (!key.partial || filtered) && key.columns.length === names.length && key.columns.every((name) => names.includes(name))) || (names.length === 1 && HIDDEN.has(names[0] ?? '') && table?.rowid === true);
          if (table && names.every((name) => name !== null && (table.columns.has(name) || HIDDEN.has(name))) && !fits) this.problem({ kind: 'conflict-target-missing', table: table.name, column: names.join(', '), certainty, at: { start: tokens[j]!.start, end: tokens[list.next - 1]!.end } });
          else if (table && names.includes(null)) this.unread('it has ON CONFLICT with an expression');
          j = list.next;
          if (filtered) { const end = tokens.findIndex((item, index) => index >= j && word(item) === 'DO'); this.expression(tokens.slice(j + 1, end < 0 ? next : end), scope, local, 'filter'); }
        }
        const set = tokens.findIndex((item, index) => index >= j && index < next && word(item) === 'SET');
        if (set > 0) { const where = Math.min(cut(set, 'WHERE'), next); sets(set + 1, where); this.expression(tokens.slice(where + 1, next), scope, local, 'filter'); }
        conflict = next;
      }
      if (changed.size) fires('UPDATE');
      scope.sources.pop();
    } else if (verb === 'UPDATE') {
      const set = tokens.findIndex((item, index) => index >= i && word(item) === 'SET');
      if (set < 0) { this.unread(PIECE); return; }
      const from = cut(set, 'FROM');
      const where = cut(set, 'WHERE');
      const joins: Token[][] = [];
      if (from < where) this.sources(tokens.slice(from + 1, where), scope, local, joins);
      sets(set + 1, Math.min(from, where));
      for (const on of joins) this.expression(on, scope, local, 'join');
      this.expression(tokens.slice(where + 1), scope, local, 'filter');
      fires('UPDATE');
      orphan(changed);
    } else { this.expression(tokens.slice(i), scope, local, 'filter'); fires('DELETE'); orphan(null); }
    if (!insert && cut(i, 'ORDER', 'LIMIT') < tokens.length) this.unread('it has ORDER BY or LIMIT in a write, which SQLite takes only when it is built for that');
    // `RETURNING` sees the row that was written, by the name of the table and not by its alias, and no other table.
    if (back < all.length) this.results(all.slice(back + 1), { ...scope, sources: [{ ...own, alias: low(token), own: true }], named: new Set() }, local);
  }

  read(inside: { table: string | null } | null): void {
    const all = statements(tokenize(this.text));
    if (!all.length) this.unread(PIECE);
    for (const tokens of all) {
      this.out.partial = tokens.some((token) => token.text.includes(HOLE));
      let list = tokens;
      if (word(list[0]) === 'EXPLAIN') list = list.slice(word(list[1]) === 'QUERY' ? 3 : 1);
      const first = word(list[0]);
      // A trigger body reads the row that fired it as `NEW` and `OLD`.
      const outer: Scope | null = inside ? { sources: inside.table ? [...this.rows].map(([alias, table]) => ({ alias, table, apart: true })) : [], named: new Set(), outer: null, bare: true } : null;
      if (['SELECT', 'WITH', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'VALUES'].includes(first)) { if (brokenOff(list, this.text)) this.unread(PIECE); this.query(list, outer, new Map()); }
      else if (['CREATE', 'ALTER', 'DROP', 'REINDEX', 'ANALYZE', 'VACUUM'].includes(first)) this.unread('it changes the schema');
      else if (['PRAGMA', 'BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'ATTACH', 'DETACH'].includes(first)) this.unread(`it is ${first}`);
      else this.unread(PIECE);
    }
  }
}

/**
 * Checks one text. `inside` is the table of a trigger, or a view when its table is null. `deep` also follows the views it
 * reads and the triggers it fires.
 */
export function checkStatement(written: string, schema: Schema, inside: { table: string | null } | null = null, deep = true): StatementCheck {
  // `{NAME}` in a text is a place that code fills in later. The length stays, so every offset does.
  const text = written.replace(/\{\w+\}/g, (hole) => HOLE.repeat(hole.length));
  const row = inside?.table ? schema.tables.get(inside.table) ?? null : null;
  const reader = new Reader(text, schema, new Map(inside?.table ? [['new', row], ['old', row]] : []), deep, new Set(), inside !== null);
  reader.read(inside);
  const { out } = reader;
  // Text that is broken off, or that ends in the middle, was never refused by SQLite for a name.
  const partial = text.includes(HOLE);
  // A trigger runs only when a row fires it, so what the rows decide is not sure there.
  const problems = out.problems.map((one) => (out.unread.includes(PIECE) || (inside?.table && one.kind === 'insert-omits-required') ? { ...one, certainty: 'probable' as const } : one));
  const seen = new Set<string>();
  const once = <T extends object>(list: T[]): T[] => list.filter((item) => { const key = JSON.stringify(item); if (seen.has(key)) return false; seen.add(key); return true; });
  return { ...out, partial, problems: once(problems), uses: once(out.uses), stars: [...new Set(out.stars)].sort(), tables: once(out.tables), names: once(out.names) };
}

/** Whether a single read can provide a row on the supplied declared schema. Row presence is a runtime question. */
export function checkReadResult(written: string, schema: Schema): { state: 'query-error' | 'row-possible' | 'unknown'; check: StatementCheck } {
  const check = checkStatement(written, schema);
  const parts = statements(tokenize(written));
  if (parts.length !== 1 || word(parts[0]?.[0]) !== 'SELECT' || check.partial || schema.gaps.length) return { state: 'unknown', check };
  if (check.problems.some((problem) => problem.certainty === 'definite' && !problem.skips)) return { state: 'query-error', check };
  return { state: check.problems.length || check.unread.length ? 'unknown' : 'row-possible', check };
}

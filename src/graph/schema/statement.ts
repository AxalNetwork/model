/**
 * Does one SQL statement of the code fit one schema?
 *
 * Names are bound as SQLite binds them: an alias first, then the tables of the same `SELECT`, then those around it.
 * A column counts as missing only when every table that could give it is known and none has it.
 */
import { HOLE, isName, statements, tokenize, type Token } from '../extract/sql.ts';
import { items } from './ddl.ts';
import type { Schema, Table } from './history.ts';

export type ProblemKind = 'table-missing' | 'column-missing' | 'insert-omits-required' | 'insert-count' | 'conflict-target-missing' | 'index-missing';
/** `definite`: SQLite refuses the statement. `probable`: a part that is not known could still supply the name. */
export interface Problem { kind: ProblemKind; table: string | null; column: string | null; certainty: 'definite' | 'probable'; /** Offset in the text. */ at: { start: number; end: number } }
export interface ColumnUse { table: string; column: string; /** `filter` chooses rows, `join` ties them, `set` and `insert` change them, `read` returns or orders them. */ role: 'read' | 'filter' | 'join' | 'set' | 'insert' | 'conflict'; at: { start: number; end: number } }
export interface StatementCheck { problems: Problem[]; uses: ColumnUse[]; /** Tables whose every column is returned, so a reader of the row is where a lost column shows. */ stars: string[]; /** Tables the statement names. */ tables: { name: string; op: 'read' | 'insert' | 'update' | 'delete' }[]; /** Part of the text is put together at run time. */ partial: boolean; /** A table name itself is computed. */ computed: boolean }

const WORDS = new Set(['SELECT', 'DISTINCT', 'ALL', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'GLOB', 'MATCH', 'REGEXP', 'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AS', 'ON', 'USING', 'JOIN', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'INNER', 'CROSS', 'NATURAL', 'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST', 'UNION', 'EXCEPT', 'INTERSECT', 'VALUES', 'INSERT', 'INTO', 'UPDATE', 'SET', 'DELETE', 'REPLACE', 'IGNORE', 'ABORT', 'FAIL', 'ROLLBACK', 'CONFLICT', 'DO', 'NOTHING', 'RETURNING', 'WITH', 'RECURSIVE', 'MATERIALIZED', 'COLLATE', 'NOCASE', 'BINARY', 'RTRIM', 'ESCAPE', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'DEFAULT', 'OVER', 'PARTITION', 'ROWS', 'RANGE', 'PRECEDING', 'FOLLOWING', 'UNBOUNDED', 'CURRENT', 'ROW', 'WINDOW', 'FILTER', 'INDEXED', 'CAST', 'INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'INT', 'RAISE', 'ISNULL', 'NOTNULL']);
const HIDDEN = new Set(['rowid', 'oid', '_rowid_']);
const AFTER_TABLE = new Set(['WHERE', 'JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'NATURAL', 'ON', 'USING', 'GROUP', 'ORDER', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING', 'WINDOW', 'HAVING', 'SET', 'INDEXED', 'NOT', 'VALUES', 'SELECT', 'DEFAULT', 'AS']);

/** The names that a subquery, a `WITH` name or a view gives. Null when they are not known. */
type Made = Set<string>;
type Local = Map<string, Made | null>;

/** One place names are looked up: a `SELECT`, or the table a write changes. A null table has columns that are not known here. */
interface Scope { sources: { alias: string; table: Table | null; made?: Made | null }[]; named: Set<string>; outer: Scope | null }

const low = (token: Token): string => token.text.toLowerCase();
const word = (token: Token | undefined): string => (token?.kind === 'word' ? token.upper : '');
const open = (token: Token | undefined): boolean => token?.kind === 'other' && token.text === '(';
const close = (token: Token | undefined): boolean => token?.kind === 'other' && token.text === ')';
/** What an expression can end with, so a name after it is the name of the result. */
const follows = (token: Token | undefined): boolean => close(token) || word(token) === 'END' || token?.kind === 'string' || (isName(token) && !WORDS.has(token.upper));
/** The index after the bracket that opens at `at`. */
const past = (tokens: Token[], at: number): number => { let depth = 0; for (let i = at; i < tokens.length; i += 1) { if (open(tokens[i])) depth += 1; else if (close(tokens[i])) { depth -= 1; if (depth === 0) return i + 1; } } return tokens.length; };

class Reader {
  readonly out: StatementCheck = { problems: [], uses: [], stars: [], tables: [], partial: false, computed: false };
  private readonly schema: Schema;
  private readonly rows: Map<string, Table | null>;
  /** Views that are being read, so that two that name each other end. */
  private readonly within: ReadonlySet<string>;
  constructor(schema: Schema, rows: Map<string, Table | null>, within: ReadonlySet<string> = new Set()) { this.schema = schema; this.rows = rows; this.within = within; }

  private table(token: Token, op: StatementCheck['tables'][number]['op'], local: Local): Table | null {
    const name = low(token);
    if (name.includes(HOLE)) { this.out.computed = true; return null; }
    if (local.has(name) || /^(?:sqlite_|pragma_|json_each$|json_tree$|generate_series$)/.test(name)) return null;
    this.out.tables.push({ name, op });
    const found = this.schema.tables.get(name);
    if (found) return found.opaque ? null : found;
    if (!this.schema.attached.has(`view:${name}`) && !this.schema.uncertain.has(name)) this.out.problems.push({ kind: 'table-missing', table: name, column: null, certainty: 'definite', at: { start: token.start, end: token.end } });
    return null;
  }

  /** `known` is false when a computed part of the text could add a table. */
  private look(scope: Scope, qualifier: Token | null, token: Token, role: ColumnUse['role']): void {
    const name = low(token);
    if (name.includes(HOLE)) return;
    const at = { start: token.start, end: token.end };
    let unknown = false;
    for (let here: Scope | null = scope; here; here = here.outer) {
      const sources = qualifier ? here.sources.filter((source) => source.alias === low(qualifier)) : here.sources;
      const owner = sources.find((source) => source.table?.columns.has(name));
      if (owner) { this.out.uses.push({ table: owner.table!.name, column: name, role, at }); return; }
      if (sources.some((source) => source.made?.has(name))) return;
      if (!qualifier && here.named.has(name)) return;
      if (HIDDEN.has(name) && sources.length) return;
      if (qualifier && sources.length) {
        // The alias names one table, and that table does not have the column.
        const { table, made } = sources[0]!;
        if (table || made) this.out.problems.push({ kind: 'column-missing', table: table?.name ?? null, column: name, certainty: table && this.schema.uncertain.has(table.name) ? 'probable' : 'definite', at });
        return;
      }
      unknown ||= here.sources.some((source) => (source.table === null ? !source.made : this.schema.uncertain.has(source.table.name)));
    }
    if (qualifier) return;
    const candidates = scope.sources.flatMap((source) => (source.table ? [source.table.name] : []));
    // SQLite reads an unknown name in double quotes as text.
    if (!scope.sources.some((source) => source.table || source.made) || token.kind === 'quoted') return;
    this.out.problems.push({ kind: 'column-missing', table: candidates.length === 1 && scope.sources.length === 1 ? candidates[0]! : null, column: name, certainty: unknown || this.out.partial ? 'probable' : 'definite', at });
  }

  /** Names in an expression. A bracket with a `SELECT` is a statement of its own, inside this scope. */
  private expression(tokens: Token[], scope: Scope, local: Local, role: ColumnUse['role']): void {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (open(token)) {
        const end = past(tokens, i);
        const inner = tokens.slice(i + 1, close(tokens[end - 1]) ? end - 1 : end);
        if (['SELECT', 'WITH', 'VALUES'].includes(word(inner[0]))) this.query(inner, scope, local); else this.expression(inner, scope, local, role);
        i = end - 1;
        continue;
      }
      if (!isName(token) || token.kind === 'string' || (token.kind === 'word' && WORDS.has(token.upper) && tokens[i + 1]?.text !== '.')) continue;
      if (word(tokens[i - 1]) === 'AS' || word(tokens[i - 1]) === 'COLLATE') continue;
      // `:name`, `@name` and `$name` are values.
      if (tokens[i - 1]?.kind === 'other' && [':', '@', '$'].includes(tokens[i - 1]!.text)) continue;
      if (tokens[i + 1]?.text === '.' && tokens[i + 2]) {
        if (isName(tokens[i + 2])) this.look(scope, token, tokens[i + 2]!, role);
        i += 2;
        continue;
      }
      if (open(tokens[i + 1])) continue;
      this.look(scope, null, token, role);
    }
  }

  /** One `SELECT` with everything after it, up to a set operator. */
  private select(tokens: Token[], outer: Scope | null, local: Local, result: Set<string>): Made | null {
    const scope: Scope = { sources: [], named: result, outer };
    const parts: { word: string; tokens: Token[] }[] = [];
    let part: Token[] = [];
    let name = 'SELECT';
    let depth = 0;
    const clause = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'WINDOW']);
    tokens.forEach((token, i) => {
      if (i === 0) return;
      if (open(token)) depth += 1; else if (close(token)) depth -= 1;
      if (depth === 0 && token.kind === 'word' && clause.has(token.upper) && tokens[i - 1]?.text !== '.' && !(token.upper === 'FROM' && word(tokens[i - 1]) === 'DISTINCT')) { parts.push({ word: name, tokens: part }); name = token.upper; part = []; } else part.push(token);
    });
    parts.push({ word: name, tokens: part });
    const joins: Token[][] = [];
    for (const from of parts.filter((item) => item.word === 'FROM')) this.sources(from.tokens, scope, local, joins);
    const list = parts[0]!.tokens;
    // Names that the result gives itself can be used after it.
    // A name inside a bracket belongs to a query of its own.
    let inside = 0;
    const gives = list.map((token, i) => {
      if (open(token)) inside += 1; else if (close(token)) inside -= 1;
      if (inside !== 0 || i === 0 || !isName(token)) return false;
      return word(list[i - 1]) === 'AS' || (token.kind !== 'string' && !WORDS.has(token.upper) && (list[i + 1]?.text === ',' || i === list.length - 1) && follows(list[i - 1]));
    });
    list.forEach((token, i) => { if (gives[i]) scope.named.add(low(token)); });
    list.forEach((token, i) => {
      if (token.text !== '*' || token.kind !== 'other') return;
      if (list[i - 1]?.text === '.') { const source = scope.sources.find((item) => item.alias === low(list[i - 2]!)); if (source?.table) this.out.stars.push(source.table.name); }
      else if (i === 0 || list[i - 1]?.text === ',' || ['DISTINCT', 'ALL'].includes(word(list[i - 1]))) for (const source of scope.sources) if (source.table) this.out.stars.push(source.table.name);
    });
    // The names a result gives are not columns of a table, so they are left out of the list itself.
    const shown = list.filter((_, i) => !gives[i]);
    this.expression(shown, { ...scope, named: new Set() }, local, 'read');
    for (const on of joins) this.expression(on, scope, local, 'join');
    for (const { word: kind, tokens: rest } of parts.slice(1)) if (kind !== 'FROM') this.expression(rest, scope, local, kind === 'WHERE' ? 'filter' : 'read');
    return this.given(list, scope);
  }

  /** The names one result list gives. */
  private given(list: Token[], scope: Scope): Made | null {
    const made: Made = new Set();
    let from = ['DISTINCT', 'ALL'].includes(word(list[0])) ? 1 : 0;
    let depth = 0;
    for (let i = from; i <= list.length; i += 1) {
      if (open(list[i])) depth += 1; else if (close(list[i])) depth -= 1;
      if (i < list.length && !(depth === 0 && list[i]!.text === ',')) continue;
      const item = list.slice(from, i);
      from = i + 1;
      const last = item.at(-1);
      if (!last || item.some((token) => token.text.includes(HOLE))) return null;
      if (last.text === '*' && last.kind === 'other') {
        for (const source of item.length === 1 ? scope.sources : scope.sources.filter((one) => one.alias === low(item[0]!))) {
          if (!source.table && !source.made) return null;
          for (const name of source.table ? source.table.columns.keys() : source.made!) made.add(name);
        }
      } else if (isName(last) && (item.length === 1 || item.at(-2)!.text === '.' || word(item.at(-2)) === 'AS' || follows(item.at(-2)))) made.add(low(last));
    }
    return made;
  }

  /** The names a view gives. SQLite rewrites a view after a rename, so its text no longer says them then. */
  private view(name: string): Made | null {
    const view = this.schema.attached.get(`view:${name}`);
    if (!view?.body || view.renamed.length || this.within.has(name)) return null;
    if (view.columns.length) return new Set(view.columns);
    const tokens = statements(tokenize(view.body))[0];
    if (!tokens) return null;
    const reader = new Reader(this.schema, new Map(), new Set([...this.within, name]));
    return reader.query(tokens, null, new Map());
  }

  /** The tables of a `FROM`, and the conditions between them. */
  private sources(tokens: Token[], scope: Scope, local: Local, joins: Token[][]): void {
    let i = 0;
    const alias = (at: number): { name: string | null; next: number } => {
      const n = word(tokens[at]) === 'AS' ? at + 1 : at;
      const token = tokens[n];
      return isName(token) && !(token.kind === 'word' && AFTER_TABLE.has(token.upper)) && !token.text.includes(HOLE) ? { name: low(token), next: n + 1 } : { name: null, next: at };
    };
    while (i < tokens.length) {
      const token = tokens[i]!;
      const kind = word(token);
      if (token.text === ',' || ['JOIN', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'INNER', 'CROSS', 'NATURAL', 'DISTINCT'].includes(kind)) { i += 1; continue; }
      if (kind === 'ON' || kind === 'USING') {
        let end = i + 1;
        for (let depth = 0; end < tokens.length; end += 1) { if (open(tokens[end])) depth += 1; else if (close(tokens[end])) depth -= 1; if (depth === 0 && (tokens[end]!.text === ',' || ['JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'NATURAL'].includes(word(tokens[end])))) break; }
        joins.push(tokens.slice(i + 1, end));
        i = end;
        continue;
      }
      if (kind === 'INDEXED' && word(tokens[i + 1]) === 'BY' && tokens[i + 2]) {
        const name = low(tokens[i + 2]!);
        if (!this.schema.attached.has(`index:${name}`)) this.out.problems.push({ kind: 'index-missing', table: scope.sources.at(-1)?.table?.name ?? null, column: null, certainty: 'definite', at: { start: tokens[i + 2]!.start, end: tokens[i + 2]!.end } });
        i += 3;
        continue;
      }
      if (open(token)) {
        const end = past(tokens, i);
        const inner = tokens.slice(i + 1, end - 1);
        if (['SELECT', 'WITH', 'VALUES'].includes(word(inner[0])) || inner[0]?.text.includes(HOLE)) { const made = this.query(inner, scope.outer, local); const as = alias(end); scope.sources.push({ alias: as.name ?? '', table: null, made }); i = as.next; }
        else { this.sources(inner, scope, local, joins); i = end; }
        continue;
      }
      if (!isName(token) || (token.kind === 'word' && AFTER_TABLE.has(token.upper))) { i += 1; continue; }
      // A part that follows a table without a comma or `JOIN` is a clause. It can add a join, so names stay uncertain, but it is no table name.
      if (token.text.includes(HOLE) && i > 0 && tokens[i - 1]!.text !== ',' && word(tokens[i - 1]) !== 'JOIN' && tokens[i + 1]?.text !== '.') { scope.sources.push({ alias: '', table: null }); i += 1; continue; }
      const dotted = tokens[i + 1]?.text === '.' && isName(tokens[i + 2]);
      const name = dotted ? tokens[i + 2]! : token;
      const next = i + (dotted ? 3 : 1);
      if (open(tokens[next])) { const as = alias(past(tokens, next)); this.expression(tokens.slice(next, past(tokens, next)), scope, local, 'read'); scope.sources.push({ alias: as.name ?? low(name), table: null }); i = as.next; continue; }
      const as = alias(next);
      const table = this.table(name, 'read', local);
      scope.sources.push({ alias: as.name ?? low(name), table, made: table ? null : local.has(low(name)) ? local.get(low(name)) ?? null : this.view(low(name)) });
      i = as.next;
    }
  }

  /** A query: `WITH` names, then one or more `SELECT` joined by set operators. */
  query(tokens: Token[], outer: Scope | null, around: Local): Made | null {
    const { rest, local } = this.common(tokens, outer, around);
    if (['INSERT', 'REPLACE', 'UPDATE', 'DELETE'].includes(word(rest[0]))) { this.write(rest, outer, local); return null; }
    let start = 0;
    let depth = 0;
    // `ORDER BY` after a `UNION` uses the names that the first `SELECT` gave.
    const result = new Set<string>();
    let made: Made | null | undefined;
    for (let i = 0; i <= rest.length; i += 1) {
      const token = rest[i];
      if (open(token)) depth += 1; else if (close(token)) depth -= 1;
      if (token && !(depth === 0 && ['UNION', 'EXCEPT', 'INTERSECT'].includes(word(token)))) continue;
      const piece = rest.slice(start, i);
      if (word(piece[0]) === 'SELECT') { const names = this.select(piece, outer, local, result); if (made === undefined) made = names; }
      else if (word(piece[0]) === 'VALUES') this.expression(piece.slice(1), { sources: [], named: new Set(), outer }, local, 'read');
      start = i + (word(rest[i + 1]) === 'ALL' ? 2 : 1);
    }
    return made ?? null;
  }
  private common(tokens: Token[], outer: Scope | null, around: Local): { rest: Token[]; local: Local } {
    if (word(tokens[0]) !== 'WITH') return { rest: tokens, local: around };
    const local = new Map(around);
    let i = word(tokens[1]) === 'RECURSIVE' ? 2 : 1;
    const bodies: { name: string; body: Token[]; columns: Made | null }[] = [];
    while (i < tokens.length && isName(tokens[i])) {
      const name = low(tokens[i]!);
      let columns: Made | null = null;
      i += 1;
      if (open(tokens[i])) { columns = new Set(items(tokens, i).list.flatMap((item) => (item[0] ? [low(item[0])] : []))); i = past(tokens, i); }
      local.set(name, columns);
      if (word(tokens[i]) !== 'AS') break;
      i += 1;
      while (['NOT', 'MATERIALIZED'].includes(word(tokens[i]))) i += 1;
      const end = past(tokens, i);
      bodies.push({ name, body: tokens.slice(i + 1, end - 1), columns });
      i = end;
      if (tokens[i]?.text !== ',') break;
      i += 1;
    }
    for (const { name, body, columns } of bodies) { const made = this.query(body, outer, local); if (!columns) local.set(name, made); }
    return { rest: tokens.slice(i), local };
  }

  private write(tokens: Token[], outer: Scope | null, local: Local): void {
    const verb = word(tokens[0]);
    const nameAt = verb === 'UPDATE' ? (word(tokens[1]) === 'OR' ? 3 : 1) : verb === 'DELETE' ? 2 : tokens.findIndex((token) => word(token) === 'INTO') + 1;
    const token = tokens[nameAt];
    if (!isName(token)) return;
    const insert = verb === 'INSERT' || verb === 'REPLACE';
    const table = this.table(token, insert ? 'insert' : verb === 'UPDATE' ? 'update' : 'delete', local);
    let i = nameAt + 1;
    let alias = low(token);
    if (word(tokens[i]) === 'AS') { alias = low(tokens[i + 1]!); i += 2; } else if (!insert && isName(tokens[i]) && !AFTER_TABLE.has(tokens[i]!.upper) && !tokens[i]!.text.includes(HOLE)) { alias = low(tokens[i]!); i += 1; }
    const scope: Scope = { sources: [{ alias, table }, ...(alias === low(token) ? [] : [{ alias: low(token), table }])], named: new Set(), outer };
    const missing = (name: Token, role: ColumnUse['role']): void => {
      if (!table || !isName(name) || name.text.includes(HOLE)) return;
      const at = { start: name.start, end: name.end };
      if (table.columns.has(low(name))) this.out.uses.push({ table: table.name, column: low(name), role, at });
      else if (!HIDDEN.has(low(name))) this.out.problems.push({ kind: 'column-missing', table: table.name, column: low(name), certainty: this.schema.uncertain.has(table.name) ? 'probable' : 'definite', at });
    };
    const certainty = table && !this.schema.uncertain.has(table.name) && !this.out.partial ? 'definite' as const : 'probable' as const;
    const cut = (from: number, ...ends: string[]): number => { let depth = 0; for (let j = from; j < tokens.length; j += 1) { if (open(tokens[j])) depth += 1; else if (close(tokens[j])) depth -= 1; else if (depth === 0 && ends.includes(word(tokens[j])) && !(word(tokens[j]) === 'ON' && word(tokens[j + 1]) !== 'CONFLICT')) return j; } return tokens.length; };
    const sets = (from: number, to: number): void => {
      // `SET a = x, (b, c) = (…)`
      let piece: Token[] = [];
      let depth = 0;
      const flush = (): void => {
        const eq = piece.findIndex((item) => item.text === '=');
        if (eq > 0) { if (open(piece[0])) for (const item of items(piece, 0).list) missing(item[0]!, 'set'); else missing(piece[0]!, 'set'); this.expression(piece.slice(eq + 1), scope, local, 'read'); }
        piece = [];
      };
      for (const item of tokens.slice(from, to)) { if (open(item)) depth += 1; else if (close(item)) depth -= 1; if (item.text === ',' && depth === 0) flush(); else piece.push(item); }
      flush();
    };
    if (insert) {
      let named: string[] | null = null;
      if (open(tokens[i]) && !['SELECT', 'WITH'].includes(word(tokens[i + 1]))) {
        const list = items(tokens, i);
        for (const item of list.list) if (item[0]) missing(item[0], 'insert');
        named = list.list.map((item) => (item[0] ? low(item[0]) : ''));
        i = list.next;
      }
      if (table && named && !named.some((name) => name.includes(HOLE))) for (const column of table.columns.values()) if (column.notNull && !column.hasDefault && !column.rowid && !column.generated && !named.includes(column.name)) this.out.problems.push({ kind: 'insert-omits-required', table: table.name, column: column.name, certainty, at: { start: token.start, end: token.end } });
      const conflict = cut(i, 'ON');
      const source = tokens.slice(i, cut(i, 'ON', 'RETURNING'));
      if (word(source[0]) === 'VALUES') {
        const count = items(source, 1).list.length;
        if (table && !named && !source.some((item) => item.text.includes(HOLE)) && count !== [...table.columns.values()].filter((column) => !column.generated).length) this.out.problems.push({ kind: 'insert-count', table: table.name, column: null, certainty, at: { start: token.start, end: token.end } });
        this.expression(source.slice(1), { sources: [], named: new Set(), outer }, local, 'read');
      } else if (['SELECT', 'WITH'].includes(word(source[0]))) this.query(source, outer, local);
      if (conflict < tokens.length) {
        let j = conflict + 2;
        if (open(tokens[j])) {
          const list = items(tokens, j);
          const target = list.list.map((item) => (item.length === 1 && isName(item[0]) ? low(item[0]) : null));
          for (const item of list.list) if (item.length === 1) missing(item[0]!, 'conflict');
          const keys = table ? [...table.unique, ...[...this.schema.attached.values()].filter((item) => item.kind === 'index' && item.unique && item.table === table.name)] : [];
          if (table && target.every((name) => name !== null && table.columns.has(name)) && !keys.some((key) => key.columns.length === target.length && key.columns.every((name) => target.includes(name)))) this.out.problems.push({ kind: 'conflict-target-missing', table: table.name, column: target.join(', '), certainty: keys.some((key) => key.columns.includes('<expression>')) ? 'probable' : certainty, at: { start: tokens[j]!.start, end: tokens[list.next - 1]!.end } });
          j = list.next;
        }
        scope.sources.push({ alias: 'excluded', table });
        const set = tokens.findIndex((item, index) => index >= j && word(item) === 'SET');
        const end = cut(set < 0 ? j : set, 'WHERE', 'RETURNING');
        if (set > 0) sets(set + 1, end);
        // `ON CONFLICT(a) WHERE …` picks a partial index, and `DO UPDATE … WHERE …` picks rows. Both read this table.
        this.expression(tokens.slice(end + 1), { ...scope, sources: scope.sources.slice(0, -1).concat({ alias: 'excluded', table }) }, local, 'filter');
      }
      return;
    }
    if (verb === 'UPDATE') {
      const set = tokens.findIndex((item, index) => index >= i && word(item) === 'SET');
      if (set < 0) return;
      const from = cut(set, 'FROM');
      const where = cut(set, 'WHERE');
      const joins: Token[][] = [];
      if (from < where) this.sources(tokens.slice(from + 1, where), scope, local, joins);
      sets(set + 1, Math.min(from, cut(set, 'WHERE', 'RETURNING')));
      for (const on of joins) this.expression(on, scope, local, 'join');
      this.expression(tokens.slice(where + 1), scope, local, 'filter');
    } else this.expression(tokens.slice(i), scope, local, 'filter');
  }

  read(text: string, inside: { table: string | null } | null): void {
    for (const tokens of statements(tokenize(text))) {
      this.out.partial = tokens.some((token) => token.text.includes(HOLE));
      const first = word(tokens[0]);
      // A trigger body reads the row that fired it as `NEW` and `OLD`.
      const outer: Scope | null = inside ? { sources: inside.table ? [...this.rows].map(([alias, table]) => ({ alias, table })) : [], named: new Set(), outer: null } : null;
      if (['SELECT', 'WITH', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'VALUES'].includes(first)) this.query(tokens, outer, new Map());
      else if (first === 'EXPLAIN') this.query(tokens.slice(word(tokens[1]) === 'QUERY' ? 3 : 1), outer, new Map());
      else this.out.partial = true;
    }
  }
}

/** Checks one text. `inside` is the table of a trigger, or a view when its table is null. */
export function checkStatement(written: string, schema: Schema, inside: { table: string | null } | null = null): StatementCheck {
  // `{NAME}` in a text is a place that code fills in later. The length stays, so every offset does.
  const text = written.replace(/\{\w+\}/g, (hole) => HOLE.repeat(hole.length));
  const row = inside?.table ? schema.tables.get(inside.table) ?? null : null;
  const reader = new Reader(schema, new Map(inside?.table ? [['new', row], ['old', row]] : []));
  reader.read(text, inside);
  const { out } = reader;
  const seen = new Set<string>();
  const once = <T extends object>(list: T[]): T[] => list.filter((item) => { const key = JSON.stringify(item); if (seen.has(key)) return false; seen.add(key); return true; });
  return { ...out, partial: text.includes(HOLE), problems: once(out.problems), uses: once(out.uses), stars: [...new Set(out.stars)].sort(), tables: once(out.tables) };
}

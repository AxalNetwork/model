/**
 * SQL facts for SQLite text: whole migration files and statements inside code.
 * A tokenizer rather than a grammar, because D1 migrations use SQLite forms
 * (triggers, `WITHOUT ROWID`, partial indexes) that generic SQL grammars
 * reject, and a rejected file would hide every table it creates.
 */
import { citations, emptyFacts, Positions, SymbolTable, type FactSql, type FileFacts, type Span } from '../facts.ts';

export interface Token { text: string; upper: string; kind: 'word' | 'quoted' | 'string' | 'other'; start: number; end: number }
export const HOLE = '\u0001';

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|`[^`]*(?:`|$)|\[[^\]\n]*\]|[A-Za-z_\u0001\u0080-\uffff][\w$\u0001\u0080-\uffff]*|\d[\w.]*|\s+|./gs;
  for (const match of sql.matchAll(pattern)) {
    const raw = match[0];
    const first = raw[0]!;
    if (/\s/.test(first) || raw.startsWith('--') || raw.startsWith('/*')) continue;
    const kind = first === "'" ? 'string' : first === '"' || first === '`' || (first === '[' && raw.length > 1) ? 'quoted' : /[A-Za-z_\u0001\u0080-\uffff]/.test(first) ? 'word' : 'other';
    const text = kind === 'quoted' ? raw.slice(1, -1) : raw;
    tokens.push({ text, upper: kind === 'word' ? raw.toUpperCase() : raw, kind, start: match.index, end: match.index + raw.length });
  }
  return tokens;
}

/** Splits on `;`, keeping a trigger's `BEGIN … END` in one piece. */
export function statements(tokens: Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  let trigger = false;
  let depth = 0;
  for (const token of tokens) {
    if (token.text === ';' && token.kind === 'other' && !(trigger && depth > 0)) {
      if (current.length) out.push(current);
      current = [];
      trigger = false;
      depth = 0;
      continue;
    }
    current.push(token);
    if (token.kind !== 'word') continue;
    if (token.upper === 'TRIGGER' && current.length <= 4 && current[0]!.upper === 'CREATE') trigger = true;
    if (trigger && (token.upper === 'BEGIN' || token.upper === 'CASE')) depth += 1;
    if (trigger && token.upper === 'END') depth -= 1;
  }
  if (current.length) out.push(current);
  return out;
}

export const isName = (token: Token | undefined): token is Token => token !== undefined && (token.kind === 'word' || token.kind === 'quoted' || token.kind === 'string');
/** `schema.table` -> the table. */
export function named(tokens: Token[], at: number): { token: Token; next: number } | null {
  const token = tokens[at];
  if (!isName(token)) return null;
  const after = tokens[at + 2];
  return tokens[at + 1]?.text === '.' && isName(after) ? { token: after, next: at + 3 } : { token, next: at + 1 };
}

export const CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN']);
export const NOT_TABLE = new Set(['SELECT', 'VALUES', 'WHERE', 'SET', 'ON', 'ORDER', 'GROUP', 'LIMIT', 'LATERAL', 'DUAL']);
export const SYSTEM = /^(sqlite_|pragma_|json_each$|json_tree$|generate_series$)/i;

interface KeyFact { kind: 'foreign-key' | 'unique'; columns: string[]; target?: string; targetColumns?: string[]; detail?: string; start: number; end: number }
export interface SqlFact extends Omit<FactSql, 'by' | 'span' | 'keys'> { keys?: KeyFact[]; start: number; end: number; columns?: { name: string; start: number; end: number }[]; renamedTo?: string; table?: string }

/** Reads and writes of one DML statement. `excluded` and CTE names are not tables. */
function dml(tokens: Token[], out: SqlFact[]): void {
  const local = new Set<string>(['EXCLUDED', 'NEW', 'OLD']);
  tokens.forEach((token, i) => {
    // `WITH a AS (`, `, b(x) AS MATERIALIZED (`
    if (!isName(token) || !(tokens[i - 1]?.text === ',' || ['WITH', 'RECURSIVE'].includes(tokens[i - 1]?.upper ?? ''))) return;
    let j = i + 1;
    if (tokens[j]?.text === '(') { while (tokens[j] && tokens[j]!.text !== ')') j += 1; j += 1; }
    if (tokens[j]?.upper !== 'AS') return;
    j += 1;
    if (tokens[j]?.upper === 'NOT') j += 1;
    if (tokens[j]?.upper === 'MATERIALIZED') j += 1;
    if (tokens[j]?.text === '(' && tokens[0]?.upper === 'WITH') local.add(token.text.toUpperCase());
  });
  const push = (op: 'reads' | 'writes', at: number): number => {
    const target = named(tokens, at);
    if (!target) return at;
    const { token, next } = target;
    if (token.kind === 'word' && NOT_TABLE.has(token.upper)) return at;
    if (local.has(token.text.toUpperCase()) || SYSTEM.test(token.text) || tokens[next]?.text === '(' && op === 'reads') return next;
    out.push({ op, object: 'table', name: token.text.includes(HOLE) ? null : token.text, start: token.start, end: token.end });
    return next;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'word') continue;
    const before = tokens[i - 1]?.upper;
    if (token.upper === 'INTO' && ['INSERT', 'REPLACE', 'IGNORE', 'ABORT', 'FAIL', 'ROLLBACK'].includes(before ?? '')) push('writes', i + 1);
    else if (token.upper === 'UPDATE' && before !== 'DO' && before !== 'OF' && before !== 'AFTER' && before !== 'BEFORE' && before !== 'ON') {
      const at = tokens[i + 1]?.upper === 'OR' ? i + 3 : i + 1;
      const target = named(tokens, at);
      if (target && tokens.slice(target.next, target.next + 5).some((next) => next.upper === 'SET')) push('writes', at);
    } else if (token.upper === 'FROM' && before === 'DELETE') push('writes', i + 1);
    else if ((token.upper === 'FROM' && !insideFunction(tokens, i)) || token.upper === 'JOIN') {
      let next = push('reads', i + 1);
      // Comma joins: `FROM a x, b y`.
      while (token.upper === 'FROM' && next > i + 1) {
        if (tokens[next]?.upper === 'AS') next += 1;
        if (isName(tokens[next]) && !['WHERE', 'JOIN', 'LEFT', 'INNER', 'CROSS', 'NATURAL', 'ON', 'GROUP', 'ORDER', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING', 'WINDOW', 'HAVING'].includes(tokens[next]!.upper)) next += 1;
        if (tokens[next]?.text !== ',' || !isName(tokens[next + 1]) || tokens[next + 1]!.kind === 'string') break;
        const at = next + 1;
        // A comma that belongs to an outer list is followed by an expression, not by `name [alias] (, | WHERE | )`.
        const target = named(tokens, at);
        const follow = tokens[target?.next ?? at + 1];
        if (!target || !(follow?.text === ',' || follow === undefined || isName(follow))) break;
        next = push('reads', at);
      }
    }
  }
}

/** `TRIM(x FROM y)` and `EXTRACT(… FROM …)` are not table reads. SQLite has neither, but strings may. */
function insideFunction(tokens: Token[], at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    if (tokens[i]!.text === ')') depth += 1;
    else if (tokens[i]!.text === '(') { if (depth === 0) return ['TRIM', 'EXTRACT', 'SUBSTRING'].includes(tokens[i - 1]?.upper ?? ''); depth -= 1; }
  }
  return false;
}

function columns(tokens: Token[], open: number): { name: string; start: number; end: number }[] {
  const out: { name: string; start: number; end: number }[] = [];
  let depth = 0;
  let fresh = false;
  for (let i = open; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.text === '(' && token.kind === 'other') { depth += 1; if (depth === 1) { fresh = true; continue; } }
    if (token.text === ')' && token.kind === 'other') { depth -= 1; if (depth === 0) break; }
    if (token.text === ',' && token.kind === 'other' && depth === 1) { fresh = true; continue; }
    if (fresh && depth === 1) {
      if (isName(token) && !(token.kind === 'word' && CONSTRAINT.has(token.upper))) out.push({ name: token.text, start: token.start, end: token.end });
      fresh = false;
    }
  }
  return out;
}

/** Names inside the bracket that opens at `at`, and the index after it. */
function names(tokens: Token[], at: number): { list: string[]; next: number } {
  const list: string[] = [];
  let depth = 0;
  let i = at;
  for (; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'other' && token.text === '(') depth += 1;
    else if (token.kind === 'other' && token.text === ')') { depth -= 1; if (depth === 0) break; }
    else if (depth === 1 && (tokens[i - 1]?.text === '(' || tokens[i - 1]?.text === ',')) list.push(isName(token) && (tokens[i + 1]?.text === ',' || tokens[i + 1]?.text === ')' || ['ASC', 'DESC', 'COLLATE'].includes(tokens[i + 1]?.upper ?? '')) ? token.text : '<expression>');
  }
  return { list, next: i + 1 };
}
/** Foreign and unique keys of one column definition or table constraint. */
function keysOf(item: Token[], column: string | null, out: KeyFact[]): void {
  if (!item.length) return;
  const start = item[0]!.start;
  const end = item[item.length - 1]!.end;
  let columns = column === null ? [] : [column];
  let depth = 0;
  for (let i = 0; i < item.length; i += 1) {
    const token = item[i]!;
    if (token.kind === 'other') { if (token.text === '(') depth += 1; else if (token.text === ')') depth -= 1; continue; }
    if (token.kind !== 'word' || depth > 0) continue;
    if (column === null && (token.upper === 'FOREIGN' || token.upper === 'PRIMARY') && item[i + 1]?.upper === 'KEY') {
      const list = names(item, i + 2);
      if (token.upper === 'PRIMARY') { out.push({ kind: 'unique', columns: list.list, detail: 'primary key', start, end }); return; }
      columns = list.list;
      i = list.next - 1;
    } else if (token.upper === 'UNIQUE') out.push({ kind: 'unique', columns: column === null ? names(item, i + 1).list : [column], start, end });
    else if (token.upper === 'PRIMARY' && item[i + 1]?.upper === 'KEY' && column !== null) out.push({ kind: 'unique', columns: [column], detail: 'primary key', start, end });
    else if (token.upper === 'REFERENCES') {
      const target = named(item, i + 1);
      if (!target) return;
      const targetColumns = item[target.next]?.text === '(' ? names(item, target.next).list : [];
      const words = item.slice(target.next).filter((next) => next.kind === 'word').map((next) => next.upper).join(' ');
      const detail = [...words.matchAll(/ON (?:DELETE|UPDATE) (?:CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION)/g)].map((match) => match[0]).join(' ');
      out.push({ kind: 'foreign-key', columns, target: target.token.text, targetColumns, ...(detail ? { detail } : {}), start, end });
      i = target.next - 1;
    }
  }
}
/** Keys of a `CREATE TABLE` body that opens at `open`. */
function tableKeys(tokens: Token[], open: number): KeyFact[] {
  const out: KeyFact[] = [];
  let depth = 0;
  let item: Token[] = [];
  const finish = (): void => { const first = item[0]; if (first) keysOf(item, first.kind === 'word' && CONSTRAINT.has(first.upper) ? null : first.text, out); item = []; };
  for (let i = open; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'other' && token.text === '(') { depth += 1; if (depth === 1) continue; }
    if (token.kind === 'other' && token.text === ')') { depth -= 1; if (depth === 0) break; }
    if (token.kind === 'other' && token.text === ',' && depth === 1) { finish(); continue; }
    item.push(token);
  }
  finish();
  return out;
}

export function sqlFacts(sql: string): SqlFact[] {
  const out: SqlFact[] = [];
  for (const tokens of statements(tokenize(sql))) {
    const first = tokens[0]!;
    const start = first.start;
    const end = tokens[tokens.length - 1]!.end;
    const word = (at: number): string => (tokens[at]?.kind === 'word' ? tokens[at]!.upper : '');
    const skipIf = (at: number, ...words: string[]): number => (word(at) === words[0] && words.every((text, i) => word(at + i) === text) ? at + words.length : at);
    if (word(0) === 'CREATE') {
      let at = 1;
      while (['TEMP', 'TEMPORARY', 'UNIQUE', 'VIRTUAL'].includes(word(at))) at += 1;
      const object = word(at).toLowerCase();
      if (object !== 'table' && object !== 'index' && object !== 'trigger' && object !== 'view') continue;
      const name = named(tokens, skipIf(at + 1, 'IF', 'NOT', 'EXISTS'));
      if (!name) continue;
      const base: SqlFact = { op: 'creates', object, name: name.token.text.includes(HOLE) ? null : name.token.text, start, end };
      if (object === 'table') {
        if (tokens[name.next]?.text === '(') { base.columns = columns(tokens, name.next); const keys = tableKeys(tokens, name.next); if (keys.length) base.keys = keys; }
        out.push(base);
        if (word(name.next) === 'AS') dml(tokens.slice(name.next + 1), out);
      } else {
        const on = tokens.findIndex((token, i) => i >= name.next && token.upper === 'ON' && token.kind === 'word');
        const target = object === 'view' || on < 0 ? null : named(tokens, on + 1);
        if (target) base.table = target.token.text;
        if (target && object === 'index' && tokens.slice(0, at).some((token) => token.upper === 'UNIQUE')) {
          const list = names(tokens, target.next);
          base.keys = [{ kind: 'unique', columns: list.list, detail: word(list.next) === 'WHERE' ? 'partial index' : 'index', start, end }];
        }
        out.push(base);
        const body = object === 'view' ? name.next : tokens.findIndex((token, i) => i >= name.next && token.kind === 'word' && token.upper === 'BEGIN');
        if (object !== 'index' && body >= 0) dml(tokens.slice(body + 1), out.length ? pushNoted(out, `inside ${object} ${base.name}`) : out);
      }
    } else if (word(0) === 'ALTER' && word(1) === 'TABLE') {
      const name = named(tokens, 2);
      if (!name) continue;
      const fact: SqlFact = { op: 'alters', object: 'table', name: name.token.text.includes(HOLE) ? null : name.token.text, start, end };
      if (word(name.next) === 'ADD') {
        const at = word(name.next + 1) === 'COLUMN' ? name.next + 2 : name.next + 1;
        const column = tokens[at];
        if (isName(column)) { fact.columns = [{ name: column.text, start: column.start, end: column.end }]; fact.note = `add column ${column.text}`; const keys: KeyFact[] = []; keysOf(tokens.slice(at), column.text, keys); if (keys.length) fact.keys = keys; }
      } else if (word(name.next) === 'RENAME') {
        if (word(name.next + 1) === 'TO') { const to = tokens[name.next + 2]; if (isName(to)) { fact.renamedTo = to.text; fact.note = `rename to ${to.text}`; } } else fact.note = 'rename column';
      } else if (word(name.next) === 'DROP') fact.note = `drop column ${tokens[name.next + (word(name.next + 1) === 'COLUMN' ? 2 : 1)]?.text ?? ''}`;
      out.push(fact);
    } else if (word(0) === 'DROP') {
      const object = word(1).toLowerCase();
      const name = named(tokens, skipIf(2, 'IF', 'EXISTS'));
      if (name && (object === 'table' || object === 'index' || object === 'trigger' || object === 'view')) out.push({ op: 'drops', object, name: name.token.text.includes(HOLE) ? null : name.token.text, start, end });
    } else dml(tokens, out);
  }
  return out;
}

/** An array view that stamps a note on each fact pushed through it. */
function pushNoted(out: SqlFact[], note: string): SqlFact[] {
  return new Proxy(out, { get: (target, key) => (key === 'push' ? (fact: SqlFact) => target.push({ ...fact, note }) : Reflect.get(target, key)) });
}

/** Facts of a `.sql` file. The caller names the migration; here it is symbol 0. */
export function extractSql(text: string): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const symbols = new SymbolTable();
  const whole: Span = positions.span(0, text.length);
  const file = symbols.add({ name: '', q: '<file>', kind: 'migration', exported: true, span: whole });
  for (const fact of sqlFacts(text)) {
    const span = positions.span(fact.start, fact.end);
    facts.sql.push({ op: fact.op, object: fact.object, name: fact.name, by: file, span, ...(fact.note ? { note: fact.note } : fact.table ? { note: `on ${fact.table}` } : {}), ...(fact.keys ? { keys: fact.keys.map(({ start, end, ...key }) => ({ ...key, span: positions.span(start, end) })) } : {}) });
    if (fact.name === null) continue;
    if (fact.op === 'creates') symbols.add({ name: fact.name, q: fact.object === 'table' ? fact.name : `${fact.object}:${fact.name}`, kind: fact.object, exported: true, span });
    for (const column of fact.columns ?? []) symbols.add({ name: column.name, q: `${fact.name}.${column.name}`, kind: 'column', exported: true, span: positions.span(column.start, column.end) });
  }
  const cited = new Set<string>();
  for (const comment of text.matchAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g)) if (comment[0][0] !== "'") citations(comment[0], comment.index, positions, facts.cites, cited);
  facts.symbols = symbols.list;
  return facts;
}

/** Cheap test for "this string is SQL", strict enough to pass over English sentences. */
export const looksLikeSql = (text: string): boolean =>
  /^\s*(?:--[^\n]*\n\s*)*(?:SELECT\b[\s\S]*?(?:\bFROM\b|$)|INSERT\s+(?:OR\s+\w+\s+)?INTO\s|REPLACE\s+INTO\s|UPDATE\s+(?:OR\s+\w+\s+)?["\w\u0001]+\s+(?:AS\s+\w+\s+|\w+\s+)?SET\b|DELETE\s+FROM\s|WITH\s+(?:RECURSIVE\s+)?["\w]+\s*(?:\([^)]*\)\s*)?AS\s|CREATE\s+(?:TEMP\s+|UNIQUE\s+|VIRTUAL\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s|ALTER\s+TABLE\s|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)\s)/.test(text)
  || /^\s*(?:\(\s*SELECT\b[\s\S]*\bFROM\b|(?:LEFT\s+(?:OUTER\s+)?|INNER\s+|CROSS\s+)?JOIN\s+["\w\u0001]+\s|FROM\s+["\w]+\s+\w+\b|(?:AND|OR|WHERE)\b[\s\S]*\(\s*SELECT\b[\s\S]*\bFROM\b|UNION(?:\s+ALL)?\s+SELECT\b|(?:NOT\s+)?EXISTS\s*\(\s*SELECT\b)/.test(text);

/** One read or write inside a statement, with the columns that select and change rows. */
export interface SqlClause {
  op: 'select' | 'insert' | 'update' | 'delete';
  /** Null when the name is computed. */
  table: string | null;
  /** Columns an insert names or an update sets. */
  set: string[];
  /** Columns compared in `WHERE` and in the `ON` of a join that drops rows, of the whole statement. */
  where: string[];
  /** `ignore`, `update` or `replace` when a duplicate row does not fail. */
  conflict: 'ignore' | 'update' | 'replace' | null;
  /** Part of the statement is put together at run time, so columns may be missing. */
  partial: boolean;
}
const KEYWORD = new Set(['AND', 'OR', 'NOT', 'NULL', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'IS', 'IN', 'LIKE', 'BETWEEN', 'WHERE', 'ON']);
const COMPARE = new Set(['=', '<', '>', '!', 'IS', 'IN', 'NOT', 'LIKE', 'BETWEEN']);
export function sqlClauses(text: string): SqlClause[] {
  if (!looksLikeSql(text)) return [];
  const out: SqlClause[] = [];
  for (const tokens of statements(tokenize(text))) {
    const facts: SqlFact[] = [];
    if (['CREATE', 'ALTER', 'DROP', 'PRAGMA'].includes(tokens[0]!.upper)) continue;
    dml(tokens, facts);
    const word = (at: number): string => (tokens[at]?.kind === 'word' ? tokens[at]!.upper : '');
    const where = new Set<string>();
    let filter = false;
    let optional = false;
    tokens.forEach((token, i) => {
      if (token.kind === 'word' && (token.upper === 'JOIN')) optional = word(i - 1) === 'LEFT' || (word(i - 1) === 'OUTER' && word(i - 2) === 'LEFT');
      if (token.kind === 'word' && token.upper === 'WHERE') filter = true;
      // `LEFT JOIN x ON x.user_id = ?` keeps the row when nothing matches, so it selects no row.
      else if (token.kind === 'word' && token.upper === 'ON' && word(i + 1) !== 'CONFLICT') filter = !optional;
      else if (token.kind === 'word' && ['SET', 'SELECT', 'VALUES', 'ORDER', 'GROUP', 'LIMIT', 'RETURNING', 'DO'].includes(token.upper)) filter = false;
      if (!filter || !isName(token) || (token.kind === 'word' && KEYWORD.has(token.upper)) || token.kind === 'string' || token.text.includes(HOLE)) return;
      const next = tokens[i + 1];
      if (next && COMPARE.has(next.upper) || (tokens[i - 1]?.text === '=' && tokens[i + 1]?.text !== '(' && tokens[i + 1]?.text !== '.' && !/^(?:NULL|EXCLUDED)$/.test(token.upper))) where.add(token.text.toLowerCase());
    });
    const partial = tokens.some((token) => token.text.includes(HOLE) && token.kind === 'word');
    const conflictAt = tokens.findIndex((token, i) => token.upper === 'ON' && word(i + 1) === 'CONFLICT');
    const conflict = tokens.some((token, i) => token.upper === 'INSERT' && word(i + 1) === 'OR' && word(i + 2) === 'IGNORE') ? 'ignore'
      : tokens.some((token, i) => token.upper === 'REPLACE' && ['INTO', ''].includes(word(i + 1)) && (i === 0 || word(i - 1) === 'OR')) ? 'replace'
      : conflictAt < 0 ? null : tokens.slice(conflictAt).some((token, i, rest) => token.upper === 'DO' && rest[i + 1]?.upper === 'UPDATE') ? 'update' : 'ignore';
    for (const fact of facts) {
      const at = tokens.findIndex((token) => token.start === fact.start);
      if (fact.op === 'reads') { out.push({ op: 'select', table: fact.name, set: [], where: [...where].sort(), conflict: null, partial }); continue; }
      const verb = word(at - 1) === 'INTO' ? 'insert' : word(at - 1) === 'FROM' ? 'delete' : 'update';
      const set: string[] = [];
      if (verb === 'insert' && tokens[at + 1]?.text === '(') set.push(...names(tokens, at + 1).list);
      if (verb === 'update') {
        let depth = 0;
        const from = tokens.findIndex((token, i) => i > at && token.upper === 'SET');
        for (let i = from + 1; from > 0 && i < tokens.length; i += 1) {
          const token = tokens[i]!;
          if (token.text === '(') depth += 1; else if (token.text === ')') depth -= 1;
          if (depth === 0 && token.kind === 'word' && ['WHERE', 'FROM', 'RETURNING'].includes(token.upper)) break;
          if (depth === 0 && isName(token) && tokens[i + 1]?.text === '=' && (i === from + 1 || tokens[i - 1]?.text === ',')) set.push(token.text.toLowerCase());
        }
      }
      out.push({ op: verb, table: fact.name, set: set.map((name) => name.toLowerCase()), where: verb === 'insert' ? [] : [...where].sort(), conflict: verb === 'insert' ? conflict : null, partial });
    }
  }
  return out;
}

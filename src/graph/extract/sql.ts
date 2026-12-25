/**
 * SQL facts for SQLite text: whole migration files and statements inside code.
 * A tokenizer rather than a grammar, because D1 migrations use SQLite forms
 * (triggers, `WITHOUT ROWID`, partial indexes) that generic SQL grammars
 * reject, and a rejected file would hide every table it creates.
 */
import { citations, emptyFacts, Positions, SymbolTable, type FactSql, type FileFacts, type Span } from '../facts.ts';

interface Token { text: string; upper: string; kind: 'word' | 'quoted' | 'string' | 'other'; start: number; end: number }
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
function statements(tokens: Token[]): Token[][] {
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

const isName = (token: Token | undefined): token is Token => token !== undefined && (token.kind === 'word' || token.kind === 'quoted' || token.kind === 'string');
/** `schema.table` -> the table. */
function named(tokens: Token[], at: number): { token: Token; next: number } | null {
  const token = tokens[at];
  if (!isName(token)) return null;
  const after = tokens[at + 2];
  return tokens[at + 1]?.text === '.' && isName(after) ? { token: after, next: at + 3 } : { token, next: at + 1 };
}

const CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN']);
const NOT_TABLE = new Set(['SELECT', 'VALUES', 'WHERE', 'SET', 'ON', 'ORDER', 'GROUP', 'LIMIT', 'LATERAL', 'DUAL']);
const SYSTEM = /^(sqlite_|pragma_|json_each$|json_tree$|generate_series$)/i;

export interface SqlFact extends Omit<FactSql, 'by' | 'span'> { start: number; end: number; columns?: { name: string; start: number; end: number }[]; renamedTo?: string; table?: string }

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
        if (tokens[name.next]?.text === '(') base.columns = columns(tokens, name.next);
        out.push(base);
        if (word(name.next) === 'AS') dml(tokens.slice(name.next + 1), out);
      } else {
        const on = tokens.findIndex((token, i) => i >= name.next && token.upper === 'ON' && token.kind === 'word');
        const target = object === 'view' || on < 0 ? null : named(tokens, on + 1);
        if (target) base.table = target.token.text;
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
        if (isName(column)) { fact.columns = [{ name: column.text, start: column.start, end: column.end }]; fact.note = `add column ${column.text}`; }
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
    facts.sql.push({ op: fact.op, object: fact.object, name: fact.name, by: file, span, ...(fact.note ? { note: fact.note } : fact.table ? { note: `on ${fact.table}` } : {}) });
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

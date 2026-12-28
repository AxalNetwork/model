/** One SQL file as an ordered list of schema changes. A statement that is not understood is reported, never skipped. */
import { CONSTRAINT, HOLE, isName, named, statements, tokenize, type Token } from '../extract/sql.ts';

export interface At { start: number; end: number }
export interface ColumnDef {
  name: string;
  /** As written and in upper case. Empty when none is given. */
  type: string;
  notNull: boolean;
  hasDefault: boolean;
  primaryKey: boolean;
  /** `INTEGER PRIMARY KEY` fills itself. */
  rowid: boolean;
  generated: boolean;
  /** `NOT NULL ON CONFLICT IGNORE`: a row without it is left out, and nothing is refused. */
  skipsNull: boolean;
  /** Names that its own `CHECK` or its generated value read. */
  reads: string[];
  at: At;
}
export interface UniqueKey { columns: string[]; partial: boolean; name: string | null; at: At }
export type KeyAction = 'NO ACTION' | 'RESTRICT' | 'SET NULL' | 'SET DEFAULT' | 'CASCADE';
/** `columns` point to a row of `to`. `keys` is null when the text leaves the primary key to SQLite. */
export interface ForeignKey { columns: string[]; to: string; keys: string[] | null; onDelete: KeyAction; onUpdate: KeyAction; /** Written beside its column, so it goes with the column. */ inline: boolean; at: At }
/** What fires a trigger. `of` lists the columns of `UPDATE OF`. */
export interface Fires { event: 'INSERT' | 'UPDATE' | 'DELETE'; of: string[]; instead: boolean }
export type Ddl = { at: At } & (
  | { op: 'create-table'; table: string; ifNotExists: boolean; temporary: boolean; columns: ColumnDef[]; unique: UniqueKey[]; foreign: ForeignKey[]; /** Names that each `CHECK` of the table reads. */ checks: string[][]; /** False for `WITHOUT ROWID`. */ rowid: boolean; /** Expressions of a `CHECK` or a generated column. */ tests: At[]; /** Why SQLite refuses the definition itself. */ wrong: string | null }
  /** `CREATE TABLE a AS SELECT x, y AS z FROM b`: a snapshot of one table. `columns` is null for `*`. */
  | { op: 'create-table-as'; table: string; ifNotExists: boolean; temporary: boolean; from: string; columns: { name: string; from: string }[] | null; query: At }
  | { op: 'drop-table'; table: string; ifExists: boolean }
  | { op: 'rename-table'; table: string; to: string }
  | { op: 'rename-column'; table: string; column: string; to: string }
  | { op: 'add-column'; table: string; column: ColumnDef; unique: UniqueKey[]; foreign: ForeignKey[]; tests: At[]; /** Why SQLite refuses it as a new column of any table. */ wrong: string | null; /** Why it refuses it when the table has a row. */ whenFilled: string | null }
  | { op: 'drop-column'; table: string; column: string }
  | { op: 'create-index'; name: string; table: string; ifNotExists: boolean; unique: boolean; columns: string[]; partial: boolean; /** Names in its expressions and its `WHERE`. */ reads: string[]; /** Names in double quotes, which SQLite can take as text. */ loose: string[] }
  | { op: 'create-trigger' | 'create-view'; name: string; /** The table that fires a trigger. */ table: string | null; ifNotExists: boolean; /** Names a view gives its columns itself. */ columns: string[]; /** The statements inside. */ body: string; fires: Fires | null }
  | { op: 'drop-index' | 'drop-trigger' | 'drop-view'; name: string; ifExists: boolean }
  /** `INSERT INTO a SELECT … FROM b`: how a rebuild carries rows over. */
  | { op: 'copy'; into: string; columns: string[] | null; from: string[] }
  /** It changes rows and not the schema. */
  | { op: 'data'; table: string | null }
  /** A `PRAGMA` that decides what `ALTER TABLE … RENAME TO` rewrites, up to the end of the file. */
  | { op: 'option'; name: 'legacy_alter_table' | 'foreign_keys'; on: boolean }
  | { op: 'unsupported'; table: string | null; what: string }
);

/** The name a token gives, without its quotes. SQLite also takes `'text'` where only a name can be. */
export const nameOf = (token: Token): string => (token.kind === 'string' ? token.text.slice(1, -1).replaceAll("''", "'") : token.kind === 'quoted' ? token.text.replaceAll('""', '"').replaceAll('``', '`') : token.text).toLowerCase();
const key = nameOf;
/** Words that cannot be a name without quotes. */
export const RESERVED: ReadonlySet<string> = new Set('ADD ALL ALTER AND AS AUTOINCREMENT BETWEEN CASE CHECK COLLATE COMMIT CONSTRAINT CREATE DEFAULT DEFERRABLE DELETE DISTINCT DROP ELSE ESCAPE EXISTS FOREIGN FROM GROUP HAVING IN INDEX INSERT INTERSECT INTO IS ISNULL JOIN LIMIT NOT NOTHING NOTNULL NULL ON OR ORDER PRIMARY REFERENCES RETURNING SELECT SET TABLE THEN TO TRANSACTION UNION UNIQUE UPDATE USING VALUES WHEN WHERE'.split(' '));
/** Every name in an expression that a column could have. A function is left out, and so is text. */
const readsOf = (tokens: Token[]): string[] => [...new Set(tokens.flatMap((token, i) => (token.kind === 'quoted' || (token.kind === 'word' && !RESERVED.has(token.upper) && tokens[i + 1]?.text !== '(') ? [key(token)] : [])))];
const word = (tokens: Token[], at: number): string => (tokens[at]?.kind === 'word' ? tokens[at]!.upper : '');

/** Splits a bracket that opens at `open` on its own commas. `next` is the index after the bracket. */
export function items(tokens: Token[], open: number): { list: Token[][]; next: number } {
  const list: Token[][] = [];
  let depth = 0;
  let item: Token[] = [];
  let i = open;
  for (; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'other' && token.text === '(') { depth += 1; if (depth === 1) continue; }
    if (token.kind === 'other' && token.text === ')') { depth -= 1; if (depth === 0) break; }
    if (token.kind === 'other' && token.text === ',' && depth === 1) { list.push(item); item = []; continue; }
    item.push(token);
  }
  if (item.length) list.push(item);
  return { list, next: i + 1 };
}
const COLUMN_WORD = new Set(['CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS', 'ON']);
const names = (tokens: Token[], open: number): string[] => items(tokens, open).list.map((item) => (item.length === 1 || ['ASC', 'DESC', 'COLLATE', 'AUTOINCREMENT'].includes(word(item, 1)) ? key(item[0]!) : '<expression>'));

/** The inside of the bracket after each `CHECK` or `AS`, from `from` on. */
const testsOf = (item: Token[], from: number): { reads: string[]; tests: At[] } => {
  const at = item.flatMap((token, k) => (k >= from && token.kind === 'word' && ['CHECK', 'AS'].includes(token.upper) && item[k + 1]?.text === '(' ? [k + 1] : []));
  return { reads: at.flatMap((k) => readsOf(items(item, k).list.flat())), tests: at.map((k) => ({ start: item[k]!.end, end: item[items(item, k).next - 1]?.start ?? item.at(-1)!.end })) };
};
/** SQLite refuses a key that points to another number of columns. */
const uneven = (keys: ForeignKey[]): string | null => { const one = keys.find((item) => item.keys && item.keys.length !== item.columns.length); return one ? `its key to ${one.to} has another number of columns` : null; };

/** Reads `REFERENCES parent (key) ON DELETE …` that starts at `i`. */
function references(item: Token[], i: number, columns: string[], at: At, inline: boolean): ForeignKey | null {
  const target = named(item, i + 1);
  if (!target) return null;
  const listed = item[target.next]?.text === '(';
  const action = (event: string): KeyAction => {
    const on = item.findIndex((_, k) => k >= target.next && word(item, k) === 'ON' && word(item, k + 1) === event);
    const [first, second] = [word(item, on + 2), word(item, on + 3)];
    return on < 0 ? 'NO ACTION' : first === 'SET' ? (second === 'NULL' ? 'SET NULL' : 'SET DEFAULT') : first === 'CASCADE' || first === 'RESTRICT' ? first : 'NO ACTION';
  };
  return { columns, to: key(target.token), keys: listed ? names(item, target.next) : null, onDelete: action('DELETE'), onUpdate: action('UPDATE'), inline, at };
}

function column(item: Token[]): { column: ColumnDef; unique: UniqueKey[]; foreign: ForeignKey[]; tests: At[]; wrong: string | null; whenFilled: string | null } {
  const at = { start: item[0]!.start, end: item.at(-1)!.end };
  let i = 1;
  let type = '';
  let depth = 0;
  for (; i < item.length; i += 1) {
    const token = item[i]!;
    if (depth === 0 && token.kind === 'word' && COLUMN_WORD.has(token.upper)) break;
    if (token.text === '(') depth += 1; else if (token.text === ')') depth -= 1;
    type += `${type && token.kind !== 'other' && !type.endsWith('(') ? ' ' : ''}${(token.kind === 'string' ? token.text.slice(1, -1) : token.text).toUpperCase()}`;
  }
  const flat: string[] = [];
  depth = 0;
  for (const token of item.slice(i)) { if (token.kind === 'other' && token.text === '(') depth += 1; else if (token.kind === 'other' && token.text === ')') depth -= 1; else if (depth === 0) flat.push(token.kind === 'word' ? token.upper : ''); }
  const has = (...run: string[]): boolean => flat.some((_, index) => run.every((text, offset) => flat[index + offset] === text));
  const primaryKey = has('PRIMARY', 'KEY');
  // `ON DELETE SET DEFAULT` gives no default.
  const defaultAt = item.findIndex((token, k) => token.kind === 'word' && token.upper === 'DEFAULT' && word(item, k - 1) !== 'SET');
  const value = item[defaultAt + 1];
  const hasDefault = defaultAt >= 0 && value?.upper !== 'NULL';
  const name = key(item[0]!);
  // A column can point to several tables.
  const points = item.flatMap((token, k) => (token.kind === 'word' && token.upper === 'REFERENCES' ? [k] : []));
  const foreign = points.flatMap((from, k) => references(item.slice(0, points[k + 1] ?? item.length), from, [name], at, true) ?? []);
  const generated = has('GENERATED') || flat[0] === 'AS';
  const notNull = has('NOT', 'NULL');
  const { reads, tests } = testsOf(item, i);
  return {
    column: { name, type, notNull, hasDefault, primaryKey, rowid: primaryKey && type === 'INTEGER' && !has('PRIMARY', 'KEY', 'DESC'), generated, skipsNull: has('NOT', 'NULL', 'ON', 'CONFLICT', 'IGNORE'), reads, at },
    unique: primaryKey || has('UNIQUE') ? [{ columns: [name], partial: false, name: null, at }] : [],
    foreign,
    tests,
    wrong: primaryKey ? 'a new column cannot be the primary key' : has('UNIQUE') ? 'a new column cannot be unique' : uneven(foreign),
    whenFilled: generated && has('STORED') ? 'it is generated and stored' : notNull && !hasDefault && !generated ? 'it is NOT NULL without a default' : defaultAt >= 0 && (value?.text === '(' || /^CURRENT_/.test(value?.upper ?? '')) ? 'its default is not a constant' : foreign.length && hasDefault ? 'it points to another table and has a default' : null,
  };
}

/** The table and the plain columns of `AS SELECT …`. Null for a join, a union, a subquery or an expression, whose columns are not worked out. */
function snapshot(tokens: Token[], at: number): { from: string; columns: { name: string; from: string }[] | null } | null {
  if (word(tokens, at) !== 'AS' || word(tokens, at + 1) !== 'SELECT') return null;
  const end = tokens.findIndex((token, i) => i > at && token.kind === 'word' && token.upper === 'FROM');
  const source = end < 0 ? null : named(tokens, end + 1);
  if (!source) return null;
  // What follows the table may choose rows. It may not add a table.
  let depth = 0;
  let clause = false;
  for (const token of tokens.slice(source.next)) {
    if (token.kind === 'other') { if (token.text === '(') depth += 1; else if (token.text === ')') depth -= 1; else if (token.text === ',' && depth === 0 && !clause) return null; continue; }
    if (depth > 0 || token.kind !== 'word') continue;
    if (['JOIN', 'UNION', 'INTERSECT', 'EXCEPT'].includes(token.upper)) return null;
    if (['WHERE', 'GROUP', 'ORDER', 'LIMIT'].includes(token.upper)) clause = true;
  }
  const from = key(source.token);
  const listed = tokens.slice(at + 2, end);
  if (listed.length === 1 && listed[0]!.text === '*') return { from, columns: null };
  const columns: { name: string; from: string }[] = [];
  for (const item of items([{ ...tokens[at]!, kind: 'other', text: '(' }, ...listed, { ...tokens[at]!, kind: 'other', text: ')' }], 0).list) {
    const one = named(item, 0);
    if (!one) return null;
    const alias = item.slice(word(item, one.next) === 'AS' ? one.next + 1 : one.next);
    if (alias.length > 1 || (alias.length === 0 && one.next !== item.length) || (alias.length === 1 && !isName(alias[0]))) return null;
    columns.push({ name: key(alias[0] ?? one.token), from: key(one.token) });
  }
  return columns.length && new Set(columns.map((one) => one.name)).size === columns.length ? { from, columns } : null;
}

export function schemaChanges(sql: string): Ddl[] {
  const out: Ddl[] = [];
  /** Where each open transaction or savepoint starts. */
  let open: { name: string; at: number }[] = [];
  for (const tokens of statements(tokenize(sql))) {
    const at = { start: tokens[0]!.start, end: tokens.at(-1)!.end };
    const push = (ddl: Ddl extends infer D ? D extends { at: At } ? Omit<D, 'at'> : never : never): void => { out.push({ ...ddl, at } as Ddl); };
    const ifExists = (i: number): boolean => word(tokens, i) === 'IF' && word(tokens, i + 1) === 'EXISTS';
    const first = word(tokens, 0);
    const second = word(tokens, 1);
    if (tokens.some((token) => token.text.includes(HOLE))) { push({ op: 'unsupported', table: null, what: 'text that is put together at run time' }); continue; }
    if (first === 'BEGIN') open = [{ name: '', at: out.length }];
    if (first === 'SAVEPOINT') open.push({ name: key(tokens[1] ?? tokens[0]!), at: out.length });
    if (first === 'RELEASE') open.length = Math.max(0, open.findLastIndex((one) => one.name === key(tokens.at(-1)!)));
    if (['COMMIT', 'END'].includes(first)) open = [];
    if (first === 'ROLLBACK') {
      // What it undoes was still run, and a fault there is not looked for.
      const to = tokens.some((token) => token.upper === 'TO') ? open.findLastIndex((one) => one.name === key(tokens.at(-1)!)) : open.length ? 0 : -1;
      if (to >= 0) { out.length = open[to]!.at; open.length = tokens.some((token) => token.upper === 'TO') ? to + 1 : 0; }
      push({ op: 'unsupported', table: null, what: 'ROLLBACK, and what it undoes was not checked' });
      continue;
    }
    if (['BEGIN', 'COMMIT', 'END', 'SAVEPOINT', 'RELEASE'].includes(first)) continue;
    if (first === 'PRAGMA') {
      const name = named(tokens, 1);
      const option = name ? key(name.token) : '';
      const value = name ? tokens.slice(name.next + 1).find((token) => token.kind !== 'other' || /^\d/.test(token.text)) : undefined;
      if (value && (option === 'legacy_alter_table' || option === 'foreign_keys')) push({ op: 'option', name: option, on: /^(?:on|yes|true|0*[1-9]\d*)$/.test(key(value)) });
      continue;
    }
    if (['ANALYZE', 'REINDEX', 'VACUUM'].includes(first)) continue;
    if (first === 'CREATE') {
      let i = 1;
      while (['TEMP', 'TEMPORARY', 'UNIQUE'].includes(word(tokens, i))) i += 1;
      const temporary = /^TEMP/.test(second);
      const object = word(tokens, i);
      const ifNotExists = word(tokens, i + 1) === 'IF';
      const target = named(tokens, i + 1 + (ifNotExists ? 3 : 0));
      if (object === 'VIRTUAL') { push({ op: 'unsupported', table: named(tokens, i + (word(tokens, i + 2) === 'IF' ? 5 : 2))?.token.text.toLowerCase() ?? null, what: 'a virtual table' }); continue; }
      if (!target) { push({ op: 'unsupported', table: null, what: `CREATE ${object || '?'} without a name` }); continue; }
      const name = key(target.token);
      if (object === 'TABLE') {
        const taken = snapshot(tokens, target.next);
        if (taken) { push({ op: 'create-table-as', table: name, ifNotExists, temporary, ...taken, query: { start: tokens[target.next + 1]!.start, end: at.end } }); continue; }
        if (tokens[target.next]?.text !== '(') { push({ op: 'unsupported', table: name, what: 'CREATE TABLE … AS, whose columns come from a query' }); continue; }
        const columns: ColumnDef[] = [];
        const unique: UniqueKey[] = [];
        const foreign: ForeignKey[] = [];
        const checks: string[][] = [];
        const tests: At[] = [];
        const body = items(tokens, target.next);
        const primary: { columns: string[]; inline: boolean }[] = [];
        const options = tokens.slice(body.next).map((token) => token.upper);
        const rowless = options.includes('WITHOUT');
        const strict = options.includes('STRICT');
        let wrong: string | null = body.list.some((item) => !item.length) || tokens[body.next - 2]?.text === ',' ? 'it has an empty part between commas' : null;
        for (const item of body.list) {
          if (!item.length) continue;
          if (item[0]!.kind === 'word' && CONSTRAINT.has(item[0]!.upper)) {
            const place = { start: item[0]!.start, end: item.at(-1)!.end };
            const k = item[0]!.upper === 'CONSTRAINT' ? 2 : 0;
            if (word(item, k) === 'PRIMARY' || word(item, k) === 'UNIQUE') unique.push({ columns: names(item, word(item, k) === 'PRIMARY' ? k + 2 : k + 1), partial: false, name: null, at: place });
            if (word(item, k) === 'PRIMARY') primary.push({ columns: names(item, k + 2), inline: false });
            if (word(item, k) === 'CHECK') { const one = testsOf(item, k); checks.push(one.reads); tests.push(...one.tests); }
            const points = word(item, k) === 'FOREIGN' ? item.findIndex((token) => token.kind === 'word' && token.upper === 'REFERENCES') : -1;
            const one = points < 0 ? null : references(item, points, names(item, k + 2), place, false);
            if (one) foreign.push(one);
          } else {
            const one = column(item);
            if (item[0]!.kind === 'word' && RESERVED.has(item[0]!.upper)) wrong ??= `${item[0]!.text} is a word of SQL and no name`;
            if (columns.some((other) => other.name === one.column.name)) wrong ??= `it has ${one.column.name} twice`;
            if (one.column.primaryKey) primary.push({ columns: [one.column.name], inline: true });
            columns.push(one.column); unique.push(...one.unique); foreign.push(...one.foreign); tests.push(...one.tests);
          }
        }
        if (primary.length > 1) wrong ??= 'it has two primary keys';
        const lost = [...unique.flatMap((one) => one.columns), ...foreign.flatMap((one) => one.columns)].find((one) => one !== '<expression>' && !columns.some((other) => other.name === one));
        if (lost) wrong ??= `a key names ${lost}, which it does not have`;
        wrong ??= uneven(foreign);
        if (columns.length && columns.every((one) => one.generated)) wrong ??= 'every column is generated';
        if (rowless && !primary.length) wrong ??= 'it is WITHOUT ROWID and has no primary key';
        const odd = strict ? columns.find((one) => !/^(?:INT|INTEGER|REAL|TEXT|BLOB|ANY)$/.test(one.type)) : undefined;
        if (odd) wrong ??= `a strict table has no type ${odd.type || 'that is left out'}`;
        const [only] = primary;
        for (const one of columns) if (only?.columns.includes(one.name)) {
          one.primaryKey = true;
          // One `INTEGER` column is the row number, wherever the key is written. Only a table with row numbers lets a key be null.
          one.rowid = !rowless && (only.inline ? one.rowid : only.columns.length === 1 && one.type === 'INTEGER');
          if (rowless || (strict && !one.rowid)) one.notNull = true;
        }
        if (tokens.some((token) => token.kind === 'word' && token.upper === 'AUTOINCREMENT') && !columns.some((one) => one.rowid)) wrong ??= 'AUTOINCREMENT needs an INTEGER PRIMARY KEY and row numbers';
        push({ op: 'create-table', table: name, ifNotExists, temporary, columns, unique, foreign, checks, tests, rowid: !rowless, wrong });
      } else if (object === 'INDEX') {
        const on = named(tokens, target.next + 1);
        if (word(tokens, target.next) !== 'ON' || !on) { push({ op: 'unsupported', table: null, what: 'CREATE INDEX without a table' }); continue; }
        const parts = items(tokens, on.next);
        const where = tokens.findIndex((token, k) => k >= parts.next && token.kind === 'word' && token.upper === 'WHERE');
        const inside = [...parts.list.filter((item) => names([{ ...tokens[on.next]! }, ...item], 0)[0] === '<expression>').flat(), ...(where < 0 ? [] : tokens.slice(where + 1))];
        push({ op: 'create-index', reads: readsOf(inside), loose: tokens.slice(on.next).flatMap((token) => (token.kind === 'quoted' && sql[token.start] === '"' ? [key(token)] : [])), name, table: key(on.token), ifNotExists, unique: tokens.slice(0, i).some((token) => token.upper === 'UNIQUE'), columns: names(tokens, on.next), partial: tokens.slice(on.next).some((token) => token.kind === 'word' && token.upper === 'WHERE') });
      } else if (object === 'TRIGGER' || object === 'VIEW') {
        const start = tokens.findIndex((token, index) => index >= target.next && token.kind === 'word' && token.upper === (object === 'TRIGGER' ? 'BEGIN' : 'AS'));
        const onAt = tokens.findIndex((token, index) => index >= target.next && token.kind === 'word' && token.upper === 'ON');
        const on = object === 'TRIGGER' && onAt > 0 ? named(tokens, onAt + 1) : null;
        if (start < 0) { push({ op: 'unsupported', table: null, what: `CREATE ${object} without a body` }); continue; }
        // The `WHEN` test of a trigger reads columns as well.
        const when = object === 'TRIGGER' ? tokens.findIndex((token, index) => index >= target.next && index < start && token.kind === 'word' && token.upper === 'WHEN') : -1;
        const event = object === 'TRIGGER' ? tokens.findIndex((token, index) => index >= target.next && ['INSERT', 'UPDATE', 'DELETE'].includes(word(tokens, index)) && token.kind === 'word') : -1;
        const fires: Fires | null = event < 0 ? null : { event: word(tokens, event) as Fires['event'], of: word(tokens, event + 1) === 'OF' ? tokens.slice(event + 2, onAt).filter((token) => token.text !== ',').map(key) : [], instead: word(tokens, event - 2) === 'INSTEAD' };
        const body = sql.slice(tokens[start]!.end, object === 'TRIGGER' ? tokens.at(-1)!.start : at.end);
        push({ op: object === 'TRIGGER' ? 'create-trigger' : 'create-view', name, table: on ? key(on.token) : null, ifNotExists, columns: object === 'VIEW' && tokens[target.next]?.text === '(' ? names(tokens, target.next) : [], body: when < 0 ? body : `SELECT ${sql.slice(tokens[when]!.end, tokens[start]!.start)};${body}`, fires });
      } else push({ op: 'unsupported', table: null, what: `CREATE ${object}` });
    } else if (first === 'ALTER' && second === 'TABLE') {
      const target = named(tokens, 2);
      if (!target) { push({ op: 'unsupported', table: null, what: 'ALTER TABLE without a name' }); continue; }
      const table = key(target.token);
      const verb = word(tokens, target.next);
      const n = target.next + 1 + (word(tokens, target.next + 1) === 'COLUMN' ? 1 : 0);
      if (verb === 'RENAME' && word(tokens, target.next + 1) === 'TO' && isName(tokens[target.next + 2])) push({ op: 'rename-table', table, to: key(tokens[target.next + 2]!) });
      else if (verb === 'RENAME' && isName(tokens[n]) && word(tokens, n + 1) === 'TO' && isName(tokens[n + 2])) push({ op: 'rename-column', table, column: key(tokens[n]!), to: key(tokens[n + 2]!) });
      else if (verb === 'ADD' && isName(tokens[n])) { const one = column(tokens.slice(n)); push({ op: 'add-column', table, ...one }); }
      else if (verb === 'DROP' && isName(tokens[n])) push({ op: 'drop-column', table, column: key(tokens[n]!) });
      else push({ op: 'unsupported', table, what: `ALTER TABLE ${verb || '?'}` });
    } else if (first === 'DROP' && ['TABLE', 'INDEX', 'TRIGGER', 'VIEW'].includes(second)) {
      const target = named(tokens, ifExists(2) ? 4 : 2);
      if (!target) push({ op: 'unsupported', table: null, what: `DROP ${second} without a name` });
      else if (second === 'TABLE') push({ op: 'drop-table', table: key(target.token), ifExists: ifExists(2) });
      else push({ op: second === 'INDEX' ? 'drop-index' : second === 'TRIGGER' ? 'drop-trigger' : 'drop-view', name: key(target.token), ifExists: ifExists(2) });
    } else if (first === 'INSERT' || first === 'REPLACE') {
      const into = tokens.findIndex((token) => token.kind === 'word' && token.upper === 'INTO');
      const target = into < 0 ? null : named(tokens, into + 1);
      const select = target ? tokens.findIndex((token, i) => i >= target.next && token.kind === 'word' && token.upper === 'SELECT') : -1;
      if (!target) push({ op: 'unsupported', table: null, what: 'INSERT without a table' });
      else if (select < 0) push({ op: 'data', table: key(target.token) });
      else push({ op: 'copy', into: key(target.token), columns: tokens[target.next]?.text === '(' ? names(tokens, target.next) : null, from: tokens.flatMap((token, i) => (i > select && token.kind === 'word' && ['FROM', 'JOIN'].includes(token.upper) && named(tokens, i + 1) ? [key(named(tokens, i + 1)!.token)] : [])) });
    } else if (first === 'UPDATE' || first === 'DELETE' || first === 'WITH' || first === 'SELECT' || first === 'EXPLAIN') push({ op: 'data', table: null });
    else push({ op: 'unsupported', table: null, what: first || tokens[0]!.text.slice(0, 20) });
  }
  return out;
}

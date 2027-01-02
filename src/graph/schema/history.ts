/**
 * The schema that a list of SQL files declares for one database, replayed in order.
 *
 * Nothing is executed. The result says what the files would build from the stated start. It is not what a
 * production database holds: that needs an observation, which this repository does not have.
 */
import { RESERVED, schemaChanges, type At, type ColumnDef, type Ddl, type Fires, type ForeignKey, type UniqueKey } from './ddl.ts';
import { checkStatement, type Problem } from './statement.ts';

export interface SqlFile { path: string; text: string }
/** Where a definition is written. */
export interface Origin { path: string; at: At }
export interface Column extends Omit<ColumnDef, 'at'> { origin: Origin; /** The name before the last rename. */ was: string | null }
export interface Table { name: string; columns: Map<string, Column>; unique: { columns: string[]; partial: boolean; name: string | null; origin: Origin }[]; foreign: (Omit<ForeignKey, 'at'> & { origin: Origin })[]; origin: Origin; /** The definition could not be read, so a missing column proves nothing. */ opaque: boolean; /** Names that each `CHECK` of the table reads. */ checks: string[][]; /** False for `WITHOUT ROWID`. */ rowid: boolean }
export interface Attached { kind: 'index' | 'trigger' | 'view'; name: string; table: string | null; columns: string[]; unique: boolean; partial: boolean; /** Names in the expressions and the `WHERE` of an index. */ reads: string[]; /** As SQLite keeps it: a later rename is written into it. */ body: string; fires: Fires | null; origin: Origin; /** The renames that were written into the body. */ renamed: { table: string; from: string; to: string }[]; /** What its own text names and the schema does not have. Null until somebody asks, and again when the schema changes. */ faults: Problem[] | null; /** The same with the triggers it fires, for a write that fires it, and what of it was not understood. */ fired: { problems: Problem[]; unread: string[] } | null }
export type GapCode = 'baseline-unknown' | 'duplicate-sequence' | 'modified-migration' | 'removed-migration' | 'unordered-migration' | 'unsupported-sql' | 'does-not-apply' | 'may-not-apply' | 'binding-unknown';
export interface SchemaGap { code: GapCode; detail: string; table: string | null; origin: Origin | null }
/** What the files of one database declare, after every migration. */
export interface Schema { tables: Map<string, Table>; attached: Map<string, Attached>; gaps: SchemaGap[]; /** Tables whose last state is not certain, by the reason. */ uncertain: Map<string, string>; /** Names a table had before, newest last. */ renames: { from: string; to: string; origin: Origin }[]; /** Where a table, or `index:<name>` and the like, was dropped last. */ dropped: Map<string, Origin>; droppedColumns: Map<string, Origin>; /** Temporary tables of the file that is read. They are no part of the schema. */ temporary: Map<string, Table> }
/** What a `PRAGMA` of the file has set. */
interface Options { legacy_alter_table: boolean; foreign_keys: boolean }

export interface DatabaseRule {
  /** The name of the database, which keeps equal table names of two databases apart. */
  database: string;
  /** Bindings of Workers that reach it: the configuration file and the name in `env`. */
  bindings: { config: string; name: string; /** Source that runs with this binding. */ sources: string }[];
  /** Directory whose own `*.sql` files are the migrations. */
  migrations: string;
  /** A file that holds the effect of every migration up to a number. */
  baseline: { path: string; through: number } | null;
  statedIn: string;
}

const numberOf = (path: string): { digits: string; value: number } | null => { const digits = /^(\d+)/.exec(path.slice(path.lastIndexOf('/') + 1))?.[1]; return digits ? { digits, value: Number(digits) } : null; };
/** The order of the product's own runner: the number in front of the name, then the whole name. */
export function orderMigrations(paths: readonly string[]): string[] {
  const name = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
  return [...paths].sort((a, b) => (numberOf(a)?.value ?? Number.MAX_SAFE_INTEGER) - (numberOf(b)?.value ?? Number.MAX_SAFE_INTEGER) || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
}

const emptySchema = (): Schema => ({ tables: new Map(), attached: new Map(), gaps: [], uncertain: new Map(), renames: [], dropped: new Map(), droppedColumns: new Map(), temporary: new Map() });
/** Table affinity of a type, by the rules SQLite documents. */
export function affinity(type: string): 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC' {
  const text = type.toUpperCase();
  return text.includes('INT') ? 'INTEGER' : /CHAR|CLOB|TEXT/.test(text) ? 'TEXT' : text === '' || text.includes('BLOB') ? 'BLOB' : /REAL|FLOA|DOUB/.test(text) ? 'REAL' : 'NUMERIC';
}

const toColumn = (def: ColumnDef, path: string): Column => { const { at, ...rest } = def; return { ...rest, origin: { path, at }, was: null }; };
const toUnique = (list: UniqueKey[], path: string): Table['unique'] => list.map(({ at, ...rest }) => ({ ...rest, origin: { path, at } }));
const toForeign = (list: ForeignKey[], path: string): Table['foreign'] => list.map(({ at, ...rest }) => ({ ...rest, origin: { path, at } }));

const plainName = (name: string): string => (/^[a-z_][\w$]*$/.test(name) && !RESERVED.has(name.toUpperCase()) ? name : `"${name.replaceAll('"', '""')}"`);
/** What `ALTER TABLE` finds wrong when it reads a view or trigger again. It does not look at the columns that a trigger writes to. */
function faultsOf(item: Attached, schema: Schema): Problem[] { return item.faults ??= item.body ? checkStatement(item.body, schema, { table: item.table }, false).problems.filter((one) => one.certainty === 'definite' && !one.written && ['table-missing', 'column-missing', 'column-ambiguous', 'column-count', 'view-circular'].includes(one.kind)) : []; }
const lowered = new WeakMap<Attached, { body: string; low: string }>();
const mentions = (item: Attached, name: string): boolean => {
  if (!item.body) return false;
  let known = lowered.get(item);
  if (known?.body !== item.body) lowered.set(item, known = { body: item.body, low: item.body.toLowerCase() });
  return known.low.includes(name);
};
const forget = (schema: Schema, ...names: string[]): void => {
  // What reads a view depends on what the view reads.
  for (let known = -1; known !== names.length;) { known = names.length; for (const item of schema.attached.values()) if (item.kind === 'view' && !names.includes(item.name) && names.some((name) => mentions(item, name))) names.push(item.name); }
  for (const item of schema.attached.values()) { item.fired = null; if (item.faults?.length || names.some((name) => item.table === name || mentions(item, name))) item.faults = null; }
};

function apply(schema: Schema, change: Ddl, path: string, text: string, options: Options): void {
  const origin: Origin = { path, at: change.at };
  const gap = (code: GapCode, detail: string, table: string | null): void => { schema.gaps.push({ code, detail, table, origin }); if (table && code !== 'may-not-apply') schema.uncertain.set(table, detail); };
  /** SQLite stops at a statement it refuses, so what the statement says does not happen. */
  const refuse = (detail: string, table: string | null): void => gap('does-not-apply', detail, table);
  const table = (name: string): Table | null => schema.tables.get(name) ?? null;
  /** Tables, views and indexes share their names. */
  const taken = (name: string): 'table' | 'view' | 'index' | null => (table(name) ? 'table' : schema.attached.has(`view:${name}`) ? 'view' : schema.attached.has(`index:${name}`) ? 'index' : null);
  const broken = (): Attached | undefined => [...schema.attached.values()].find((item) => faultsOf(item, schema).length > 0);
  /** `ALTER TABLE` reads every view and trigger again, and stops at one that names something that is gone. */
  const why = (item: Attached): string => { const [one] = faultsOf(item, schema); if (one!.kind === 'view-circular') return `${item.kind} ${item.name} reads itself`; return `${item.kind} ${item.name} names ${one!.table ?? ''}${one!.column ? `${one!.table ? '.' : ''}${one!.column}` : ''}, which is not there`; };
  /** What SQLite finds when it reads the expressions of a table for the first time. */
  const tested = (made: Table, tests: At[]): { wrong: string | null; unread: string | null } => {
    const alone: Schema = { ...emptySchema(), tables: new Map([[made.name, made]]) };
    for (const at of tests) {
      const inside = text.slice(at.start, at.end);
      if (/\(\s*select\b|^\s*select\b/i.test(inside)) return { wrong: 'an expression of it has a query', unread: null };
      const { problems, unread } = checkStatement(`SELECT (${inside}) FROM ${plainName(made.name)}`, alone);
      const lost = problems.find((one) => one.certainty === 'definite');
      if (lost) return { wrong: `an expression names ${lost.column ?? lost.table}, which it does not have`, unread: null };
      if (unread.length || problems.length) return { wrong: null, unread: `an expression of ${made.name} was not read: ${unread[0] ?? `"${problems[0]!.column}" is text or a fault, by an option`}` };
    }
    return { wrong: null, unread: null };
  };
  /** Writes a new name into the bodies, at the places where the old one is bound to this table. */
  const rewrite = (from: { table: string; column: string | null }, to: string): void => {
    for (const item of schema.attached.values()) {
      if (!mentions(item, from.column ?? from.table)) continue;
      const read = checkStatement(item.body, schema, { table: item.table }, false);
      const places = from.column === null ? read.names.filter((one) => one.table === from.table).map((one) => one.at) : read.uses.filter((one) => one.table === from.table && one.column === from.column).map((one) => one.at);
      const starts = new Map(places.map((at) => [at.start, at]));
      for (const at of [...starts.values()].sort((a, b) => b.start - a.start)) item.body = item.body.slice(0, at.start) + plainName(to) + item.body.slice(at.end);
      if (starts.size) item.renamed.push({ table: from.table, from: from.column ?? from.table, to });
      item.faults = null;
    }
  };
  switch (change.op) {
    case 'option': options[change.name] = change.on; return;
    case 'create-table': {
      const made: Table = { name: change.table, columns: new Map(change.columns.map((one) => [one.name, toColumn(one, path)])), unique: toUnique(change.unique, path), foreign: toForeign(change.foreign, path), origin, opaque: false, checks: change.checks, rowid: change.rowid };
      if (change.temporary) { schema.temporary.set(change.table, made); return; }
      const kind = taken(change.table);
      if (kind) { if (!change.ifNotExists || kind === 'index') refuse(`${change.table} exists already${kind === 'table' ? '' : ` as ${kind === 'view' ? 'a view' : 'an index'}`}`, change.table); return; }
      const { wrong, unread } = change.wrong ? { wrong: change.wrong, unread: null } : tested(made, change.tests);
      if (wrong) return refuse(`${change.table} cannot be made: ${wrong}`, change.table);
      schema.tables.set(change.table, made);
      schema.uncertain.delete(change.table);
      if (unread) gap('unsupported-sql', unread, change.table);
      schema.dropped.delete(change.table);
      forget(schema, change.table);
      return;
    }
    case 'create-table-as': {
      const kind = change.temporary ? null : taken(change.table);
      if (kind) { if (!change.ifNotExists || kind === 'index') refuse(`${change.table} exists already${kind === 'table' ? '' : ` as ${kind === 'view' ? 'a view' : 'an index'}`}`, change.table); return; }
      const made: Table = { name: change.table, columns: new Map(), unique: [], foreign: [], origin, opaque: false, checks: [], rowid: true };
      const keep = (): void => { if (change.temporary) schema.temporary.set(change.table, made); else { schema.tables.set(change.table, made); schema.dropped.delete(change.table); forget(schema, change.table); } };
      const from = schema.temporary.get(change.from) ?? table(change.from);
      const source = change.from === 'sqlite_sequence' ? new Map(['name', 'seq'].map((name) => [name, { type: '' }])) : from?.columns;
      const wanted = change.columns ?? [...source?.keys() ?? []].map((name) => ({ name, from: name }));
      const lost = wanted.find((one) => !source?.has(one.from));
      if (!source || from?.opaque || lost) {
        // `rowid` and the columns of a view are not in the list of a table, so a name that is missing there may still exist.
        gap('unsupported-sql', `CREATE TABLE … AS, from ${change.from}${lost && source ? `, whose ${lost.from} is not known` : ', which is not a table that was read'}`, change.temporary ? null : change.table);
        made.opaque = true;
        return keep();
      }
      const { problems, unread } = change.from === 'sqlite_sequence' ? { problems: [], unread: [] } : checkStatement(text.slice(change.query.start, change.query.end), schema);
      const wrong = problems.find((one) => one.certainty === 'definite');
      if (wrong) return refuse(`${change.table} cannot be made: its query names ${wrong.column ?? wrong.table}, which is not there`, change.temporary ? null : change.table);
      // SQLite keeps the names and the affinity. Keys, defaults, NOT NULL and foreign keys do not come along.
      const written = { INTEGER: 'INT', TEXT: 'TEXT', BLOB: '', REAL: 'REAL', NUMERIC: 'NUM' };
      for (const one of wanted) made.columns.set(one.name, { name: one.name, type: written[affinity(source.get(one.from)!.type)], notNull: false, hasDefault: false, primaryKey: false, rowid: false, generated: false, origin, was: null, reads: [], skipsNull: false });
      const doubt = schema.uncertain.get(change.from);
      if (!change.temporary) { if (doubt) schema.uncertain.set(change.table, doubt); else schema.uncertain.delete(change.table); }
      keep();
      if (unread.length || problems.length) gap('unsupported-sql', `the query of ${change.table} was not read to its end: ${unread[0] ?? 'a name is text or a fault, by an option'}`, change.temporary ? null : change.table);
      return;
    }
    case 'drop-table': {
      if (schema.temporary.delete(change.table)) return;
      if (schema.attached.has(`view:${change.table}`)) return refuse(`${change.table} is a view, and DROP TABLE does not take it`, change.table);
      if (!schema.tables.delete(change.table)) { if (!change.ifExists) refuse(`${change.table} is dropped and was never created`, change.table); return; }
      schema.dropped.set(change.table, origin);
      for (const [key, item] of schema.attached) if (item.kind !== 'view' && item.table === change.table) schema.attached.delete(key);
      forget(schema, change.table);
      return;
    }
    case 'rename-table': {
      const old = table(change.table);
      if (schema.temporary.has(change.table)) return gap('unsupported-sql', `the temporary table ${change.table} is renamed`, null);
      const kind = taken(change.to);
      if (!old || kind) return refuse(`${change.table} cannot become ${change.to}: ${old ? `there is ${kind === 'index' ? 'an' : 'a'} ${kind} of that name` : 'it does not exist'}`, change.table);
      // With `legacy_alter_table`, SQLite neither reads the views and triggers again nor writes the new name into them.
      if (!options.legacy_alter_table) {
        const bad = broken();
        if (bad) return refuse(`${change.table} cannot become ${change.to}: ${why(bad)}`, change.table);
        rewrite({ table: change.table, column: null }, change.to);
      }
      schema.tables.delete(change.table);
      schema.tables.set(change.to, { ...old, name: change.to });
      schema.dropped.set(change.table, origin);
      schema.dropped.delete(change.to);
      // SQLite rewrites the keys that point to the table.
      if (!options.legacy_alter_table || options.foreign_keys) for (const one of schema.tables.values()) for (const key of one.foreign) if (key.to === change.table) key.to = change.to;
      schema.renames.push({ from: change.table, to: change.to, origin });
      if (schema.uncertain.has(change.table)) { schema.uncertain.set(change.to, schema.uncertain.get(change.table)!); schema.uncertain.delete(change.table); } else schema.uncertain.delete(change.to);
      for (const item of schema.attached.values()) if (item.table === change.table) item.table = change.to;
      forget(schema, change.table, change.to);
      return;
    }
    case 'add-column': {
      const old = table(change.table);
      if (schema.temporary.has(change.table)) return gap('unsupported-sql', `the temporary table ${change.table} gets a column`, null);
      if (!old || old.columns.has(change.column.name)) return refuse(`${change.table} ${old ? `has ${change.column.name} already` : 'does not exist'}`, change.table);
      const fresh = toColumn(change.column, path);
      const { wrong, unread } = change.wrong ? { wrong: change.wrong, unread: null } : tested({ ...old, columns: new Map([...old.columns, [fresh.name, fresh]]) }, change.tests);
      if (wrong) return refuse(`${change.table}.${change.column.name}: ${wrong}`, change.table);
      if (unread) gap('unsupported-sql', unread, change.table);
      if (change.whenFilled) gap('may-not-apply', `${change.table}.${change.column.name} can only be added while ${change.table} has no row, because ${change.whenFilled}`, change.table);
      old.columns.set(change.column.name, fresh);
      old.foreign.push(...toForeign(change.foreign, path));
      schema.droppedColumns.delete(`${change.table}.${change.column.name}`);
      forget(schema, change.table);
      return;
    }
    case 'drop-column': case 'rename-column': {
      if (schema.temporary.has(change.table)) return gap('unsupported-sql', `a column of the temporary table ${change.table} is changed`, null);
      const old = table(change.table);
      const column = old?.columns.get(change.column);
      const name = `${change.table}.${change.column}`;
      // With this option SQLite still stops at what is broken before, and no longer looks at what the change itself breaks.
      const legacy = options.legacy_alter_table;
      if (old?.opaque && !column) return gap('unsupported-sql', `${name} is changed, and the columns of ${change.table} were not read`, change.table);
      if (!old || !column) return refuse(`${name} does not exist`, change.table);
      if (change.op === 'rename-column') {
        if (change.to !== change.column && old.columns.has(change.to)) return refuse(`${change.table}.${change.to} exists already`, change.table);
        const bad = broken();
        if (bad) return refuse(`${name} cannot be renamed: ${why(bad)}`, change.table);
        // The same name in other letters is the same column.
        if (change.to === change.column) return;
        const fresh = (list: string[]): string[] => list.map((one) => (one === change.column ? change.to : one));
        const before = new Map([...schema.attached.values()].map((item) => [item, item.body]));
        rewrite({ table: change.table, column: change.column }, change.to);
        const was = old.columns;
        old.columns = new Map([...old.columns].map(([key, one]) => (key === change.column ? [change.to, { ...one, name: change.to, was: change.column, origin }] : [key, one])));
        forget(schema, change.table);
        const lost = legacy ? undefined : broken();
        if (lost) { const detail = `${name} cannot be renamed: then ${why(lost)}`; old.columns = was; for (const [item, body] of before) { item.body = body; item.faults = null; } return refuse(detail, change.table); }
        for (const one of old.columns.values()) one.reads = fresh(one.reads);
        old.checks = old.checks.map(fresh);
        for (const key of old.unique) key.columns = fresh(key.columns);
        for (const key of old.foreign) key.columns = fresh(key.columns);
        for (const one of schema.tables.values()) for (const key of one.foreign) if (key.to === change.table && key.keys) key.keys = fresh(key.keys);
        for (const item of schema.attached.values()) if (item.table === change.table) { item.columns = fresh(item.columns); item.reads = fresh(item.reads); if (item.fires) item.fires.of = fresh(item.fires.of); }
      } else {
        // SQLite refuses to drop a column that a key, an index, a check, a view or a trigger names. A key beside the column goes with it.
        const mine = [...schema.attached.values()].filter((item) => item.kind === 'index' && item.table === change.table);
        const user = column.primaryKey || old.unique.some((key) => key.columns.includes(change.column)) ? 'a key'
          : old.foreign.some((key) => !key.inline && key.columns.includes(change.column)) ? 'a foreign key'
          : old.checks.some((list) => list.includes(change.column)) ? 'a check' : [...old.columns.values()].find((one) => one !== column && one.reads.includes(change.column))?.name ?? mine.find((item) => item.columns.includes(change.column) || item.reads.includes(change.column))?.name;
        if (user) return refuse(`${name} is used by ${user}, so SQLite refuses to drop it`, change.table);
        if (old.columns.size === 1) return refuse(`${name} is the only column`, change.table);
        const bad = broken();
        if (bad) return refuse(`${name} cannot be dropped: ${why(bad)}`, change.table);
        const was = old.columns;
        old.columns = new Map([...was].filter(([key]) => key !== change.column));
        forget(schema, change.table);
        const lost = legacy ? undefined : broken();
        if (lost) { const detail = `${name} is used by ${lost.kind} ${lost.name}, so SQLite refuses to drop it`; old.columns = was; forget(schema, change.table); return refuse(detail, change.table); }
        old.foreign = old.foreign.filter((key) => !key.columns.includes(change.column));
      }
      schema.droppedColumns.set(name, origin);
      return;
    }
    case 'create-index': case 'create-trigger': case 'create-view': {
      const kind = change.op === 'create-index' ? 'index' as const : change.op === 'create-trigger' ? 'trigger' as const : 'view' as const;
      const key = `${kind}:${change.name}`;
      const other = kind === 'trigger' ? null : taken(change.name);
      if (change.table && schema.temporary.has(change.table)) return gap('unsupported-sql', `${kind} ${change.name} is on the temporary table ${change.table}`, null);
      if (change.table && !table(change.table)) {
        if (!schema.attached.has(`view:${change.table}`) || kind === 'index') return refuse(`${kind} ${change.name} is on ${change.table}, which ${kind === 'index' && schema.attached.has(`view:${change.table}`) ? 'is a view' : 'does not exist'}`, change.table);
      }
      // SQLite looks for the table first, also with `IF NOT EXISTS`.
      if (schema.attached.has(key) || (kind === 'view' && other === 'table')) { if (!change.ifNotExists) refuse(`${other ?? kind} ${change.name} exists already`, change.table); return; }
      if (other) return refuse(`${kind} ${change.name} cannot be made: ${other} ${change.name} has that name`, change.table);
      if (change.op === 'create-trigger' && change.table && change.fires && change.fires.instead === (table(change.table) !== null)) return refuse(change.fires.instead ? `trigger ${change.name} is INSTEAD OF on a table` : `trigger ${change.name} is on a view and not INSTEAD OF`, change.table);
      if (change.op === 'create-index') {
        const on = table(change.table)!;
        const absent = (one: string): boolean => one !== '<expression>' && !on.columns.has(one) && !(on.rowid && ['rowid', 'oid', '_rowid_'].includes(one));
        const lost = on.opaque ? undefined : [...change.columns, ...change.reads].find((one) => absent(one) && !change.loose.includes(one) && !/^(?:true|false|current_\w+|like|glob|match|regexp|end|nocase|binary|rtrim|integer|text|real|blob|numeric|int|asc|desc)$/.test(one));
        if (lost) return refuse(`index ${change.name} names ${change.table}.${lost}, which does not exist`, change.table);
        const text_ = on.opaque ? undefined : change.columns.find((one) => absent(one));
        if (text_) return gap('unsupported-sql', `index ${change.name} has "${text_}", which is no column of ${change.table}. SQLite takes it as text, or refuses it, by an option`, change.table);
      }
      schema.attached.set(key, { kind, name: change.name, table: change.table, columns: change.columns, unique: change.op === 'create-index' && change.unique, partial: change.op === 'create-index' && change.partial, reads: change.op === 'create-index' ? change.reads : [], body: change.op === 'create-index' ? '' : change.body, fires: change.op === 'create-index' ? null : change.fires, origin, renamed: [], faults: null, fired: null });
      forget(schema, ...(kind === 'view' ? [change.name] : []));
      return;
    }
    case 'drop-index': case 'drop-trigger': case 'drop-view': {
      const kind = change.op.slice(5);
      if (schema.attached.delete(`${kind}:${change.name}`)) {
        schema.dropped.set(`${kind}:${change.name}`, origin);
        if (kind === 'view') for (const [key, item] of schema.attached) if (item.kind === 'trigger' && item.table === change.name) schema.attached.delete(key);
        forget(schema, ...(kind === 'view' ? [change.name] : []));
      } else if (kind === 'view' && table(change.name)) refuse(`${change.name} is a table, and DROP VIEW does not take it`, change.name);
      else if (!change.ifExists) refuse(`${kind} ${change.name} is dropped and was never created`, null);
      return;
    }
    case 'unsupported': {
      gap('unsupported-sql', change.what, change.table);
      if (change.table && !table(change.table)) { schema.tables.set(change.table, { name: change.table, columns: new Map(), unique: [], foreign: [], origin, opaque: true, checks: [], rowid: true }); forget(schema, change.table); }
      return;
    }
    // A statement that moves rows is read as one of the Worker is. SQLite stops the file at one it cannot prepare.
    case 'copy': case 'data': {
      const { problems, unread } = checkStatement(text.slice(change.at.start, change.at.end), schema);
      const one = problems.find((problem) => problem.certainty === 'definite');
      const parent = problems.find((problem) => problem.kind === 'parent-missing');
      const name = (problem: Problem): string => `${problem.kind} ${problem.table ?? ''}${problem.column ? `${problem.table ? '.' : ''}${problem.column}` : ''}`;
      const doubt = problems.find((problem) => problem !== parent && !problem.skips);
      if (!one && unread.length) gap('unsupported-sql', `a statement that moves rows was not read: ${unread.join(', ')}`, null);
      else if (!one && doubt) gap('may-not-apply', `a statement that moves rows may not fit, by its rows or an option: ${name(doubt)}`, null);
      if (!one && parent) gap('may-not-apply', `a statement writes a row with a key to ${parent.table}, which is not there, and SQLite refuses it if the database enforces foreign keys`, null);
      if (one) refuse(`a statement that moves rows does not fit: ${name(one)}`, change.op === 'copy' ? change.into : change.table);
    }
  }
}

export interface Replayed { schema: Schema; /** Files in the order they were read. */ files: string[] }
/** Replays the files of one database: its baseline, then the migrations after it, in the order of the runner. */
export function replaySchema(rule: DatabaseRule, files: readonly SqlFile[]): Replayed {
  const schema = emptySchema();
  const own = files.filter((file) => file.path.startsWith(`${rule.migrations}/`) && !file.path.slice(rule.migrations.length + 1).includes('/') && file.path.endsWith('.sql'));
  const texts = new Map(own.map((file) => [file.path, file.text]));
  const ordered = orderMigrations([...texts.keys()]);
  const read: string[] = [];
  /** Each file starts with the options that a new connection has, and without the temporary tables of the one before. */
  const run = (path: string, text: string): void => { const options: Options = { legacy_alter_table: false, foreign_keys: true }; for (const change of schemaChanges(text)) apply(schema, change, path, text, options); schema.temporary.clear(); read.push(path); };
  let through = -1;
  if (rule.baseline) {
    const start = files.find((file) => file.path === rule.baseline!.path);
    if (start) { run(start.path, start.text); through = rule.baseline.through; }
    else schema.gaps.push({ code: 'baseline-unknown', detail: `${rule.baseline.path} is not in the tree, so the migrations are replayed from an empty database`, table: null, origin: null });
  }
  const pending = ordered.filter((path) => (numberOf(path)?.value ?? Number.MAX_SAFE_INTEGER) > through);
  const numbers = new Map<number, string>();
  for (const path of pending) {
    const sequence = numberOf(path);
    if (!sequence || !Number.isSafeInteger(sequence.value)) schema.gaps.push({ code: 'unordered-migration', detail: `${path} has no comparable sequence number`, table: null, origin: { path, at: { start: 0, end: 0 } } });
    else if (numbers.has(sequence.value)) schema.gaps.push({ code: 'duplicate-sequence', detail: `${numbers.get(sequence.value)} and ${path} share the number ${sequence.value}; the name decides`, table: null, origin: { path, at: { start: 0, end: 0 } } });
    else numbers.set(sequence.value, path);
    run(path, texts.get(path)!);
  }
  return { schema, files: read };
}

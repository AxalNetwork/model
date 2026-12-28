/**
 * The schema that a list of SQL files declares for one database, replayed in order.
 *
 * Nothing is executed. The result says what the files would build from the stated start. It is not what a
 * production database holds: that needs an observation, which this repository does not have.
 */
import { schemaChanges, type At, type ColumnDef, type Ddl, type ForeignKey, type UniqueKey } from './ddl.ts';

export interface SqlFile { path: string; text: string }
/** Where a definition is written. */
export interface Origin { path: string; at: At }
export interface Column extends Omit<ColumnDef, 'at'> { origin: Origin; /** The name before the last rename. */ was: string | null }
export interface Table { name: string; columns: Map<string, Column>; unique: { columns: string[]; partial: boolean; name: string | null; origin: Origin }[]; foreign: (Omit<ForeignKey, 'at'> & { origin: Origin })[]; origin: Origin; /** The definition could not be read, so a missing column proves nothing. */ opaque: boolean }
export interface Attached { kind: 'index' | 'trigger' | 'view'; name: string; table: string | null; columns: string[]; unique: boolean; partial: boolean; body: string; origin: Origin; /** Names that a later rename rewrote inside the body, as SQLite does. */ renamed: { table: string; from: string; to: string }[] }
export type GapCode = 'baseline-unknown' | 'duplicate-sequence' | 'modified-migration' | 'removed-migration' | 'unordered-migration' | 'unsupported-sql' | 'does-not-apply' | 'binding-unknown';
export interface SchemaGap { code: GapCode; detail: string; table: string | null; origin: Origin | null }
/** What the files of one database declare, after every migration. */
export interface Schema { tables: Map<string, Table>; attached: Map<string, Attached>; gaps: SchemaGap[]; /** Tables whose last state is not certain, by the reason. */ uncertain: Map<string, string>; /** Names a table had before, newest last. */ renames: { from: string; to: string; origin: Origin }[]; /** Where a table, or `index:<name>` and the like, was dropped last. */ dropped: Map<string, Origin>; droppedColumns: Map<string, Origin> }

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

const emptySchema = (): Schema => ({ tables: new Map(), attached: new Map(), gaps: [], uncertain: new Map(), renames: [], dropped: new Map(), droppedColumns: new Map() });
/** Table affinity of a type, by the rules SQLite documents. */
export function affinity(type: string): 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC' {
  const text = type.toUpperCase();
  return text.includes('INT') ? 'INTEGER' : /CHAR|CLOB|TEXT/.test(text) ? 'TEXT' : text === '' || text.includes('BLOB') ? 'BLOB' : /REAL|FLOA|DOUB/.test(text) ? 'REAL' : 'NUMERIC';
}

const toColumn = (def: ColumnDef, path: string): Column => { const { at, ...rest } = def; return { ...rest, origin: { path, at }, was: null }; };
const toUnique = (list: UniqueKey[], path: string): Table['unique'] => list.map(({ at, ...rest }) => ({ ...rest, origin: { path, at } }));
const toForeign = (list: ForeignKey[], path: string): Table['foreign'] => list.map(({ at, ...rest }) => ({ ...rest, origin: { path, at } }));

function apply(schema: Schema, change: Ddl, path: string): void {
  const origin: Origin = { path, at: change.at };
  const gap = (code: GapCode, detail: string, table: string | null): void => { schema.gaps.push({ code, detail, table, origin }); if (table) schema.uncertain.set(table, detail); };
  const table = (name: string): Table | null => schema.tables.get(name) ?? null;
  switch (change.op) {
    case 'create-table': {
      if (change.temporary) return;
      if (table(change.table) || schema.attached.has(`view:${change.table}`)) { if (!change.ifNotExists) gap('does-not-apply', `${change.table} exists already`, change.table); return; }
      schema.tables.set(change.table, { name: change.table, columns: new Map(change.columns.map((one) => [one.name, toColumn(one, path)])), unique: toUnique(change.unique, path), foreign: toForeign(change.foreign, path), origin, opaque: false });
      schema.uncertain.delete(change.table);
      schema.dropped.delete(change.table);
      return;
    }
    case 'create-table-as': {
      if (change.temporary) return;
      if (table(change.table) || schema.attached.has(`view:${change.table}`)) { if (!change.ifNotExists) gap('does-not-apply', `${change.table} exists already`, change.table); return; }
      const source = change.from === 'sqlite_sequence' ? new Map(['name', 'seq'].map((name) => [name, { type: '' }])) : table(change.from)?.columns;
      const wanted = change.columns ?? [...source?.keys() ?? []].map((name) => ({ name, from: name }));
      const lost = wanted.find((one) => !source?.has(one.from));
      if (!source || table(change.from)?.opaque || lost) {
        // `rowid` and the columns of a view are not in the list of a table, so a name that is missing there may still exist.
        gap('unsupported-sql', `CREATE TABLE … AS, from ${change.from}${lost && source ? `, whose ${lost.from} is not known` : ', which is not a table that was read'}`, change.table);
        schema.tables.set(change.table, { name: change.table, columns: new Map(), unique: [], foreign: [], origin, opaque: true });
        return;
      }
      // SQLite keeps the names and the affinity. Keys, defaults, NOT NULL and foreign keys do not come along.
      const written = { INTEGER: 'INT', TEXT: 'TEXT', BLOB: '', REAL: 'REAL', NUMERIC: 'NUM' };
      const bare = (name: string, from: string): Column => ({ name, type: written[affinity(source.get(from)!.type)], notNull: false, hasDefault: false, primaryKey: false, rowid: false, generated: false, origin, was: null });
      schema.tables.set(change.table, { name: change.table, columns: new Map(wanted.map((one) => [one.name, bare(one.name, one.from)])), unique: [], foreign: [], origin, opaque: false });
      const doubt = schema.uncertain.get(change.from);
      if (doubt) schema.uncertain.set(change.table, doubt); else schema.uncertain.delete(change.table);
      schema.dropped.delete(change.table);
      return;
    }
    case 'drop-table': {
      if (!schema.tables.delete(change.table)) { if (!change.ifExists) gap('does-not-apply', `${change.table} is dropped and was never created`, change.table); return; }
      schema.dropped.set(change.table, origin);
      for (const [key, item] of schema.attached) if (item.kind !== 'view' && item.table === change.table) schema.attached.delete(key);
      return;
    }
    case 'rename-table': {
      const old = table(change.table);
      if (!old || table(change.to)) return gap('does-not-apply', `${change.table} cannot become ${change.to}`, change.table);
      schema.tables.delete(change.table);
      schema.tables.set(change.to, { ...old, name: change.to });
      schema.dropped.set(change.table, origin);
      schema.dropped.delete(change.to);
      // SQLite rewrites the keys that point to the table.
      for (const one of schema.tables.values()) for (const key of one.foreign) if (key.to === change.table) key.to = change.to;
      schema.renames.push({ from: change.table, to: change.to, origin });
      if (schema.uncertain.has(change.table)) { schema.uncertain.set(change.to, schema.uncertain.get(change.table)!); schema.uncertain.delete(change.table); } else schema.uncertain.delete(change.to);
      for (const item of schema.attached.values()) { if (item.table === change.table) item.table = change.to; if (item.body) item.renamed.push({ table: change.table, from: change.table, to: change.to }); }
      return;
    }
    case 'add-column': {
      const old = table(change.table);
      if (!old || old.columns.has(change.column.name)) return gap('does-not-apply', `${change.table} ${old ? `has ${change.column.name} already` : 'does not exist'}`, change.table);
      if (change.column.notNull && !change.column.hasDefault) gap('does-not-apply', `${change.table}.${change.column.name} is NOT NULL without a default, which SQLite refuses for a new column`, change.table);
      old.columns.set(change.column.name, toColumn(change.column, path));
      old.foreign.push(...toForeign(change.foreign, path));
      schema.droppedColumns.delete(`${change.table}.${change.column.name}`);
      return;
    }
    case 'drop-column': case 'rename-column': {
      const old = table(change.table);
      const column = old?.columns.get(change.column);
      if (!old || !column) return gap('does-not-apply', `${change.table}.${change.column} does not exist`, change.table);
      if (change.op === 'rename-column') {
        if (old.columns.has(change.to)) return gap('does-not-apply', `${change.table}.${change.to} exists already`, change.table);
        old.columns = new Map([...old.columns].map(([name, one]) => (name === change.column ? [change.to, { ...one, name: change.to, was: change.column, origin }] : [name, one])));
        for (const key of old.unique) key.columns = key.columns.map((name) => (name === change.column ? change.to : name));
        for (const key of old.foreign) key.columns = key.columns.map((name) => (name === change.column ? change.to : name));
        for (const one of schema.tables.values()) for (const key of one.foreign) if (key.to === change.table && key.keys) key.keys = key.keys.map((name) => (name === change.column ? change.to : name));
        for (const item of schema.attached.values()) { if (item.table === change.table) item.columns = item.columns.map((name) => (name === change.column ? change.to : name)); if (item.body) item.renamed.push({ table: change.table, from: change.column, to: change.to }); }
      } else {
        // SQLite refuses to drop a column that a key, an index or a trigger names.
        const user = old.unique.some((key) => key.columns.includes(change.column)) ? 'a key' : old.foreign.some((key) => key.columns.includes(change.column)) ? 'a foreign key' : [...schema.attached.values()].find((item) => item.kind === 'index' && item.table === change.table && item.columns.includes(change.column))?.name;
        if (user) gap('does-not-apply', `${change.table}.${change.column} is used by ${user}, so SQLite refuses to drop it`, change.table);
        old.columns.delete(change.column);
      }
      schema.droppedColumns.set(`${change.table}.${change.column}`, origin);
      return;
    }
    case 'create-index': case 'create-trigger': case 'create-view': {
      const kind = change.op === 'create-index' ? 'index' as const : change.op === 'create-trigger' ? 'trigger' as const : 'view' as const;
      const key = `${kind}:${change.name}`;
      if (schema.attached.has(key)) { if (!change.ifNotExists) gap('does-not-apply', `${kind} ${change.name} exists already`, change.table); return; }
      if (change.table && !table(change.table) && !schema.attached.has(`view:${change.table}`)) return gap('does-not-apply', `${kind} ${change.name} is on ${change.table}, which does not exist`, change.table);
      if (change.op === 'create-index') { const lost = change.columns.find((name) => name !== '<expression>' && !table(change.table)?.columns.has(name)); if (lost && !table(change.table)?.opaque) return gap('does-not-apply', `index ${change.name} names ${change.table}.${lost}, which does not exist`, change.table); }
      schema.attached.set(key, { kind, name: change.name, table: change.table, columns: change.columns, unique: change.op === 'create-index' && change.unique, partial: change.op === 'create-index' && change.partial, body: change.op === 'create-index' ? '' : change.body, origin, renamed: [] });
      return;
    }
    case 'drop-index': case 'drop-trigger': case 'drop-view': {
      const kind = change.op.slice(5);
      if (schema.attached.delete(`${kind}:${change.name}`)) schema.dropped.set(`${kind}:${change.name}`, origin);
      else if (!change.ifExists) gap('does-not-apply', `${kind} ${change.name} is dropped and was never created`, null);
      return;
    }
    case 'unsupported': {
      gap('unsupported-sql', change.what, change.table);
      if (change.table && !table(change.table)) schema.tables.set(change.table, { name: change.table, columns: new Map(), unique: [], foreign: [], origin, opaque: true });
      return;
    }
    case 'copy': case 'data': return;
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
  let through = -1;
  if (rule.baseline) {
    const start = files.find((file) => file.path === rule.baseline!.path);
    if (start) { for (const change of schemaChanges(start.text)) apply(schema, change, start.path); read.push(start.path); through = rule.baseline.through; }
    else schema.gaps.push({ code: 'baseline-unknown', detail: `${rule.baseline.path} is not in the tree, so the migrations are replayed from an empty database`, table: null, origin: null });
  }
  const pending = ordered.filter((path) => (numberOf(path)?.value ?? Number.MAX_SAFE_INTEGER) > through);
  const numbers = new Map<string, string>();
  for (const path of pending) {
    const digits = numberOf(path)?.digits;
    if (!digits) schema.gaps.push({ code: 'unordered-migration', detail: `${path} has no number, so the runner puts it last`, table: null, origin: { path, at: { start: 0, end: 0 } } });
    else if (numbers.has(digits)) schema.gaps.push({ code: 'duplicate-sequence', detail: `${numbers.get(digits)} and ${path} share the number ${digits}; the name decides`, table: null, origin: { path, at: { start: 0, end: 0 } } });
    else numbers.set(digits, path);
    for (const change of schemaChanges(texts.get(path)!)) apply(schema, change, path);
    read.push(path);
  }
  return { schema, files: read };
}

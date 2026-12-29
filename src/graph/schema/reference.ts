/**
 * What this module says, beside what SQLite says (#98).
 *
 * The files run in an empty database in memory, in the order of the replay, and each statement is prepared there. That
 * is the reference. Nothing else is opened, and no row of a real database is read. It is a measurement of the replay and
 * of the statement check: neither of them uses it.
 */
import { DatabaseSync } from 'node:sqlite';
import { replaySchema, type DatabaseRule, type Schema, type SqlFile } from './history.ts';
import { checkStatement, type Problem } from './statement.ts';

/**
 * `agree`: both say the same. `wrongly-definite`: this module is sure, and SQLite says otherwise. `missed`: SQLite refuses it,
 * and this module says nothing. `explicit`: this module says that it does not know.
 */
export type Verdict = 'agree' | 'wrongly-definite' | 'missed' | 'explicit';
export const VERDICTS: Verdict[] = ['agree', 'wrongly-definite', 'missed', 'explicit'];
export interface Outcome { verdict: Verdict; /** What kind of statement or answer it is, in a few fixed words. */ kind: string; /** The answers of both, for a person. */ detail: string }

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const plain = (type: string): string => type.toUpperCase().replace(/\s+/g, '');

/** SQLite with the options that a D1 database has as far as they are known: keys are enforced. `strings`: a name in double quotes that is not known is text. */
export function openReference(strings = true): DatabaseSync { return new DatabaseSync(':memory:', { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: strings }); }
export const sqliteVersion = (): string => { const db = openReference(); try { return (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v; } finally { db.close(); } };
/** The message with which SQLite refuses it, or null. */
export const refusal = (run: () => unknown): string | null => { try { run(); return null; } catch (error) { return error instanceof Error ? error.message : String(error); } };

type Shape = Map<string, string>;
/** One line for each fact of a schema: a table, column, key, index, view or trigger. */
function shapeOf(db: DatabaseSync): Shape {
  const out: Shape = new Map();
  const all = <T>(sql: string): T[] => db.prepare(sql).all() as T[];
  // A virtual table keeps its data in tables of its own, which no file declares.
  const shadows = new Set(all<{ name: string }>("SELECT name FROM pragma_table_list WHERE type = 'shadow'").map((item) => item.name));
  for (const item of all<{ type: string; name: string; tbl: string }>("SELECT type, name, tbl_name AS tbl FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")) {
    if (shadows.has(item.name)) continue;
    const name = item.name.toLowerCase();
    if (item.type === 'trigger') out.set(`trigger ${name}`, item.tbl.toLowerCase());
    if (item.type === 'view') out.set(`view ${name}`, '');
    if (item.type !== 'table') continue;
    out.set(`table ${name}`, '');
    for (const one of all<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }>(`PRAGMA table_xinfo(${quote(item.name)})`)) {
      const at = `${name}.${one.name.toLowerCase()}`;
      out.set(`column ${at}`, '');
      out.set(`type ${at}`, plain(one.type));
      out.set(`not-null ${at}`, String(one.notnull === 1));
      out.set(`primary-key ${at}`, String(one.pk > 0));
      out.set(`default ${at}`, String(one.dflt_value !== null && one.dflt_value.toUpperCase() !== 'NULL'));
      out.set(`generated ${at}`, String(one.hidden > 1));
    }
    const keys = new Map<number, { to: string; pairs: [string, string | null][]; actions: string }>();
    for (const one of all<{ id: number; table: string; from: string; to: string | null; on_update: string; on_delete: string }>(`PRAGMA foreign_key_list(${quote(item.name)})`)) {
      const key = keys.get(one.id) ?? { to: one.table.toLowerCase(), pairs: [], actions: `${one.on_delete}/${one.on_update}` };
      key.pairs.push([one.from.toLowerCase(), one.to?.toLowerCase() ?? null]);
      keys.set(one.id, key);
    }
    for (const key of keys.values()) out.set(`foreign-key ${name}(${key.pairs.map(([from]) => from).join(',')}) ${key.to}(${key.pairs[0]![1] === null ? '' : key.pairs.map(([, to]) => to).join(',')})`, key.actions);
    for (const one of all<{ name: string; unique: number; origin: string; partial: number }>(`PRAGMA index_list(${quote(item.name)})`)) {
      const parts = all<{ cid: number; name: string | null; key: number }>(`PRAGMA index_xinfo(${quote(one.name)})`).filter((part) => part.key === 1).map((part) => (part.cid === -2 ? '<expression>' : part.name?.toLowerCase() ?? 'rowid'));
      if (one.origin === 'c') out.set(`index ${one.name.toLowerCase()}`, `${name}(${parts.join(',')})${one.unique ? ' unique' : ''}${one.partial ? ' partial' : ''}`);
      else out.set(`unique ${name}(${parts.sort().join(',')})`, '');
    }
  }
  return out;
}

/** The same lines from the replay. */
function shapeHere(schema: Schema): Shape {
  const out: Shape = new Map();
  for (const table of schema.tables.values()) {
    const { name } = table;
    out.set(`table ${name}`, '');
    if (table.opaque) continue;
    for (const one of table.columns.values()) {
      const at = `${name}.${one.name}`;
      out.set(`column ${at}`, '');
      out.set(`type ${at}`, plain(one.type));
      out.set(`not-null ${at}`, String(one.notNull));
      out.set(`primary-key ${at}`, String(one.primaryKey));
      out.set(`default ${at}`, String(one.hasDefault));
      out.set(`generated ${at}`, String(one.generated));
    }
    for (const key of table.foreign) out.set(`foreign-key ${name}(${key.columns.join(',')}) ${key.to}(${key.keys?.join(',') ?? ''})`, `${key.onDelete}/${key.onUpdate}`);
    // `INTEGER PRIMARY KEY` is the row number and has no index of its own.
    for (const key of table.unique) if (!(key.columns.length === 1 && table.columns.get(key.columns[0]!)?.rowid)) out.set(`unique ${name}(${[...key.columns].sort().join(',')})`, '');
  }
  for (const item of schema.attached.values()) {
    if (item.kind === 'index') out.set(`index ${item.name}`, `${item.table}(${item.columns.join(',')})${item.unique ? ' unique' : ''}${item.partial ? ' partial' : ''}`);
    else out.set(`${item.kind} ${item.name}`, item.kind === 'trigger' ? item.table ?? '' : '');
  }
  return out;
}

/** The table a line is about, so that a table whose state is not certain is not counted as an answer. */
const tableOf = (line: string, value: string): string => (/^index /.test(line) ? value : line.slice(line.indexOf(' ') + 1)).split(/[.( ]/)[0]!;

export interface SchemaComparison { /** One outcome for each fact that either of them has. */ facts: Outcome[]; /** One for each file: does it apply? */ files: Outcome[] }
/** Runs the files and compares what is there after them. The caller closes the database. */
export function compareSchema(rule: DatabaseRule, files: readonly SqlFile[], db: DatabaseSync): SchemaComparison & { schema: Schema; /** The files that ran, up to one that is refused. */ ran: string[] } {
  let { schema, files: order } = replaySchema(rule, files);
  const texts = new Map(files.map((file) => [file.path, file.text]));
  const outcomes: Outcome[] = [];
  for (const [at, path] of order.entries()) {
    const real = refusal(() => db.exec(texts.get(path)!));
    // The next file starts as on a new connection.
    db.exec(`PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON; ${(db.prepare("SELECT name FROM sqlite_temp_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%'").all() as { name: string }[]).map((one) => `DROP TABLE temp.${quote(one.name)};`).join(' ')}`);
    const gaps = schema.gaps.filter((gap) => gap.origin?.path === path);
    const refused = gaps.find((gap) => gap.code === 'does-not-apply');
    // The database here has no rows, so a statement that depends on them is not decided by it.
    const unread = gaps.find((gap) => gap.code === 'unsupported-sql' || gap.code === 'may-not-apply');
    const verdict: Verdict = refused ? (real === null ? 'wrongly-definite' : 'agree') : unread ? 'explicit' : real === null ? 'agree' : 'missed';
    outcomes.push({ verdict, kind: real === null ? 'file applies' : 'file refused', detail: `${path}: SQLite: ${real ?? 'applies'}; here: ${refused?.detail ?? unread?.detail ?? 'applies'}` });
    // The runner stops at a file that is refused, so what comes after it does not count here.
    if (real !== null && at + 1 < order.length) { order = order.slice(0, at + 1); ({ schema } = replaySchema(rule, files.filter((file) => order.includes(file.path)))); break; }
  }
  const [there, here] = [shapeOf(db), shapeHere(schema)];
  const facts: Outcome[] = [];
  for (const line of [...new Set([...there.keys(), ...here.keys()])].sort()) {
    const [real, mine] = [there.get(line), here.get(line)];
    const table = tableOf(line, real ?? mine ?? '');
    const kind = line.split(' ')[0]!;
    if (real === mine) facts.push({ verdict: 'agree', kind, detail: line });
    else if (schema.uncertain.has(table) || schema.tables.get(table)?.opaque) facts.push({ verdict: 'explicit', kind, detail: `${line}: ${schema.uncertain.get(table) ?? 'not read'}` });
    else facts.push({ verdict: mine === undefined ? 'missed' : 'wrongly-definite', kind, detail: `${line}: SQLite: ${real ?? 'none'}; here: ${mine ?? 'none'}` });
  }
  return { facts, files: outcomes, schema, ran: order };
}

/** What the message is about. The words are those of SQLite. */
export function refusalKind(message: string): string {
  const kinds: [RegExp, string][] = [
    [/^no such table: /, 'table-missing'], [/^no such column: |has no column named |cannot join using column|ORDER BY term does not match/, 'column-missing'], [/generated column/, 'generated-write'], [/because it is a view/, 'view-write'], [/circularly defined/, 'view-circular'], [/same number of|term out of range|^expected \d+ columns/, 'column-count'], [/^ambiguous column name: /, 'column-ambiguous'],
    [/columns but \d+ values|values for \d+ columns/, 'insert-count'], [/ON CONFLICT clause does not match/, 'conflict-target-missing'], [/^no such index: /, 'index-missing'], [/^NOT NULL constraint failed: /, 'insert-omits-required'],
    [/syntax error|incomplete input|unrecognized token/, 'syntax'], [/no such function|wrong number of arguments/, 'function'],
  ];
  return kinds.find(([pattern]) => pattern.test(message))?.[1] ?? 'other';
}
/** The name that a refusal is about, in lower case, without its alias. */
const nameIn = (message: string): string | null => /(?:no such (?:table|column|index): |has no column named |ambiguous column name: |constraint failed: )"?([^",]+)/.exec(message)?.[1]?.split(' - ')[0]!.split('.').at(-1)!.toLowerCase() ?? null;

/**
 * SQLite's answer for one statement. `INSERT` also runs, with 1 for every value and then undone, because a required column
 * that is left out is refused only then.
 */
export function referenceOf(sql: string, db: DatabaseSync): string | null {
  let prepared: ReturnType<DatabaseSync['prepare']> | null = null;
  const real = refusal(() => { prepared = db.prepare(sql); });
  if (real !== null || !/^\s*(?:INSERT|REPLACE)\b/i.test(sql) || !prepared) return real;
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; SAVEPOINT reference;');
  try {
    // A name in a statement is bound by position as well.
    let ran = refusal(() => prepared!.run());
    if (ran && /NOT NULL/.test(ran)) {
      const values: number[] = [];
      for (let count = 1; count <= 99; count += 1) { values.push(count); const again = refusal(() => prepared!.run(...values)); if (again && /column index out of range|bind/i.test(again)) break; ran = again; }
    }
    if (!ran || !/^NOT NULL/.test(ran)) return null;
    // A column that is given a value got a null from an empty table. That says nothing about the statement.
    const listed = /\bINTO\s+[^\s(]+(?:\s+AS\s+\w+)?\s*\(([^)]*)\)/i.exec(sql)?.[1]?.split(',').map((name) => name.trim().replace(/^["'`[]|["'`\]]$/g, '').toLowerCase()) ?? [];
    return listed.includes(nameIn(ran) ?? '') ? null : ran;
  } finally { db.exec('ROLLBACK TO reference; RELEASE reference; PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON;'); }
}

/** `strict` has the same schema and refuses text in double quotes. What D1 does there is not known, so both answers count. */
export function compareStatement(sql: string, schema: Schema, db: DatabaseSync, strict: DatabaseSync = db): Outcome {
  const real = referenceOf(sql, db);
  // The option is only about text in double quotes.
  const other = strict === db || !sql.includes('"') ? real : referenceOf(sql, strict);
  const check = checkStatement(sql, schema);
  const definite = check.problems.filter((problem) => problem.certainty === 'definite');
  const say = (list: Problem[]): string => list.map((one) => `${one.kind} ${one.table ?? ''}.${one.column ?? ''}`).join(', ');
  const kind = real === null ? (other === null ? 'fits' : 'fits or not, by an option') : refusalKind(real);
  const detail = `${sql}\n    SQLite: ${real ?? 'accepts'}${other === real ? '' : ` / ${other ?? 'accepts'}`}; here: ${say(check.problems) || check.unread.join(', ') || 'fits'}`;
  const sure = definite.length > 0;
  const unsure = check.problems.length > 0 || check.partial || check.computed || check.unread.length > 0;
  if (sure) {
    if (real === null || other === null) return { verdict: 'wrongly-definite', kind, detail };
    const name = nameIn(real);
    const same = definite.some((one) => one.kind === kind || (name !== null && (one.column === name || one.table === name)));
    // SQLite names one fault. A statement can have more, and any of them is enough.
    return { verdict: 'agree', kind: same ? kind : `${kind}, for another reason`, detail };
  }
  if (unsure) return { verdict: 'explicit', kind, detail };
  return { verdict: real === null && other === null ? 'agree' : 'missed', kind, detail };
}

/** Counts by kind and verdict, in a fixed order. */
export function countOutcomes(list: readonly Outcome[]): Record<Verdict, number> & { kinds: Record<string, Partial<Record<Verdict, number>>> } {
  const kinds: Record<string, Partial<Record<Verdict, number>>> = {};
  for (const one of list) { const kind = kinds[one.kind] ??= {}; kind[one.verdict] = (kind[one.verdict] ?? 0) + 1; }
  const of = (verdict: Verdict): number => list.filter((one) => one.verdict === verdict).length;
  return { agree: of('agree'), 'wrongly-definite': of('wrongly-definite'), missed: of('missed'), explicit: of('explicit'), kinds: Object.fromEntries(Object.entries(kinds).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

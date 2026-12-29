/** What is different between two schemas of one database, each with the statement that made the difference. */
import { affinity, type Attached, type Column, type Origin, type Schema, type Table } from './history.ts';

export type SchemaChangeKind =
  | 'table-added' | 'table-dropped' | 'table-renamed'
  | 'column-added' | 'column-dropped' | 'column-renamed' | 'type-changed' | 'not-null-added' | 'not-null-removed' | 'default-removed'
  | 'foreign-key-added' | 'foreign-key-dropped' | 'foreign-key-changed'
  | 'unique-added' | 'unique-dropped' | 'index-added' | 'index-dropped' | 'trigger-added' | 'trigger-dropped' | 'trigger-changed' | 'view-added' | 'view-dropped' | 'view-changed';
export interface SchemaDifference { kind: SchemaChangeKind; table: string; /** Column, or name of the index, trigger or view. */ name: string | null; to: string | null; detail: string; /** The statement that made the difference. */ origin: Origin; /** Where it was defined before. */ was: Origin | null }

const type = (column: Column): string => column.type || 'no type';

export function diffSchemas(from: Schema, to: Schema): SchemaDifference[] {
  const out: SchemaDifference[] = [];
  const add = (kind: SchemaChangeKind, table: string, name: string | null, detail: string, origin: Origin, was: Origin | null = null, next: string | null = null): void => { out.push({ kind, table, name, to: next, detail, origin, was }); };
  /** The name a table of the base has now. Only renames that the base did not have are followed. */
  const renames = to.renames.slice(from.renames.length);
  const nowNamed = new Map<string, string>();
  for (const name of from.tables.keys()) {
    let now = name;
    let last: Origin | null = null;
    // A rebuild renames the new table to the old name, so a name that exists again is no rename.
    if (!to.tables.has(name)) for (const rename of renames) if (rename.from === now) { now = rename.to; last = rename.origin; }
    if (now !== name && to.tables.has(now) && last) { nowNamed.set(name, now); add('table-renamed', name, null, `${name} is now ${now}`, last, from.tables.get(name)!.origin, now); } else nowNamed.set(name, name);
  }
  const taken = new Set([...nowNamed.values()]);
  for (const [name, table] of from.tables) {
    const now = to.tables.get(nowNamed.get(name)!);
    if (!now) { add('table-dropped', name, null, `${name} is dropped`, to.dropped.get(name) ?? table.origin, table.origin); continue; }
    if (table.opaque || now.opaque) continue;
    const renamed = new Map([...now.columns.values()].flatMap((column) => (column.was && table.columns.has(column.was) && !now.columns.has(column.was) && !table.columns.has(column.name) ? [[column.was, column] as const] : [])));
    for (const column of table.columns.values()) {
      const next = now.columns.get(column.name) ?? renamed.get(column.name);
      if (!next) { add('column-dropped', name, column.name, `${name}.${column.name} is gone`, to.droppedColumns.get(`${now.name}.${column.name}`) ?? now.origin, column.origin); continue; }
      if (next.name !== column.name) add('column-renamed', name, column.name, `${name}.${column.name} is now ${next.name}`, next.origin, column.origin, next.name);
      if (affinity(next.type) !== affinity(column.type)) add('type-changed', name, next.name, `${name}.${next.name} was ${type(column)} and is ${type(next)}`, next.origin, column.origin);
      if (next.notNull && !column.notNull) add('not-null-added', name, next.name, `${name}.${next.name} may no longer be null`, next.origin, column.origin);
      if (!next.notNull && column.notNull) add('not-null-removed', name, next.name, `${name}.${next.name} may now be null`, next.origin, column.origin);
      if (!next.hasDefault && column.hasDefault && !next.rowid) add('default-removed', name, next.name, `${name}.${next.name} has no default any more`, next.origin, column.origin);
    }
    for (const column of now.columns.values()) if (!table.columns.has(column.name) && ![...renamed.values()].includes(column)) add('column-added', name, column.name, `${name}.${column.name} ${type(column)}${column.notNull && !column.hasDefault ? ' is new and required' : ' is new'}`, column.origin);
    const back = new Map([...renamed].map(([was, column]) => [column.name, was]));
    const keyOf = (columns: string[], partial: boolean): string => `${columns.map((column) => back.get(column) ?? column).sort().join(',')}${partial ? '?' : ''}`;
    const uniques = (schema: Schema, name_: string) => [...(schema.tables.get(name_)?.unique ?? []).map((key) => ({ columns: key.columns, partial: key.partial, origin: key.origin })), ...[...schema.attached.values()].filter((item) => item.kind === 'index' && item.unique && item.table === name_)];
    const [old, fresh] = [uniques(from, name), uniques(to, now.name)];
    for (const key of fresh) if (!old.some((other) => keyOf(other.columns, other.partial) === keyOf(key.columns, key.partial))) add('unique-added', name, key.columns.join(', '), `${now.name} allows one row for each ${key.columns.join(', ')}${key.partial ? ', for some rows' : ''}`, key.origin);
    for (const key of old) if (!fresh.some((other) => keyOf(other.columns, other.partial) === keyOf(key.columns, key.partial))) add('unique-dropped', name, key.columns.join(', '), `${name} no longer has a unique key on ${key.columns.join(', ')}`, ('name' in key && to.dropped.get(`index:${key.name}`)) || (now.origin.path === table.origin.path && now.origin.at.start === table.origin.at.start ? key.origin : now.origin), key.origin);
    // The parent's name in the base, so that a renamed parent is no change of the key.
    const wasNamed = new Map([...nowNamed].map(([before, after]) => [after, before]));
    const owner = (key: Table['foreign'][number]): string => key.columns.map((one) => back.get(one) ?? one).join(', ');
    const primary = (schema: Schema, key: Table['foreign'][number]): string => (key.keys ?? [...(schema.tables.get(key.to)?.columns.values() ?? [])].filter((one) => one.primaryKey).map((one) => one.name)).join(', ') || 'its key';
    const says = (schema: Schema, key: Table['foreign'][number]): string => `${key.to} (${primary(schema, key)})${key.onDelete === 'NO ACTION' ? '' : ` ON DELETE ${key.onDelete}`}${key.onUpdate === 'NO ACTION' ? '' : ` ON UPDATE ${key.onUpdate}`}`;
    const parentWas = (key: Table['foreign'][number]): string => wasNamed.get(key.to) ?? key.to;
    for (const key of now.foreign) {
      const old = table.foreign.find((other) => other.columns.join(', ') === owner(key));
      if (!old) add('foreign-key-added', name, key.columns.join(', '), `${now.name}.${key.columns.join(', ')} must now be in ${says(to, key)}`, key.origin, null, key.to);
      else if (old.to !== parentWas(key) || old.onDelete !== key.onDelete || old.onUpdate !== key.onUpdate || (old.to === key.to && primary(from, old) !== primary(to, key) && !to.tables.get(key.to)?.columns.get(primary(to, key))?.was)) add('foreign-key-changed', name, key.columns.join(', '), `${now.name}.${key.columns.join(', ')} pointed to ${says(from, old)} and points to ${says(to, key)}`, key.origin, old.origin, key.to);
    }
    for (const key of table.foreign) if (!now.foreign.some((other) => owner(other) === key.columns.join(', '))) add('foreign-key-dropped', name, key.columns.join(', '), `${name}.${key.columns.join(', ')} no longer points to ${says(from, key)}`, now.origin, key.origin, key.to);
  }
  for (const [name, table] of to.tables) if (!taken.has(name) || (!from.tables.has(name) && ![...nowNamed.values()].includes(name))) add('table-added', name, null, `${name} is new`, table.origin);
  const same = (a: Attached, b: Attached): boolean => a.body === b.body && a.columns.join() === b.columns.join() && a.table === b.table && a.unique === b.unique && a.partial === b.partial;
  /** The same text, into which a rename was written. */
  const followed = (a: Attached, b: Attached): boolean => b.renamed.length > a.renamed.length && b.origin.path === a.origin.path && b.origin.at.start === a.origin.at.start;
  for (const [key, item] of from.attached) {
    if (item.kind === 'index' && item.unique) continue;
    const now = to.attached.get(key);
    const table = item.table ?? item.name;
    if (!now) add(`${item.kind}-dropped`, table, item.name, `${item.kind} ${item.name} is gone`, to.dropped.get(key) ?? (item.table ? to.dropped.get(item.table) : undefined) ?? to.tables.get(table)?.origin ?? item.origin, item.origin);
    else if (item.kind !== 'index' && !same(item, now) && !followed(item, now)) add(`${item.kind}-changed`, table, item.name, `${item.kind} ${item.name} does something else`, now.origin, item.origin);
  }
  for (const [key, item] of to.attached) if (!from.attached.has(key) && !(item.kind === 'index' && item.unique)) add(`${item.kind}-added`, item.table ?? item.name, item.name, `${item.kind} ${item.name} is new`, item.origin);
  return out.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : (a.name ?? '') < (b.name ?? '') ? -1 : 1));
}

/**
 * Column drops that nobody asked for, to measure how far a change can be followed. The choice is by a hash of the names, so
 * everybody draws the same ones, and nobody can pick those that go well.
 */
import { AxalError, digestOf } from '#shared';
import type { Schema } from '../../graph/index.ts';

export interface Drop { table: string; column: string }
/** Columns that SQLite would let go: no key, index, view or trigger names them, and one other column stays. */
export function dropSample(schema: Schema, size: number): Drop[] {
  if (!Number.isSafeInteger(size) || size < 1 || size > 1_000) throw new AxalError('INVALID_INPUT', 'the size of the sample must be from 1 to 1000');
  const held = new Set<string>();
  for (const table of schema.tables.values()) {
    for (const key of [...table.unique, ...table.foreign]) for (const name of key.columns) held.add(`${table.name}.${name}`);
  }
  const attached = [...schema.attached.values()];
  const named = (table: string, column: string): boolean => attached.some((item) => (item.table === table && item.columns.includes(column)) || (item.body !== '' && new RegExp(`\\b${column}\\b`, 'i').test(item.body)));
  const all = [...schema.tables.values()].filter((table) => !table.opaque && !schema.uncertain.has(table.name) && table.columns.size > 2).flatMap((table) => [...table.columns.values()].filter((column) => !held.has(`${table.name}.${column.name}`)).map((column) => ({ table: table.name, column: column.name, key: digestOf(['drop', table.name, column.name]) })));
  const out: Drop[] = [];
  const used = new Set<string>();
  // One column for each table, so that a wide table does not fill the sample.
  for (const { table, column } of all.sort((a, b) => (a.key < b.key ? -1 : 1))) if (out.length < size && !used.has(table) && !named(table, column)) { used.add(table); out.push({ table, column }); }
  return out;
}
export const dropSql = (drops: readonly Drop[]): string => drops.map(({ table, column }) => `ALTER TABLE ${table} DROP COLUMN ${column};\n`).join('');

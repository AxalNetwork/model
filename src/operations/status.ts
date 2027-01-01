import { existsSync } from 'node:fs';
import { AxalError, inspectDatabase, openDatabase, recordSchema, type Clock, type Database, type SchemaState } from '#shared';
import { inspectPlanner, plannerSchema } from '../planner/index.ts';
import { supportedNode, versionParts } from '../../scripts/runtime-policy.ts';

export type CheckCode =
  | 'OK' | 'NODE_UNSUPPORTED' | 'STATE_MISSING' | 'STORAGE_UNREADABLE' | 'STORAGE_BUSY' | 'STORAGE_CORRUPT'
  | 'MIGRATION_REQUIRED' | 'SCHEMA_NEWER' | 'SCHEMA_CHANGED' | 'HALTED' | 'PLANS_UNKNOWN';
export type Check = { name: 'node' | 'state' | 'schema' | 'halt' | 'plans'; state: 'ok' | 'attention' | 'failed'; code: CheckCode; detail: string };

/** Opens existing state only. A missing file is a finding, not a reason to create an empty one. */
export function openState(path: string, clock: Clock): Database {
  exists(path);
  return openDatabase(path, { clock });
}
/** Reads existing state and changes nothing. For every command that only looks. */
export function readState<T>(path: string, clock: Clock, read: (db: Database) => T): T {
  exists(path);
  return inspectDatabase(path, { clock }, read);
}
const exists = (path: string): void => { if (!existsSync(path)) throw new AxalError('STATE_MISSING', 'there is no state here'); };

/** The operator commands need the tables of the planner and of the records. The one that is furthest off decides. */
export function stateSchema(db: Database): SchemaState {
  const found = [plannerSchema(db), recordSchema(db)];
  return (['changed', 'newer', 'pending'] as const).find((s) => found.includes(s)) ?? (found.every((s) => s === found[0]) ? found[0]! : 'pending');
}
const SCHEMA: Record<Exclude<SchemaState, 'current'>, [CheckCode, string]> = {
  missing: ['MIGRATION_REQUIRED', 'the file has no tables yet. Run `init`'],
  pending: ['MIGRATION_REQUIRED', 'made by an older version. Make a backup, then run `upgrade`'],
  newer: ['SCHEMA_NEWER', 'made by a newer version. Use that version, or restore an older backup'],
  changed: ['SCHEMA_CHANGED', 'the tables do not match this code. Do not use or upgrade this file'],
};

/** What an operator needs to see first. Reads one moment of the state and changes nothing, also not an old schema. */
export function status(path: string, on: { clock: Clock; nodeVersion: string }): Check[] {
  const supported = supportedNode(on.nodeVersion);
  const node: Check = { name: 'node', state: supported ? 'ok' : 'failed', code: supported ? 'OK' : 'NODE_UNSUPPORTED', detail: versionParts(on.nodeVersion) ? on.nodeVersion : 'version unknown' };
  try { return [node, ...readState(path, on.clock, look)]; } catch (error) {
    const known = error instanceof AxalError && ['STATE_MISSING', 'STORAGE_BUSY', 'STORAGE_UNREADABLE'].includes(error.code) ? error : null;
    return [node, { name: 'state', state: 'failed', code: (known?.code ?? 'STORAGE_CORRUPT') as CheckCode, detail: known?.message ?? 'the state is damaged' }];
  }
}
function look(db: Database): Check[] {
  if (db.integrityProblems().length) return [{ name: 'state', state: 'failed', code: 'STORAGE_CORRUPT', detail: 'the integrity check failed' }];
  const intact: Check = { name: 'state', state: 'ok', code: 'OK', detail: 'integrity check passed' };
  const schema = stateSchema(db);
  if (schema !== 'current') {
    const checks: Check[] = [intact, { name: 'schema', state: 'failed', code: SCHEMA[schema][0], detail: SCHEMA[schema][1] }];
    const planner = plannerSchema(db);
    const halt = schema === 'pending' && (planner === 'pending' || planner === 'current') ? inspectPlanner(db, false).haltId : null;
    if (halt) checks.push({ name: 'halt', state: 'attention', code: 'HALTED', detail: halt });
    return checks;
  }
  const { haltId, plans } = inspectPlanner(db);
  const count = (s: string): number => plans.filter((p) => p.state === s).length, unknown = count('unknown');
  return [intact,
    { name: 'halt', state: haltId ? 'attention' : 'ok', code: haltId ? 'HALTED' : 'OK', detail: haltId ?? 'not halted' },
    { name: 'plans', state: unknown ? 'attention' : 'ok', code: unknown ? 'PLANS_UNKNOWN' : 'OK', detail: `${plans.length} plans, ${count('running')} running, ${unknown} need reconciliation` }];
}

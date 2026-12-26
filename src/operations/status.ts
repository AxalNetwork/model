import { existsSync } from 'node:fs';
import { AxalError, openDatabase, type Clock, type Database } from '#shared';
import { operatorEngine } from './engine.ts';

export type Check = { name: string; state: 'ok' | 'attention' | 'failed'; detail: string };

/** Opens existing state only. A missing file is a finding, not a reason to create an empty one. */
export function openState(path: string, clock: Clock, readOnly = false): Database {
  if (!existsSync(path)) throw new AxalError('STATE_MISSING', 'there is no state here');
  return openDatabase(path, { clock, readOnly });
}

/** What an operator needs to see first. Changes nothing except pending database migrations. */
export function status(path: string, on: { clock: Clock; project: string; policyVersion: string; nodeVersion: string }): Check[] {
  const checks: Check[] = [];
  const add = (name: string, state: Check['state'], detail: string): void => { checks.push({ name, state, detail }); };
  const major = Number(on.nodeVersion.replace(/^v/, '').split('.')[0]);
  add('node', major >= 22 && major < 25 ? 'ok' : 'failed', on.nodeVersion);
  let db: Database;
  try { db = openState(path, on.clock); } catch (error) { add('state', 'failed', error instanceof AxalError ? error.code : 'UNREADABLE'); return checks; }
  try {
    const problems = db.integrityProblems();
    add('state', problems.length ? 'failed' : 'ok', problems.length ? 'STORAGE_CORRUPT' : 'integrity check passed');
    if (problems.length) return checks;
    const engine = operatorEngine(db, { ...on, actorId: 'human:operator' });
    add('halt', engine.haltId() ? 'attention' : 'ok', engine.haltId() ?? 'not halted');
    const states = engine.planIds().map((id) => engine.planState(id));
    const count = (s: string): number => states.filter((x) => x === s).length;
    add('plans', count('unknown') ? 'attention' : 'ok', `${states.length} plans, ${count('running')} running, ${count('unknown')} need reconciliation`);
  } catch (error) { add('state', 'failed', error instanceof AxalError ? error.code : 'UNREADABLE'); } finally { db.close(); }
  return checks;
}

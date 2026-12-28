import { AxalError, nowUtc, type Clock, type Database, type Migration } from '#shared';
import { thisMachine, type Machine } from '../../inference/index.ts';
import type { Purpose } from './config.ts';

const MIGRATIONS: readonly Migration[] = [{ id: 1, name: 'first_runs', sql: `
CREATE TABLE first_runs (
  task_id TEXT PRIMARY KEY, purpose TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('running', 'ended')), started_at TEXT NOT NULL,
  boot TEXT NOT NULL, space TEXT NOT NULL, pid INTEGER NOT NULL, process_start TEXT, receipt TEXT, CHECK ((state = 'ended') = (receipt IS NOT NULL))
) STRICT;` }];
export type RunRow = { taskId: string; purpose: Purpose; plan: unknown; state: 'running' | 'ended'; startedAt: string; /** Of a running one. `unknown` counts as running. */ owner: 'running' | 'gone' | 'unknown'; receipt: string | null };

/** Each approval starts one run. What was begun is written down before the runtime starts, so a crash cannot hide it. */
export class RunJournal {
  readonly #db: Database; readonly #clock: Clock; readonly #machine: Machine;
  constructor(db: Database, clock: Clock, machine: Machine = thisMachine()) { this.#db = db; this.#clock = clock; this.#machine = machine; db.migrate('first_run', MIGRATIONS); }
  begin(taskId: string, purpose: Purpose, plan: unknown): void {
    this.#db.transaction(() => {
      const open = this.all().find((r) => r.state === 'running');
      if (open) throw new AxalError(open.owner === 'gone' ? 'RUN_INTERRUPTED' : 'RUN_ACTIVE', open.owner === 'gone' ? 'an earlier run ended without a receipt. Use `recover` first' : 'another run is active');
      if (this.get(taskId)) throw new AxalError('APPROVAL_SPENT', 'this approval already started a run. Another one needs a new approval');
      const m = this.#machine;
      this.#db.run("INSERT INTO first_runs VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, NULL)", [taskId, purpose, JSON.stringify(plan), nowUtc(this.#clock), m.boot, m.space, m.pid, m.started(m.pid)]);
    });
  }
  end(taskId: string, receiptDigest: string): void { if (this.#db.run("UPDATE first_runs SET state = 'ended', receipt = ? WHERE task_id = ? AND state = 'running'", [receiptDigest, taskId]).changes !== 1) throw new AxalError('RUN_ENDED', 'this run has its receipt already'); }
  get(taskId: string): RunRow | null { return this.all().find((r) => r.taskId === taskId) ?? null; }
  all(): RunRow[] {
    return this.#db.all('SELECT * FROM first_runs ORDER BY started_at, task_id').map((r) => ({ taskId: String(r['task_id']), purpose: r['purpose'] as Purpose, plan: JSON.parse(String(r['plan'])) as unknown, state: r['state'] as RunRow['state'], startedAt: String(r['started_at']), owner: this.#owner(r), receipt: r['receipt'] === null ? null : String(r['receipt']) }));
  }
  #owner(r: Record<string, unknown>): RunRow['owner'] {
    const m = this.#machine, pid = Number(r['pid']);
    if (r['boot'] !== m.boot) return 'gone';
    if (r['space'] !== m.space) return 'unknown';
    const alive = m.alive(pid);
    if (alive !== true) return alive === false ? 'gone' : 'unknown';
    const now = m.started(pid);
    return now === null || r['process_start'] === null ? 'unknown' : now === r['process_start'] ? 'running' : 'gone';
  }
}

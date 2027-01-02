/** Child process for the race and crash tests. argv: database, mode, name. */
import { ManualClock, openDatabase } from '#shared';
import { POLICY, PROJECT, T1 } from '#test-support/records';
import { BudgetLedger } from '../index.ts';
import { requestOf, settlement, taskOf } from './support.ts';

const clock = new ManualClock(T1);
const [path, mode, name] = process.argv.slice(2) as [string, string, string];
const ledger = new BudgetLedger(openDatabase(path, { clock }), { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
const shared = taskOf('shared', { maxCostMicros: 5550 });
/** A name that starts with child works on a child of the shared task. */
const t = name.startsWith('child') ? taskOf(name, { parent: shared.id, maxCostMicros: 2220, maxOutputTokens: 4000, maxInputTokens: 10_000, maxWallMs: 100_000 }) : shared;
const attempt = (work: () => unknown): string => { try { work(); return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

process.stdout.write('ready\n');
process.stdin.once('data', () => {
  if (mode === 'race') {
    const out: string[] = [];
    for (let i = 0; i < 4; i += 1) out.push(attempt(() => ledger.start(ledger.reserve(requestOf(t, { idempotencyKey: `op:${name}:000${i}` })).reservation.id)));
    console.log(JSON.stringify(out));
  } else if (mode === 'programme') {
    console.log(JSON.stringify([attempt(() => ledger.hold({ taskId: taskOf(name).id, key: name, currency: 'USD', micros: 60 }))]));
  } else if (mode === 'same') {
    console.log(JSON.stringify([attempt(() => ledger.start(ledger.reserve(requestOf(t)).reservation.id))]));
  } else if (mode === 'settle') {
    console.log(JSON.stringify([ledger.settle(name, settlement()).status]));
  } else if (mode === 'crash') {
    ledger.start(ledger.reserve(requestOf(t)).reservation.id);
    process.kill(process.pid, 'SIGKILL');
  }
  process.stdin.destroy();
});

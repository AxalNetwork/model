import { pathToFileURL } from 'node:url';
import { AxalError, digestOf, ManualClock, openDatabase } from '#shared';
import { BudgetLedger, percentiles } from '../../src/ledger/index.ts';
import { openBenchBudget } from './budget.ts';

const START = '2026-12-24T13:00:00.000Z', POLICY = 'policy-simulated-ledger';

/** Wall-clock CPU/SQLite overhead on synthetic reservations. Uses no models and measures no hardware capacity. */
export function programmeReplay(count: number, capped: boolean) {
  if (!Number.isInteger(count) || count < 10 || count > 1000) throw new AxalError('CONFIG_INVALID', 'choose between 10 and 1000 synthetic roots');
  const clock = new ManualClock(START), db = openDatabase(':memory:', { clock });
  try {
    const ledger = new BudgetLedger(db, { project: 'studioos-engineering', policyVersion: POLICY, clock, isAuthentic: () => true });
    const rateCard = { id: 'synthetic-replay', version: 1 };
    ledger.addRateCard({ ...rateCard, currency: 'USD', validFrom: START, validUntil: '2027-01-01T00:00:00.000Z', maxInputTokens: null, source: 'synthetic', evidenceDigest: digestOf('fixture'), rates: { hardware_ms: { micros: 1, per: 1 } } });
    if (capped) ledger.configureProgramme({ revision: 1, currency: 'USD', policyVersion: POLICY, maxMicros: 10 * count, startsAt: START, endsAt: '2027-01-01T00:00:00.000Z' });
    const roots = Array.from({ length: count }, (_, i) => openBenchBudget(ledger, clock, { name: `root-${i}`, maxCostMicros: 100, approver: 'human:simulated-owner', policyVersion: POLICY, sourceSha: '0'.repeat(40) }));
    const began = performance.now();
    const admittedUs = roots.map((taskId) => {
      const at = performance.now();
      const { reservation } = ledger.reserve({ taskId, operation: 'benchmark.ledger', idempotencyKey: `replay:${taskId}`, attempt: 1, inputDigest: digestOf('fixture'), model: null, payer: 'imputed', rateCard, ceiling: { hardware_ms: 10 }, wallMs: 10 });
      ledger.start(reservation.id);
      const admitted = Math.round((performance.now() - at) * 1000);
      ledger.settle(reservation.id, { usage: { hardware_ms: 10 }, wallMs: 10, outcome: 'succeeded', evidenceDigest: digestOf(taskId) });
      return admitted;
    });
    const wallMs = performance.now() - began;
    const attempts = ledger.attempts(), billedMicros = attempts.reduce((a, r) => a + (r.billedMicros ?? 0), 0);
    if (attempts.length !== count || billedMicros !== count * 10 || attempts.some((r) => r.state !== 'settled')) throw new AxalError('LEDGER_TAMPERED', 'the synthetic replay did not settle every root once');
    return { origin: 'synthetic-accounting', capped, roots: count, attempts: attempts.length, billedMicros, reserveAndStartUs: percentiles(admittedUs), operationsPerSecond: Math.round(count * 1000 / wallMs), wallMs: Math.round(wallMs), head: ledger.verify().head };
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const count = Number(process.argv[2] ?? '200');
    console.log(JSON.stringify([programmeReplay(count, false), programmeReplay(count, true)], null, 2));
  } catch (error) { console.error(error instanceof Error ? error.message : 'synthetic ledger replay failed'); process.exitCode = 1; }
}

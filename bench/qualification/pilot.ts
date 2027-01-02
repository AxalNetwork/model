import { pathToFileURL } from 'node:url';
import { AxalError, deriveId, digestOf, linkTo, ManualClock, nowUtc, openDatabase, seal, type OperationReceipt } from '#shared';
import { BudgetLedger, percentiles, sum, unitEconomics, type Ceiling, type CohortTask, type Usage } from '../../src/ledger/index.ts';
import { openBenchAccount } from '../models/budget.ts';

const PROJECT = 'studioos-engineering', POLICY = 'policy-synthetic-pilot', SOURCE = '0'.repeat(40);
const START = '2026-12-24T13:00:00.000Z';
const MODES = ['deterministic', 'assisted', 'manual'] as const;
export type PilotMode = (typeof MODES)[number];
const PLAN = {
  schemaVersion: 'axal.synthetic-pilot-plan/1',
  deliverable: 'Compare two pinned fictional engineering workflows and cite their relevant steps',
  rubric: { maxCorrections: 1, criticalErrorsAllowed: 0, unsupportedCitationsAllowed: 0 },
  cases: Array.from({ length: 180 }, (_, i) => ({ id: i + 1, complexity: i % 3 + 1, sources: [digestOf(['workflow-a', i]), digestOf(['workflow-b', i])] })),
  volumes: [30, 100, 300], amortizationMonths: 36,
  // Deliberately arbitrary fixture values in micro-units for testing the aggregation.
  fixtureCosts: { setup: 36_000_000, monthlySupport: 400_000, monthlyCapacity: 900_000, monthlyWorkUnits: 400 },
} as const;
const pilotPlan = { ...PLAN, digest: digestOf(PLAN) };
export type PilotScenario = 'closed' | 'missing-energy' | 'critical-error';

type Stages = { preparation: number; wait: number; execution: number; verification: number; correction: number; reviewWait: number; reviewActive: number; delivery: number };
const budgets: Record<PilotMode, { execution: number; review: number }> = { deterministic: { execution: 900, review: 22_000 }, assisted: { execution: 4500, review: 16_000 }, manual: { execution: 0, review: 36_000 } };

/** A sealed synthetic review describes a fixture verdict. It cannot confer release authority. */
function verdict(taskId: string, subject: { id: string; digest: ReturnType<typeof digestOf> }, receipt: OperationReceipt, accepted: boolean, at: string) {
  return seal<'Review'>({
    kind: 'Review', id: deriveId('rev', taskId), taskId, project: PROJECT, sourceSha: SOURCE, policyVersion: POLICY, createdAt: at,
    actor: { type: 'human', id: 'human:simulated-reviewer', profile: null }, authorId: 'agent:benchmark', links: [],
    subject: { rel: 'subject', kind: 'Artifact', ...subject }, checks: [{ name: 'Fictional workflow comparison rubric', status: accepted ? 'passed' : 'failed', receipt: linkTo('receipt', receipt) }],
    verdict: accepted ? 'accepted' : 'rejected', findings: [], limitations: ['Scripted fixture verdict'],
  });
}

export function rehearsePilot(mode: PilotMode, scenario: PilotScenario = 'closed', caseCount = PLAN.cases.length) {
  if (!MODES.includes(mode) || !['closed', 'missing-energy', 'critical-error'].includes(scenario) || !Number.isInteger(caseCount) || caseCount < 1 || caseCount > PLAN.cases.length) throw new AxalError('CONFIG_INVALID', 'unknown synthetic pilot configuration');
  const clock = new ManualClock(START), db = openDatabase(':memory:', { clock });
  try {
    const ledger = new BudgetLedger(db, { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
    const rateCard = { id: 'synthetic-pilot', version: 1 };
    ledger.addRateCard({ ...rateCard, currency: 'USD', validFrom: START, validUntil: '2027-01-02T00:00:00.000Z', maxInputTokens: null, source: 'Arbitrary fixture units', evidenceDigest: pilotPlan.digest, rates: {
      hardware_ms: { micros: 1, per: 10 }, input_tokens: { micros: 1, per: 1 }, review_ms: { micros: 2, per: 1 }, energy_mwh: { micros: 1, per: 1 },
    } });
    const tasks: CohortTask[] = [], stages: Stages[] = [];
    let firstPass = 0, corrections = 0, unsupportedCitations = 0, checkedCitations = 0, overrides = 0, criticalErrors = 0;
    for (const c of PLAN.cases.slice(0, caseCount)) {
      const { task, decision } = openBenchAccount(ledger, clock, { name: `pilot:${mode}:${c.id}`, maxCostMicros: 1_000_000, approver: 'human:simulated-owner', policyVersion: POLICY, sourceSha: SOURCE, maxAttempts: 2 });
      const taskId = task.id;
      const spend = (operation: string, attempt: number, ceiling: Ceiling, actual: Usage, wallMs: number, outcome: 'succeeded' | 'failed') => {
        const r = ledger.reserve({ taskId, operation, attempt, idempotencyKey: `pilot:${operation}:${c.id}`, inputDigest: digestOf(c), model: operation === 'pilot.inference' ? 'synthetic-assistant' : null, payer: 'imputed', rateCard, ceiling, wallMs }).reservation;
        ledger.start(r.id);
        clock.advance(wallMs);
        return ledger.settle(r.id, { usage: actual, wallMs, outcome, evidenceDigest: digestOf([mode, c.id, operation, attempt, actual, outcome]) }).reservation;
      };
      const { execution, review } = budgets[mode];
      const retried = mode === 'assisted' && c.id % 7 === 0;
      const ungraded = c.id % 19 === 0, abandoned = c.id % 23 === 0;
      const critical = scenario === 'critical-error' && c.id === 1;
      const override = c.id % 31 === 0;
      const unsupported = !abandoned && c.id % (mode === 'deterministic' ? 13 : mode === 'assisted' ? 9 : 17) === 0;
      const rejected = c.id % 11 === 3 || override || unsupported || critical;
      const outcome = abandoned ? 'abandoned' : ungraded ? 'ungraded' : rejected ? 'rejected' : 'accepted';
      const stage = {
        preparation: c.complexity * 1500, wait: mode === 'manual' ? 0 : c.complexity * 300,
        execution: execution * c.complexity * (retried ? 2 : 1), verification: c.complexity * 5000,
        correction: retried && !abandoned ? c.complexity * 1000 : 0,
        reviewWait: c.id % 29 === 0 ? 180_000 : 1000,
        reviewActive: review + c.complexity * 2000, delivery: outcome === 'accepted' ? 1000 : 0,
      };
      clock.advance(stage.preparation + stage.wait);
      if (mode === 'assisted') {
        const perAttempt = execution * c.complexity;
        const meters = { hardware_ms: perAttempt, input_tokens: c.complexity * 100 };
        if (retried) spend('pilot.inference', 1, meters, meters, perAttempt, 'failed');
        spend('pilot.inference', retried ? 2 : 1, meters, meters, perAttempt, abandoned ? 'failed' : 'succeeded');
      } else if (stage.execution) {
        const meters = { hardware_ms: stage.execution };
        spend('pilot.deterministic', 1, meters, meters, stage.execution, abandoned ? 'failed' : 'succeeded');
      }
      const verification = { hardware_ms: stage.verification, energy_mwh: c.complexity };
      const checked = spend('pilot.verify', 1, verification, scenario === 'missing-energy' && c.id === 1 ? { ...verification, energy_mwh: null } : verification, stage.verification, 'succeeded');
      clock.advance(stage.correction + stage.reviewWait);
      const reviewUnits = { review_ms: stage.reviewActive + stage.correction + (mode === 'manual' ? stage.preparation : 0) };
      spend('pilot.review', 1, reviewUnits, reviewUnits, stage.reviewActive, 'succeeded');
      clock.advance(stage.delivery);
      const output = { id: deriveId('art', mode, c.id), digest: digestOf([c, outcome, unsupported, critical]) };
      const receipt = seal<'OperationReceipt'>({
        kind: 'OperationReceipt', id: deriveId('rcp', checked.id), taskId, project: PROJECT, sourceSha: SOURCE, policyVersion: POLICY, createdAt: checked.finishedAt!,
        actor: { type: 'tool', id: 'tool:simulated-verifier', profile: null }, links: [], authorization: linkTo('authorized_by', decision), fence: 1,
        operation: checked.operation, idempotencyKey: checked.idempotencyKey, attempt: 1, status: 'succeeded', effect: 'none',
        startedAt: checked.startedAt!, finishedAt: checked.finishedAt!, inputDigest: digestOf(c), outputDigest: output.digest,
        exitCode: 0, cost: ledger.costOf(checked.id), error: null, evidenceState: 'observed',
      });
      const reviewRecord = outcome === 'abandoned' || outcome === 'ungraded' ? null : verdict(taskId, output, receipt, outcome === 'accepted', nowUtc(clock));
      tasks.push({ taskId, outcome, review: reviewRecord, elapsedMs: outcome === 'accepted' ? sum(Object.values(stage)) : null });
      stages.push(stage);
      if (outcome === 'accepted' && !retried) firstPass += 1;
      if (stage.correction) corrections += 1;
      if (override && outcome === 'rejected') overrides += 1;
      if (critical) criticalErrors += 1;
      if (!abandoned && !ungraded) { checkedCitations += 2; if (unsupported) unsupportedCitations += 1; }
    }
    const notApplicable = { cloud: 'offline', indexing: 'frozen fixture references', execution: 'no sandbox effects', ...(mode === 'assisted' ? {} : { model: 'no inference' }) };
    const report = unitEconomics({ project: PROJECT, currency: 'USD', tasks, attempts: ledger.attempts(), notApplicable });
    const fixed = PLAN.fixtureCosts;
    const sensitivity = PLAN.volumes.map((volume) => {
      const variableMicros = report.costPerAcceptedMicros === null ? null : Math.ceil(report.billedMicros * volume / tasks.length);
      const accepted = Math.floor(report.accepted * volume / tasks.length);
      const fixedMicros = Math.ceil(fixed.setup / PLAN.amortizationMonths) + fixed.monthlySupport + fixed.monthlyCapacity;
      return { volume, accepted, utilizationPpm: Math.ceil(volume * 1_000_000 / fixed.monthlyWorkUnits), variableMicros, fixedMicros, microsPerAccepted: variableMicros === null || accepted === 0 ? null : Math.ceil((variableMicros + fixedMicros) / accepted) };
    });
    const elapsedMs = clock.nowMs() - Date.parse(START);
    const body = {
      schemaVersion: 'axal.synthetic-pilot-result/1', origin: 'synthetic', mode, scenario, planDigest: pilotPlan.digest,
      casesDigest: digestOf(PLAN.cases.slice(0, caseCount)), report, sensitivity, elapsedMs,
      acceptedPerHour: Math.round(report.accepted * 3_600_000 / elapsedMs * 10) / 10,
      quality: { firstPassAccepted: firstPass, corrections, overrides, checkedCitations, unsupportedCitations, criticalErrors },
      stagesMs: Object.fromEntries((Object.keys(stages[0]!) as (keyof Stages)[]).map((phase) => [phase, { total: sum(stages.map((s) => s[phase])), percentiles: percentiles(stages.map((s) => s[phase])) }])),
      decision: criticalErrors > 0 || report.costPerAcceptedMicros === null ? 'hold' : 'further_measurement',
      ledger: ledger.verify(),
    };
    return { ...body, digest: digestOf(body) };
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const scenario = process.argv[2] ?? 'closed';
    if (process.argv.length > 3 || (scenario !== 'closed' && scenario !== 'missing-energy' && scenario !== 'critical-error')) throw new AxalError('CONFIG_INVALID', 'use closed, missing-energy or critical-error');
    console.log(JSON.stringify({ plan: pilotPlan, arms: MODES.map((mode) => rehearsePilot(mode, scenario)) }, null, 2));
  } catch (error) { console.error(error instanceof Error ? error.message : 'synthetic pilot failed'); process.exitCode = 1; }
}

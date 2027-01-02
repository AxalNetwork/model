import { deriveId, linkTo, nowUtc, seal, toUtc, type Clock } from '#shared';
import type { BudgetLedger } from '../../src/ledger/index.ts';
import type { BenchPlan } from './harness.ts';

/** The matrix that #6 asks for: 8k and 32k, one and two calls at once, with and without a build, three times. */
export const PLAN_ALL: Pick<BenchPlan, 'rounds' | 'contexts' | 'parallel' | 'builds' | 'bytesPerTokenTenths'> = { rounds: 3, contexts: [8192, 32_768], parallel: [1, 2], builds: [false, true], bytesPerTokenTenths: 25 };

type BenchBudgetOptions = { name: string; maxCostMicros: number; approver: string; policyVersion: string; sourceSha: string; maxAttempts?: number };

/** Opens a ledger account for one benchmark. The ledger's own check decides whether the approval counts. */
export function openBenchBudget(ledger: BudgetLedger, clock: Clock, options: BenchBudgetOptions): string {
  return openBenchAccount(ledger, clock, options).task.id;
}

/** Benchmarks that produce fixture review receipts also need the exact task and decision. */
export function openBenchAccount(ledger: BudgetLedger, clock: Clock, o: BenchBudgetOptions) {
  const id = deriveId('task', 'benchmark', o.name);
  const deadline = toUtc(clock.nowMs() + 7 * 86_400_000);
  const base = { project: 'studioos-engineering', taskId: id, sourceSha: o.sourceSha, policyVersion: o.policyVersion, createdAt: nowUtc(clock), links: [] };
  const task = seal<'Task'>({
    ...base, kind: 'Task', id, actor: { type: 'agent', id: 'agent:benchmark', profile: null }, taskType: 'benchmark', title: 'Benchmark local models', objective: 'Measure pinned local models on one machine.', parentTaskId: null, dependsOn: [], profile: 'benchmark',
    readPaths: ['bench/'], writePaths: [], preconditions: ['The weights are already on this machine.'], exclusions: ['No download.', 'No hosted call.'], acceptance: ['Every planned cell is in the report.'],
    budget: { currency: 'USD', maxCostMicros: o.maxCostMicros, maxInputTokens: 1_000_000_000, maxOutputTokens: 100_000_000, maxWallMs: 2_000_000_000, maxAttempts: o.maxAttempts ?? 1 }, deadline, riskTier: 'low', idempotencyKey: `benchmark:${id}`,
  });
  const decision = seal<'Decision'>({
    ...base, kind: 'Decision', id: deriveId('dec', id), actor: { type: 'human', id: o.approver, profile: null }, decisionType: 'budget', subject: linkTo('subject', task), requestedBy: 'agent:benchmark', outcome: 'approved',
    reasons: [{ code: 'WITHIN_SCOPE', message: 'Local benchmark.' }], actions: ['budget.reserve'], expiresAt: deadline,
  });
  ledger.open({ task, decision, maxCalls: 100_000 });
  return { task, decision };
}

/** All exact workloads with their controls and seeded defects, and the receipt that sums them up. */
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { compare, loadBudgets } from './compare.ts';
import type { BudgetFile, Measurement, Observation } from './contract.ts';
import { MUTANTS, UNCOVERED } from './financial/mutants.ts';
import { ORACLE, observeFinancial } from './financial/oracle.ts';
import { REFERENCE } from './financial/subject.ts';
import { BUNDLE_BASELINE, BUNDLE_VARIANTS, observeBundle } from './workloads/bundle.ts';
import { LOCKS, SNAPSHOT, observeDependencies } from './workloads/dependencies.ts';
import { ASKERS, BILLING, CALLERS, DIAGNOSERS, GATEWAYS, PATHS, observeCost, observeDiagnosis, observeEngine, observeGateway, observePolicy, observeRetrieval } from './workloads/engine.ts';
import { CLIENTS, READERS, observeConnector, observeMemory } from './workloads/knowledge.ts';
import { ACCESS, DB_CODE, LOADERS, LOOPS, PROMPTS, RETRIES, observeAgent, observeAuthorization, observeD1, observeFanout, observePrompt, observeQueue } from './workloads/services.ts';

export const NOW = '2026-12-24T12:00:00.000Z';
export interface Seeded { id: string; kind: 'control' | 'defect'; /** The metric that must notice a defect. */ expects: string | null; observe(): Observation | Promise<Observation> }
export interface Workload { id: string; baseline(): Observation | Promise<Observation>; variants: Seeded[] }

const workload = <T>(id: string, observe: (x: T) => Observation | Promise<Observation>, all: { baseline: T; control: T } & Record<string, T>, expects: Record<string, string>): Workload => ({
  id, baseline: () => observe(all.baseline),
  variants: [{ id: `${id}/control`, kind: 'control', expects: null, observe: () => observe(all.control) }, ...Object.entries(expects).map(([name, metric]): Seeded => {
    const code = all[name];
    if (code === undefined) throw new AxalError('NOT_FOUND', `${id} has no variant ${name}`);
    return { id: `${id}/${name}`, kind: 'defect', expects: metric, observe: () => observe(code) };
  })],
});

export const WORKLOADS: readonly Workload[] = [
  workload('bundle', observeBundle, { baseline: BUNDLE_BASELINE, ...BUNDLE_VARIANTS }, { eagerAdmin: 'bundle.critical_brotli_bytes' }),
  workload('fanout', observeFanout, LOADERS, { requestPerRow: 'fanout.requests', waterfall: 'fanout.round_trips' }),
  workload('d1', observeD1, DB_CODE, { noIndex: 'd1.full_scans', queryPerRow: 'd1.statements' }),
  workload('queue', observeQueue, RETRIES, { retriesInvalid: 'queue.attempts_when_invalid', noBackoff: 'queue.hammering', neverRetries: 'queue.lost_after_one_failure' }),
  workload('agent', observeAgent, LOOPS, { ignoresHalt: 'agent.effects_after_halt', noStepLimit: 'agent.calls_without_finish' }),
  workload('authorization', observeAuthorization, ACCESS, { acceptsExpired: 'authorization.wrongly_allowed', crossProject: 'authorization.wrongly_allowed', refusesMembers: 'authorization.wrongly_refused' }),
  workload('dependencies', (l) => observeDependencies(LOCKS.baseline, l, SNAPSHOT, NOW), LOCKS, { vulnerable: 'dependencies.serious_advisories', replaced: 'dependencies.same_version_new_content', noIntegrity: 'dependencies.without_integrity' }),
  workload('prompt', observePrompt, PROMPTS, { unescaped: 'prompt.instructions_escaped', unbounded: 'prompt.characters_for_long_input' }),
  workload('retrieval', observeRetrieval, ASKERS, { oldRights: 'retrieval.closed_sources_quoted', codeOnly: 'retrieval.questions_missed', refusesAnother: 'retrieval.questions_missed', hidesLeads: 'retrieval.questions_missed', neverAbstains: 'retrieval.answers_without_evidence' }),
  workload('diagnosis', observeDiagnosis, DIAGNOSERS, { ignoresBase: 'diagnosis.wrong_causes', ignoresGaps: 'diagnosis.guesses_without_evidence' }),
  workload('gateway', observeGateway, GATEWAYS, { anySpecialty: 'gateway.unqualified_answers', noSchema: 'gateway.invalid_answers_accepted', newKeyOnRepeat: 'gateway.runs_for_one_request' }),
  workload('policy', observePolicy, CALLERS, { remembers: 'policy.wrongly_allowed', refusesFolders: 'policy.wrongly_refused' }),
  workload('cost', observeCost, BILLING, { unknownIsZero: 'cost.unknown_booked_as_free', newKeyOnRetry: 'cost.runs_for_one_operation', spendsAnyway: 'cost.spent_over_budget' }),
  workload('memory', observeMemory, READERS, { remembers: 'memory.stale_lessons_served', oldCode: 'memory.stale_lessons_served', trustsEverybody: 'memory.stale_lessons_served', wrongPlace: 'memory.lessons_missed' }),
  workload('connector', observeConnector, CLIENTS, { hidesFailures: 'connector.failures_shown_as_empty', remembers: 'connector.answers_after_stop', wholeAccount: 'connector.outside_profile', everyTool: 'connector.tool_list_bytes', asksTwice: 'connector.provider_requests' }),
  workload('engine', observeEngine, PATHS, { sendsEverything: 'engine.bytes_sent', rereadsHistory: 'engine.statements_added_by_history' }),
  {
    id: 'financial', baseline: () => observeFinancial(REFERENCE),
    variants: [
      { id: 'financial/control', kind: 'control', expects: null, observe: () => observeFinancial({ ...REFERENCE, migrations: [...REFERENCE.migrations, 'CREATE INDEX payments_status ON payments (status)'] }) },
      ...MUTANTS.map((m): Seeded => ({ id: `financial/${m.id}`, kind: 'defect', expects: m.expects, observe: () => observeFinancial(m.code) })),
    ],
  },
];

export interface SeededResult { id: string; kind: Seeded['kind']; expects: string | null; verdict: string; broken: string[]; detected: boolean }
export interface SuiteReceipt { schemaVersion: 'axal.regression-suite/1'; environment: Sha256Digest; budgets: Sha256Digest; baseline: Observation; results: SeededResult[]; defects: { seeded: number; detected: number; critical: number; criticalBlocked: number; survived: string[] }; controls: { total: number; falsePositives: string[] }; uncovered: readonly string[]; verdict: 'pass' | 'fail'; digest: Sha256Digest }

const only = (file: BudgetFile, observation: Observation): BudgetFile => ({ ...file, budgets: file.budgets.filter((b) => b.kind === 'exact' && b.metric.split('.')[0] === Object.keys(observation)[0]!.split('.')[0]) });

export async function runSuite(environment: Sha256Digest, options: { workloads?: readonly Workload[]; budgets?: BudgetFile } = {}): Promise<SuiteReceipt> {
  const budgets = options.budgets ?? loadBudgets();
  const results: SeededResult[] = [];
  const baseline: Observation = {};
  const severity = new Map(budgets.budgets.map((b) => [b.metric, b.severity]));
  for (const w of options.workloads ?? WORKLOADS) {
    const exact = await w.baseline();
    Object.assign(baseline, exact);
    const base: Measurement = { subject: digestOf([w.id, 'baseline']), environment, exact, timed: [] };
    for (const v of w.variants) {
      const report = compare(base, { subject: digestOf(v.id), environment, exact: await v.observe(), timed: [] }, only(budgets, exact));
      const broken = report.deltas.filter((d) => d.status !== 'within_budget').map((d) => d.metric).sort();
      results.push({ id: v.id, kind: v.kind, expects: v.expects, verdict: report.verdict, broken, detected: v.expects !== null && broken.includes(v.expects) });
    }
  }
  const defects = results.filter((r) => r.kind === 'defect');
  const critical = defects.filter((r) => severity.get(r.expects!) === 'critical');
  const survived = defects.filter((r) => !r.detected).map((r) => r.id);
  const falsePositives = results.filter((r) => r.kind === 'control' && r.verdict !== 'pass').map((r) => r.id);
  const criticalBlocked = critical.filter((r) => r.verdict === 'block').length;
  const body = {
    schemaVersion: 'axal.regression-suite/1' as const, environment, budgets: digestOf(budgets), baseline, results, defects: { seeded: defects.length, detected: defects.length - survived.length, critical: critical.length, criticalBlocked, survived },
    controls: { total: results.length - defects.length, falsePositives }, uncovered: UNCOVERED, verdict: survived.length || falsePositives.length || criticalBlocked < critical.length ? 'fail' as const : 'pass' as const,
  };
  return { ...body, digest: digestOf(body) };
}

/** Which financial defects each part of the oracle catches. A defect that only one part catches makes that part essential. */
export function financialKillMatrix(checks: typeof ORACLE = ORACLE): { id: string; killed: boolean }[] {
  const clean = observeFinancial(REFERENCE, checks);
  return MUTANTS.map((m) => { const got = observeFinancial(m.code, checks); return { id: m.id, killed: (got[m.expects] ?? 0) > (clean[m.expects] ?? 0) }; });
}

/**
 * Command line of the benchmark.
 *   node bench/models/run.ts --synthetic          a dry run with scripted models
 *   node bench/models/run.ts --config run.json    real models that are already on this machine
 * The report goes to standard output. Keep the configuration out of Git: it contains local paths.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, openDatabase, systemClock, type Clock } from '#shared';
import { LlamaCppAdapter, localTransport, MlxAdapter } from '../../adapters/local/index.ts';
import type { ModelAdapter } from '../../src/inference/index.ts';
import { BudgetLedger, energyRate, hardwareRate, type RateCard } from '../../src/ledger/index.ts';
import { loadTiers, modelBytesAllowed, peakBytes, type Tiers } from '../hardware/plan.ts';
import { hostSampler } from '../hardware/sampler.ts';
import { systemExec, systemRead } from '../hardware/inventory.ts';
import { scorecard } from '../qualification/index.ts';
import { openBenchBudget, PLAN_ALL } from './budget.ts';
import { blockers, bytesOf, digestOfArtifact, entryFor, loadCatalogue, modelOf, runtimeOf, type Catalogue } from './catalogue.ts';
import { assess, runBenchmark, type BenchOptions, type Subject } from './harness.ts';
import { runRetrieval } from './retrieval.ts';
import { syntheticBench } from './synthetic.ts';
import { CASES } from './workload.ts';

const text = { type: 'string', minLength: 1, maxLength: 500 };
const closed = (required: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional } });
const int = (minimum: number, maximum: number): object => ({ type: 'integer', minimum, maximum });
const issuesOf = compileSchema(closed({
  profile: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' }, seed: text,
  approval: closed({ approver: { type: 'string', pattern: '^human:[a-z0-9-]+$' }, expiresAt: text, maxCostMicros: int(1, 1e12), artifacts: { type: 'array', minItems: 1, items: closed({ id: text, rightsDecisionId: { type: 'string', pattern: '^dec_[A-Za-z0-9]{8,}$' } }) } }),
  subjects: { type: 'array', minItems: 1, items: closed({ artifactId: text, contextTokens: int(1024, 1_048_576), parallel: int(1, 8) }, { mlx: closed({ modelDirectory: text }, { python: text }), llamaCpp: closed({ socketPath: text, weightFile: text }) }) },
}, { rounds: int(1, 100), contexts: { type: 'array', minItems: 1, items: int(1024, 1_048_576) }, builds: { type: 'array', minItems: 1, items: { type: 'boolean' } }, parallel: { type: 'array', minItems: 1, items: int(1, 8) }, caseIds: { type: 'array', minItems: 1, items: text }, callTimeoutMs: int(1000, 3_600_000), bytesPerTokenTenths: int(10, 60), build: closed({ command: { type: 'array', minItems: 1, items: text }, directory: text }), powerLog: text }));
export type RunConfig = {
  profile: string; seed: string; approval: { approver: string; expiresAt: string; maxCostMicros: number; artifacts: { id: string; rightsDecisionId: string }[] };
  subjects: { artifactId: string; contextTokens: number; parallel: number; mlx?: { modelDirectory: string; python?: string }; llamaCpp?: { socketPath: string; weightFile: string } }[];
  rounds?: number; contexts?: number[]; builds?: boolean[]; parallel?: number[]; caseIds?: string[]; callTimeoutMs?: number; bytesPerTokenTenths?: number; build?: { command: string[]; directory: string }; powerLog?: string;
};
export function parseConfig(value: unknown): RunConfig {
  const issues = issuesOf(value);
  if (issues.length) throw new AxalError('CONFIG_INVALID', `${issues[0]!.path} ${issues[0]!.message}`);
  const c = value as RunConfig;
  if (!isUtc(c.approval.expiresAt)) throw new AxalError('CONFIG_INVALID', '/approval/expiresAt must be a UTC time with milliseconds');
  return c;
}

export type Machine = { totalBytes: number | null; adapterFor: (s: RunConfig['subjects'][number]) => ModelAdapter };
/** Checks approval, rights and pins before it asks any runtime about a model. */
export async function prepare(c: RunConfig, catalogue: Catalogue, tiers: Tiers, machine: Machine, clock: Clock, signal: AbortSignal): Promise<{ subjects: Subject[]; rateCard: RateCard; modelBytes: (load: { build: boolean }) => number | null }> {
  if (nowUtc(clock) >= c.approval.expiresAt) throw new AxalError('RIGHTS_EXPIRED', 'the approval expired');
  const { purchase: p } = tiers;
  const rateCard: RateCard = {
    id: `machine-${c.profile}`, version: 1, currency: p.currency, validFrom: '2026-12-01T00:00:00.000Z', validUntil: c.approval.expiresAt, maxInputTokens: null, source: `${p.evidence} Assumes 40 hours of use each month.`, evidenceDigest: digestOf(p),
    rates: { input_tokens: { micros: 0, per: 1 }, output_tokens: { micros: 0, per: 1 }, hardware_ms: hardwareRate({ purchaseMicros: p.priceMicros, residualMicros: p.residualMicros, months: p.months, productiveHoursPerMonth: 40 }), energy_mwh: energyRate(p.microsPerKwh) },
  };
  const subjects: Subject[] = [];
  for (const s of c.subjects) {
    const artifact = catalogue.artifacts.find((a) => a.id === s.artifactId);
    if (!artifact) throw new AxalError('MODEL_INVALID', `${s.artifactId} is not in the catalogue`);
    const approved = c.approval.artifacts.find((a) => a.id === s.artifactId);
    if (!approved) throw new AxalError('RIGHTS_MISSING', `${s.artifactId} has no rights decision`);
    const stops = blockers(catalogue, artifact).filter((b) => b !== 'RIGHTS_DECISION_MISSING');
    if (stops.length) throw new AxalError('MODEL_INVALID', `${s.artifactId}: ${stops.join(', ')}`);
    if (!!s.mlx === !!s.llamaCpp || (runtimeOf(artifact) === 'mlx-lm') !== !!s.mlx) throw new AxalError('CONFIG_INVALID', `${s.artifactId} needs the settings of ${runtimeOf(artifact)} only`);
    const adapter = machine.adapterFor(s);
    const found = await adapter.describe(signal);
    if (found.weightsDigest !== digestOfArtifact(artifact)) throw new AxalError('MODEL_MISMATCH', `the local files of ${s.artifactId} are not the pinned files`);
    if (artifact.templateDigest !== null && found.templateDigest !== artifact.templateDigest) throw new AxalError('MODEL_MISMATCH', `the chat template of ${s.artifactId} is not the pinned one`);
    const licensed = { ...catalogue, models: catalogue.models.map((m) => (m.id === artifact.modelId ? { ...m, license: { ...m.license, rightsDecisionId: approved.rightsDecisionId } } : m)) };
    const entry = entryFor(licensed, { ...artifact, license: { ...artifact.license, rightsDecisionId: approved.rightsDecisionId } }, { contextTokens: s.contextTokens, maxOutputTokens: 4096, parallel: s.parallel, peakBytes: peakBytes(modelOf(catalogue, artifact), bytesOf(artifact), s, tiers.assumptions), milliwatts: p.powerMilliwatts, rateCard: { id: rateCard.id, version: 1 } });
    // The report records the version that really ran, which can differ from the one in the catalogue.
    subjects.push({ entry: { ...entry, runtime: { ...entry.runtime, version: found.runtimeVersion } }, adapter });
  }
  return { subjects, rateCard, modelBytes: ({ build }) => (machine.totalBytes === null ? null : modelBytesAllowed(machine.totalBytes, build, tiers.assumptions)) };
}

/** Repeats a real build until it is stopped, in its own process group. */
function buildLoop(b: NonNullable<RunConfig['build']>): () => () => Promise<void> {
  return () => {
    let stopped = false; let child: ReturnType<typeof spawn> | null = null;
    const done = (async () => {
      while (!stopped) {
        const c = spawn(b.command[0]!, b.command.slice(1), { cwd: b.directory, stdio: 'ignore', detached: true });
        child = c;
        await new Promise<void>((resolve) => { c.once('exit', () => resolve()); c.once('error', () => { stopped = true; resolve(); }); });
        if (!stopped) await sleep(100);
      }
    })();
    return async () => {
      stopped = true;
      // Only the process group that this function started.
      if (child?.pid !== undefined && child.exitCode === null) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* It already ended. */ } }
      await done;
    };
  };
}

async function main(args: readonly string[]): Promise<void> {
  const signal = new AbortController();
  process.once('SIGINT', () => signal.abort());
  let options: BenchOptions;
  if (args[0] === '--synthetic' && args.length === 1) { const s = syntheticBench(); options = { ...s, subjects: [...s.subjects, ...s.retrieval] }; }
  else if (args[0] === '--config' && args.length === 2) {
    const c = parseConfig(JSON.parse(readFileSync(args[1]!, 'utf8')));
    const tiers = loadTiers();
    const catalogue = loadCatalogue();
    const roleOf = (id: string): string | undefined => { const a = catalogue.artifacts.find((x) => x.id === id); return a && modelOf(catalogue, a).role; };
    const sample = hostSampler(process.platform, systemExec, systemRead, c.powerLog ?? null);
    const adapterFor: Machine['adapterFor'] = (s) => (s.mlx ? new MlxAdapter({ ...s.mlx, contextTokens: s.contextTokens }) : new LlamaCppAdapter({ transport: localTransport({ socketPath: s.llamaCpp!.socketPath }), weightFiles: [s.llamaCpp!.weightFile], mode: roleOf(s.artifactId) === 'embedding' ? 'embedding' : roleOf(s.artifactId) === 'reranker' ? 'reranking' : 'chat' }));
    const p = await prepare(c, catalogue, tiers, { totalBytes: sample().totalBytes, adapterFor }, systemClock, signal.signal);
    const ledger = new BudgetLedger(openDatabase(':memory:', { clock: systemClock }), { project: 'studioos-engineering', policyVersion: 'policy-operator', clock: systemClock, isAuthentic: (d) => d.actor.id === c.approval.approver });
    ledger.addRateCard(p.rateCard);
    options = {
      plan: { seed: c.seed, rounds: c.rounds ?? PLAN_ALL.rounds, contexts: c.contexts ?? PLAN_ALL.contexts, parallel: c.parallel ?? PLAN_ALL.parallel, builds: c.builds ?? PLAN_ALL.builds, caseIds: c.caseIds ?? CASES.map((x) => x.id), callTimeoutMs: c.callTimeoutMs ?? 900_000, bytesPerTokenTenths: c.bytesPerTokenTenths ?? PLAN_ALL.bytesPerTokenTenths },
      subjects: p.subjects, machine: { profile: c.profile, origin: 'measured' }, authorization: 'operator_statement', modelBytesAllowed: p.modelBytes, mayRun: (e) => e.license.decisionId !== null && nowUtc(systemClock) < c.approval.expiresAt,
      ledger, taskId: openBenchBudget(ledger, systemClock, { name: c.seed, maxCostMicros: c.approval.maxCostMicros, approver: c.approval.approver, policyVersion: 'policy-operator', sourceSha: '0'.repeat(40) }),
      sample, every: (work) => { const t = setInterval(work, 1000); return () => clearInterval(t); }, ...(c.build ? { startBuild: buildLoop(c.build) } : {}), clock: systemClock, monotonicMs: () => performance.now(),
    };
  } else throw new AxalError('CONFIG_INVALID', 'use --synthetic or --config <file>');
  try {
    const isRetrieval = (s: Subject): boolean => s.entry.capabilities.includes('embed') || s.entry.capabilities.includes('rerank');
    const retrieval = options.subjects.some(isRetrieval) ? await runRetrieval({ ...options, loaded: options.subjects, seed: options.plan.seed, subjects: options.subjects.filter(isRetrieval) }, signal.signal) : null;
    const report = await runBenchmark({ ...options, loaded: options.subjects, subjects: options.subjects.filter((s) => !isRetrieval(s)) }, signal.signal);
    console.log(JSON.stringify({ report, retrieval, assessment: report.summary.map((s) => ({ modelId: s.modelId, contextTokens: s.contextTokens, parallel: s.parallel, build: s.build, reasons: assess(report, s) })),
      scorecards: report.summary.map((s) => scorecard({ modelId: s.modelId, load: s, bench: report, evaluation: null, economics: null })) }, null, 2));
  } finally { for (const s of options.subjects) await s.adapter.close().catch(() => undefined); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => { console.error(error instanceof AxalError ? `${error.code}: ${error.message}` : error); process.exitCode = 1; });
}

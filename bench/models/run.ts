/**
 * Command line of the benchmark.
 *   node bench/models/run.ts --synthetic          a dry run with scripted models
 *   node bench/models/run.ts --preflight run.json what an approver would have to sign. Starts no runtime
 *   node bench/models/run.ts --config run.json    real models that are already on this machine
 * This command line has no host to verify a signature, so its reports say "operator_statement" and can
 * never qualify a model. A host program calls `openRun` with its own policy engine instead.
 * The report goes to standard output. Keep the configuration out of Git: it contains local paths.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AxalError, compileSchema, digestOf, isUtc, nowUtc, openDatabase, systemClock, type Clock, type Database, type Sha256Digest } from '#shared';
import { loadPolicy } from '../../security/index.ts';
import { LlamaCppAdapter, localTransport, MlxAdapter } from '../../adapters/local/index.ts';
import type { ModelAdapter } from '../../src/inference/index.ts';
import { BudgetLedger, energyRate, hardwareRate, rateCardDigest, type RateCard } from '../../src/ledger/index.ts';
import { loadTiers, modelBytesAllowed, peakBytes, type Tiers } from '../hardware/plan.ts';
import { hostSampler } from '../hardware/sampler.ts';
import { systemExec, systemRead } from '../hardware/inventory.ts';
import { scorecard } from '../qualification/index.ts';
import { authorizeBench, BENCH_PROJECT, BENCH_REPOSITORY, gitRevision, scopeDigest, scopeModels, scopeTask, type AuthorityOptions, type BenchScope } from './authority.ts';
import { openBenchBudget, PLAN_ALL } from './budget.ts';
import { blockers, bytesOf, digestOfArtifact, entryFor, loadCatalogue, modelOf, runtimeOf, type Artifact, type Catalogue } from './catalogue.ts';
import { assess, runBenchmark, type BenchOptions, type BenchPlan, type BenchReport, type HostSample, type Subject } from './harness.ts';
import { runRetrieval, type RetrievalReport } from './retrieval.ts';
import { benchPlanDigest } from './scope.ts';
import { syntheticBench } from './synthetic.ts';
import { CASES } from './workload.ts';

const text = { type: 'string', minLength: 1, maxLength: 500 };
const closed = (required: Record<string, object>, optional: Record<string, object> = {}): object => ({ type: 'object', additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional } });
const int = (minimum: number, maximum: number): object => ({ type: 'integer', minimum, maximum });
const issuesOf = compileSchema(closed({
  profile: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,119}$' }, seed: text,
  approval: closed({ approver: { type: 'string', pattern: '^human:[a-z0-9-]+$' }, expiresAt: text, maxCostMicros: int(1, 1e12), artifacts: { type: 'array', minItems: 1, items: closed({ id: text, rightsDecisionId: { type: 'string', pattern: '^dec_[A-Za-z0-9]{8,}$' } }, { rightsExpiresAt: text }) } }, { notBefore: text }),
  subjects: { type: 'array', minItems: 1, items: closed({ artifactId: text, contextTokens: int(1024, 1_048_576), parallel: int(1, 8) }, { runtimeVersion: text, configDigest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, mlx: closed({ modelDirectory: text }, { python: text }), llamaCpp: closed({ socketPath: text, weightFile: text }) }) },
}, { rounds: int(1, 100), contexts: { type: 'array', minItems: 1, items: int(1024, 1_048_576) }, builds: { type: 'array', minItems: 1, items: { type: 'boolean' } }, parallel: { type: 'array', minItems: 1, items: int(1, 8) }, caseIds: { type: 'array', minItems: 1, items: text }, callTimeoutMs: int(1000, 3_600_000), bytesPerTokenTenths: int(10, 60), build: closed({ command: { type: 'array', minItems: 1, items: text }, directory: text }), powerLog: text }));
export type RunConfig = {
  profile: string; seed: string; approval: { approver: string; notBefore?: string; expiresAt: string; maxCostMicros: number; artifacts: { id: string; rightsDecisionId: string; rightsExpiresAt?: string }[] };
  subjects: { artifactId: string; contextTokens: number; parallel: number; /** Needed for an approval, which covers one exact version. */ runtimeVersion?: string; /** The files next to the weights of an MLX model, as they were when it was signed. */ configDigest?: Sha256Digest; mlx?: { modelDirectory: string; python?: string }; llamaCpp?: { socketPath: string; weightFile: string } }[];
  rounds?: number; contexts?: number[]; builds?: boolean[]; parallel?: number[]; caseIds?: string[]; callTimeoutMs?: number; bytesPerTokenTenths?: number; build?: { command: string[]; directory: string }; powerLog?: string;
};
export function parseConfig(value: unknown): RunConfig {
  const issues = issuesOf(value);
  if (issues.length) throw new AxalError('CONFIG_INVALID', `${issues[0]!.path} ${issues[0]!.message}`);
  const c = value as RunConfig;
  for (const at of [c.approval.expiresAt, c.approval.notBefore, ...c.approval.artifacts.map((a) => a.rightsExpiresAt)]) if (at !== undefined && !isUtc(at)) throw new AxalError('CONFIG_INVALID', 'a time in /approval must be UTC with milliseconds');
  return c;
}

export type Machine = { totalBytes: number | null; adapterFor: (s: RunConfig['subjects'][number]) => ModelAdapter };
type Listed = { config: RunConfig['subjects'][number]; artifact: Artifact; entry: Subject['entry'] };
/** Works out every model entry from the pinned catalogue and the configuration alone. No runtime is asked. */
export function listModels(c: RunConfig, catalogue: Catalogue, tiers: Tiers, clock: Clock): { rateCard: RateCard; listed: Listed[] } {
  if (nowUtc(clock) >= c.approval.expiresAt) throw new AxalError('RIGHTS_EXPIRED', 'the approval expired');
  const { purchase: p } = tiers;
  const rateCard: RateCard = {
    id: `machine-${c.profile}`, version: 1, currency: p.currency, validFrom: '2026-12-01T00:00:00.000Z', validUntil: c.approval.expiresAt, maxInputTokens: null, source: `${p.evidence} Assumes 40 hours of use each month.`, evidenceDigest: digestOf(p),
    rates: { input_tokens: { micros: 0, per: 1 }, output_tokens: { micros: 0, per: 1 }, hardware_ms: hardwareRate({ purchaseMicros: p.priceMicros, residualMicros: p.residualMicros, months: p.months, productiveHoursPerMonth: 40 }), energy_mwh: energyRate(p.microsPerKwh) },
  };
  const listed = c.subjects.map((s): Listed => {
    const artifact = catalogue.artifacts.find((a) => a.id === s.artifactId);
    if (!artifact) throw new AxalError('MODEL_INVALID', `${s.artifactId} is not in the catalogue`);
    const approved = c.approval.artifacts.find((a) => a.id === s.artifactId);
    if (!approved) throw new AxalError('RIGHTS_MISSING', `${s.artifactId} has no rights decision`);
    const stops = blockers(catalogue, artifact).filter((b) => b !== 'RIGHTS_DECISION_MISSING');
    if (stops.length) throw new AxalError('MODEL_INVALID', `${s.artifactId}: ${stops.join(', ')}`);
    if (!!s.mlx === !!s.llamaCpp || (runtimeOf(artifact) === 'mlx-lm') !== !!s.mlx) throw new AxalError('CONFIG_INVALID', `${s.artifactId} needs the settings of ${runtimeOf(artifact)} only`);
    const licensed = { ...catalogue, models: catalogue.models.map((m) => (m.id === artifact.modelId ? { ...m, license: { ...m.license, rightsDecisionId: approved.rightsDecisionId } } : m)) };
    const entry = entryFor(licensed, { ...artifact, license: { ...artifact.license, rightsDecisionId: approved.rightsDecisionId } }, { contextTokens: s.contextTokens, maxOutputTokens: 4096, parallel: s.parallel, peakBytes: peakBytes(modelOf(catalogue, artifact), bytesOf(artifact), s, tiers.assumptions), milliwatts: p.powerMilliwatts, rateCard: { id: rateCard.id, version: 1 } });
    return { config: s, artifact, entry: { ...entry, license: { ...entry.license, expiresAt: approved.rightsExpiresAt ?? null }, runtime: { ...entry.runtime, version: s.runtimeVersion ?? entry.runtime.version }, ...(s.configDigest ? { configDigest: s.configDigest } : {}) } };
  });
  return { rateCard, listed };
}
/** Checks approval, rights and pins before it asks any runtime about a model. */
export async function prepare(c: RunConfig, catalogue: Catalogue, tiers: Tiers, machine: Machine, clock: Clock, signal: AbortSignal): Promise<{ subjects: Subject[]; rateCard: RateCard; modelBytes: (load: { build: boolean }) => number | null }> {
  const { rateCard, listed } = listModels(c, catalogue, tiers, clock);
  const subjects: Subject[] = [];
  const made: ModelAdapter[] = [];
  try { for (const { config: s, artifact, entry } of listed) {
    const adapter = machine.adapterFor(s);
    made.push(adapter);
    const found = await adapter.describe(signal);
    if (found.weightsDigest !== digestOfArtifact(artifact)) throw new AxalError('MODEL_MISMATCH', `the local files of ${s.artifactId} are not the pinned files`);
    if (artifact.templateDigest !== null && found.templateDigest !== artifact.templateDigest) throw new AxalError('MODEL_MISMATCH', `the chat template of ${s.artifactId} is not the pinned one`);
    if (s.runtimeVersion !== undefined && found.runtimeVersion !== s.runtimeVersion) throw new AxalError('RUNTIME_MISMATCH', `${s.artifactId} runs on another version of its runtime`);
    if (s.configDigest !== undefined && (found.configDigest ?? null) !== s.configDigest) throw new AxalError('MODEL_MISMATCH', `the tokenizer or another file of ${s.artifactId} changed`);
    // The report records the version that really ran, which can differ from the one in the catalogue.
    subjects.push({ entry: { ...entry, runtime: { ...entry.runtime, version: found.runtimeVersion }, ...(found.configDigest ? { configDigest: found.configDigest } : {}) }, adapter });
  } } catch (error) {
    // Nobody else knows these adapters yet, so a runtime that was started here is ended here.
    for (const a of made) await a.close().catch(() => undefined);
    throw error;
  }
  return { subjects, rateCard, modelBytes: ({ build }) => (machine.totalBytes === null ? null : modelBytesAllowed(machine.totalBytes, build, tiers.assumptions)) };
}

export const planOf = (c: RunConfig): BenchPlan => ({ seed: c.seed, rounds: c.rounds ?? PLAN_ALL.rounds, contexts: c.contexts ?? PLAN_ALL.contexts, parallel: c.parallel ?? PLAN_ALL.parallel, builds: c.builds ?? PLAN_ALL.builds, caseIds: c.caseIds ?? CASES.map((x) => x.id), callTimeoutMs: c.callTimeoutMs ?? 900_000, bytesPerTokenTenths: c.bytesPerTokenTenths ?? PLAN_ALL.bytesPerTokenTenths });
/** What an approver has to sign for this configuration, on this machine and this commit. Starts no runtime. */
export function draftScope(c: RunConfig, catalogue: Catalogue, tiers: Tiers, at: { totalBytes: number | null; sourceSha: string; clock: Clock }): BenchScope {
  const { rateCard, listed } = listModels(c, catalogue, tiers, at.clock);
  if (c.approval.notBefore === undefined) throw new AxalError('CONFIG_INVALID', '/approval/notBefore is needed for an approval');
  if (c.subjects.some((s) => s.runtimeVersion === undefined)) throw new AxalError('CONFIG_INVALID', 'every subject needs its runtimeVersion for an approval');
  if (c.subjects.some((s) => s.mlx && s.configDigest === undefined)) throw new AxalError('CONFIG_INVALID', 'every MLX subject needs its configDigest for an approval. adapters/local/identity.ts prints it');
  if (at.totalBytes === null) throw new AxalError('HARDWARE_MISMATCH', 'the memory of this machine is unknown');
  return {
    schemaVersion: 'axal.bench-scope/1', purpose: 'hardware_benchmark', repository: BENCH_REPOSITORY, sourceSha: at.sourceSha, hardware: { profile: c.profile, totalBytes: at.totalBytes }, planDigest: benchPlanDigest(planOf(c)),
    buildDigest: c.build ? digestOf(c.build) : null, rateCardDigest: rateCardDigest(rateCard), models: scopeModels(listed.map((l) => l.entry)), maxCostMicros: c.approval.maxCostMicros, notBefore: c.approval.notBefore, expiresAt: c.approval.expiresAt,
  };
}

export type RunHost = {
  machine: Machine; sample: () => HostSample; clock: Clock; monotonicMs: () => number; every?: BenchOptions['every']; catalogue: Catalogue; tiers: Tiers;
  /** Only a program that holds the host's policy engine can give this. The command line never does. */
  authority?: Pick<AuthorityOptions, 'verifier' | 'approval' | 'policyVersion' | 'revision'>;
  /** Where the ledger lives. Keep it when a report has to be confirmed later. */ db?: Database;
};
/** Sets up a run. With an approval, everything is verified before the first adapter is made. */
export async function openRun(c: RunConfig, host: RunHost, signal: AbortSignal): Promise<BenchOptions> {
  const { clock, catalogue, tiers, machine } = host;
  let revision: string | null = null;
  try { revision = host.authority?.revision().sha ?? null; } catch { throw new AxalError('AUTHORITY_UNAVAILABLE', 'the checked out commit is unknown'); }
  const authority = host.authority && authorizeBench({ ...host.authority, clock }, draftScope(c, catalogue, tiers, { totalBytes: host.sample().totalBytes, sourceSha: revision!, clock }));
  const p = await prepare(c, catalogue, tiers, machine, clock, signal);
  const policyVersion = host.authority?.policyVersion ?? 'policy-operator';
  const ledger = new BudgetLedger(host.db ?? openDatabase(':memory:', { clock }), { project: BENCH_PROJECT, policyVersion, clock, isAuthentic: (d) => (host.authority ? host.authority.verifier.isAuthentic(d) : d.actor.id === c.approval.approver) });
  ledger.addRateCard(p.rateCard);
  return {
    plan: planOf(c), subjects: p.subjects, machine: { profile: c.profile, origin: 'measured' }, authorization: 'operator_statement', ...(authority ? { authority } : {}), modelBytesAllowed: p.modelBytes,
    mayRun: (e) => e.license.decisionId !== null && nowUtc(clock) < c.approval.expiresAt && (e.license.expiresAt === null || nowUtc(clock) < e.license.expiresAt), ledger,
    taskId: authority ? authority.open(ledger) : openBenchBudget(ledger, clock, { name: c.seed, maxCostMicros: c.approval.maxCostMicros, approver: c.approval.approver, policyVersion, sourceSha: '0'.repeat(40) }),
    sample: host.sample, ...(host.every ? { every: host.every } : {}), ...(c.build ? { startBuild: buildLoop(c.build) } : {}), clock, monotonicMs: host.monotonicMs,
  };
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

/** Search models and text models of one run, one after the other, on one budget. */
export async function runBoth(options: BenchOptions, signal: AbortSignal): Promise<{ report: BenchReport; retrieval: RetrievalReport | null }> {
  const isRetrieval = (s: Subject): boolean => s.entry.capabilities.includes('embed') || s.entry.capabilities.includes('rerank');
  const retrieval = options.subjects.some(isRetrieval) ? await runRetrieval({ ...options, loaded: options.subjects, seed: options.plan.seed, subjects: options.subjects.filter(isRetrieval) }, signal) : null;
  return { retrieval, report: await runBenchmark({ ...options, loaded: options.subjects, subjects: options.subjects.filter((s) => !isRetrieval(s)) }, signal) };
}

async function main(args: readonly string[]): Promise<void> {
  const signal = new AbortController();
  process.once('SIGINT', () => signal.abort());
  let options: BenchOptions;
  if (args[0] === '--synthetic' && args.length === 1) { const s = syntheticBench(); options = { ...s, subjects: [...s.subjects, ...s.retrieval] }; }
  else if ((args[0] === '--config' || args[0] === '--preflight') && args.length === 2) {
    const c = parseConfig(JSON.parse(readFileSync(args[1]!, 'utf8')));
    const tiers = loadTiers();
    const catalogue = loadCatalogue();
    const sample = hostSampler(process.platform, systemExec, systemRead, c.powerLog ?? null);
    if (args[0] === '--preflight') {
      const r = gitRevision(fileURLToPath(new URL('../..', import.meta.url)));
      const scope = draftScope(c, catalogue, tiers, { totalBytes: sample().totalBytes, sourceSha: r.sha, clock: systemClock });
      const refusals = [!r.clean && 'SOURCE_DIRTY', 'APPROVAL_NOT_SIGNED'].filter((x) => x !== false);
      console.log(JSON.stringify({ ready: false, refusals, scopeDigest: scopeDigest(scope), scope, taskToSign: scopeTask(scope, { policyVersion: loadPolicy().version, createdAt: nowUtc(systemClock) }) }, null, 2));
      return;
    }
    const roleOf = (id: string): string | undefined => { const a = catalogue.artifacts.find((x) => x.id === id); return a && modelOf(catalogue, a).role; };
    const adapterFor: Machine['adapterFor'] = (s) => (s.mlx ? new MlxAdapter({ ...s.mlx, contextTokens: s.contextTokens }) : new LlamaCppAdapter({ transport: localTransport({ socketPath: s.llamaCpp!.socketPath }), weightFiles: [s.llamaCpp!.weightFile], mode: roleOf(s.artifactId) === 'embedding' ? 'embedding' : roleOf(s.artifactId) === 'reranker' ? 'reranking' : 'chat' }));
    options = await openRun(c, { machine: { totalBytes: sample().totalBytes, adapterFor }, sample, clock: systemClock, monotonicMs: () => performance.now(), every: (work) => { const t = setInterval(work, 1000); return () => clearInterval(t); }, catalogue, tiers }, signal.signal);
  } else throw new AxalError('CONFIG_INVALID', 'use --synthetic, --preflight <file> or --config <file>');
  try {
    const { report, retrieval } = await runBoth(options, signal.signal);
    console.log(JSON.stringify({ report, retrieval, assessment: report.summary.map((s) => ({ modelId: s.modelId, contextTokens: s.contextTokens, parallel: s.parallel, build: s.build, reasons: assess(report, s) })),
      scorecards: report.summary.map((s) => scorecard({ modelId: s.modelId, load: s, bench: report, evaluation: null, economics: null })) }, null, 2));
  } finally { for (const s of options.subjects) await s.adapter.close().catch(() => undefined); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => { console.error(error instanceof AxalError ? `${error.code}: ${error.message}` : error); process.exitCode = 1; });
}

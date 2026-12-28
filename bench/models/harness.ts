import { AxalError, digestOf, nowUtc, type Clock, type Sha256Digest } from '#shared';
import { BudgetLedger, percentiles, type Percentiles } from '../../src/ledger/index.ts';
import { checkIdentity, type ModelAdapter, type ModelEntry, type ParsedOutput, type RuntimeIdentity } from '../../src/inference/index.ts';
import { confirmRun, type BenchAuthority, type PaidRow, type Verification } from './authority.ts';
import { requireCovered } from './scope.ts';
import { buildMessages, CASES, expectedOf, suiteDigest, type Case } from './workload.ts';

/** One reading of the whole machine. Null means that the machine did not tell. */
export type HostSample = { totalBytes: number | null; availableBytes: number | null; swapUsedBytes: number | null; milliwatts: number | null };
export type Cell = { id: string; modelId: string; round: number; contextTokens: number; parallel: number; build: boolean };
export type Observation = {
  cellId: string; caseId: string; cold: boolean; promptDigest: Sha256Digest | null;
  status: 'completed' | 'failed' | 'timeout'; code: string | null;
  /** Matches its schema. */ valid: boolean;
  /** Passes the static grader. */ correct: boolean;
  /** Null: running generated code needs the sandbox of #16. */ behaviour: null;
  inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null;
  timeToFirstTokenMs: number | null; totalMs: number; peakMemoryBytes: number | null;
};
export type CellResult = Cell & {
  status: 'run' | 'refused' | 'failed'; reason: string | null; identity: RuntimeIdentity | null;
  before: HostSample | null; minAvailableBytes: number | null; totalBytes: number | null; swapGrowthBytes: number | null; energyMwh: number | null;
  /** From an ended process to a loaded model, with the weights hashed. Null when that cannot be measured. */
  loadMs: number | null; wallMs: number; costMicros: number | null;
};
export type Subject = { entry: ModelEntry; adapter: ModelAdapter };
export type BenchPlan = { seed: string; rounds: number; contexts: readonly number[]; parallel: readonly number[]; builds: readonly boolean[]; caseIds: readonly string[]; callTimeoutMs: number;
  /** Prompt bytes for each token of the context, times ten. Lower it when a tokenizer needs more tokens. */
  bytesPerTokenTenths: number;
};
export type BenchOptions = {
  plan: BenchPlan; subjects: readonly Subject[];
  /** Every model of this run, if `subjects` is only a part. Runtimes that cannot be stopped keep using memory. */
  loaded?: readonly Subject[]; machine: { profile: string; origin: 'measured' | 'synthetic' };
  /** How the right to run these weights was shown when no host verified it. This can never say "verified". */
  authorization: 'operator_statement' | 'synthetic';
  /** The signed approval, checked by the host. Only this makes a report say "verified". */
  authority?: BenchAuthority;
  /** Bytes for one model process on this machine, after the reserves and 20% headroom. Null refuses all. */
  modelBytesAllowed: (load: { build: boolean }) => number | null;
  /** Whether a rights decision permits running these exact weights here. Any error refuses. */
  mayRun: (entry: ModelEntry) => boolean;
  ledger: BudgetLedger; taskId: string;
  sample: () => HostSample;
  /** Calls the function repeatedly until the returned function is called. */
  every?: (work: () => void) => () => void;
  /** Starts a real build next to the model, and stops it. Without it, cells with a build are refused. */
  startBuild?: () => () => Promise<void>;
  clock: Clock; monotonicMs: () => number;
};

/** Models change in random order in every round, so heat and background work do not favour one of them. */
export function planCells(plan: BenchPlan, modelIds: readonly string[]): Cell[] {
  const shuffle = <T>(items: readonly T[], key: (x: T) => unknown): T[] => items.map((x) => ({ x, k: digestOf([plan.seed, key(x)]) })).sort((a, b) => (a.k < b.k ? -1 : 1)).map(({ x }) => x);
  const cells: Cell[] = [];
  for (let round = 1; round <= plan.rounds; round += 1) for (const modelId of shuffle(modelIds, (m) => ['model', round, m])) {
    const loads = plan.contexts.flatMap((contextTokens) => plan.parallel.flatMap((parallel) => plan.builds.map((build) => ({ contextTokens, parallel, build }))));
    for (const l of shuffle(loads, (x) => ['load', round, modelId, x])) cells.push({ id: `${modelId}/r${round}/c${l.contextTokens}/p${l.parallel}/${l.build ? 'build' : 'quiet'}`, modelId, round, ...l });
  }
  return cells;
}
/** Every model sees the same cases in the same order in the same round. */
export function casesOf(plan: BenchPlan, round: number, contextTokens: number): Case[] {
  return CASES.filter((c) => plan.caseIds.includes(c.id)).map((c) => ({ c, k: digestOf([plan.seed, 'case', round, contextTokens, c.id]) })).sort((a, b) => (a.k < b.k ? -1 : 1)).map(({ c }) => c);
}
function checkPlan(p: BenchPlan): void {
  const bad = !Number.isInteger(p.rounds) || p.rounds < 1 || [...p.contexts, ...p.parallel, p.callTimeoutMs, p.bytesPerTokenTenths].some((n) => !Number.isSafeInteger(n) || n < 1) || !p.contexts.length || !p.parallel.length || !p.builds.length || !p.caseIds.length || p.caseIds.some((id) => !CASES.some((c) => c.id === id));
  if (bad) throw new AxalError('PLAN_INVALID', 'the benchmark plan is incomplete');
}

/**
 * Runs the plan against the adapters directly, because an unqualified model may not pass the gateway.
 * The rules stay the same: rights first, then memory, then budget, then the identity of what is loaded.
 * Every planned cell appears in the report, also when it was refused.
 */
export async function runBenchmark(o: BenchOptions, signal: AbortSignal = new AbortController().signal) {
  checkPlan(o.plan);
  requireCovered(o);
  for (const s of o.subjects) if ((s.entry.locality === 'synthetic') !== (o.machine.origin === 'synthetic')) throw new AxalError('PLAN_INVALID', 'synthetic and real models cannot share a report');
  if (o.subjects.some((s) => s.entry.locality === 'hosted')) throw new AxalError('HOSTED_DISABLED', 'this benchmark never calls a hosted model');
  const subjects = new Map(o.subjects.map((s) => [s.entry.id, s]));
  if (subjects.size !== o.subjects.length) throw new AxalError('PLAN_INVALID', 'a model is listed twice');
  const startedAt = nowUtc(o.clock);
  const planned = planCells(o.plan, [...subjects.keys()].sort());
  const cells: CellResult[] = []; const observations: Observation[] = [];
  for (const cell of planned) {
    const r = await runCell(o, cell, subjects.get(cell.modelId)!, signal);
    cells.push(r.result); observations.push(...r.observations);
  }
  const body = {
    schemaVersion: 'axal.benchmark/1' as const, origin: o.machine.origin, hardwareProfile: o.machine.profile, authorization: o.authority ? 'verified' as const : o.authorization, verification: (o.authority?.reference ?? null) as Verification | null, startedAt, finishedAt: nowUtc(o.clock),
    plan: { ...o.plan }, planDigest: digestOf([o.plan, planned]), suiteDigest: suiteDigest(), models: o.subjects.map((s) => ({ entry: s.entry, digest: digestOf(s.entry) })),
    cells, observations, summary: summarize(cells, observations),
    limitations: [
      ...(o.machine.origin === 'synthetic' ? ['Every number comes from a scripted model. Nothing here describes a real model or machine.'] : []),
      'The graders are static. Generated code was parsed and not run.', 'Percentiles need 10, 100 and 500 calls for p50, p95 and p99; otherwise they are null.',
    ],
  };
  return { ...body, digest: digestOf(body) as Sha256Digest };
}
export type BenchReport = Awaited<ReturnType<typeof runBenchmark>>;

async function runCell(o: BenchOptions, cell: Cell, { entry, adapter }: Subject, signal: AbortSignal): Promise<{ result: CellResult; observations: Observation[] }> {
  const blank = { ...cell, identity: null, before: null, minAvailableBytes: null, totalBytes: null, swapGrowthBytes: null, energyMwh: null, loadMs: null, wallMs: 0, costMicros: null };
  const refused = (reason: string) => ({ result: { ...blank, status: 'refused' as const, reason }, observations: [] });
  if (signal.aborted) return refused('CANCELLED');
  const withdrawn = o.authority?.refusal() ?? null;
  if (withdrawn) return refused(withdrawn);
  let allowed = false;
  try { allowed = o.mayRun(entry) === true; } catch { /* An unavailable check refuses. */ }
  if (!allowed) return refused('RIGHTS_MISSING');
  if (cell.contextTokens > entry.contextTokens) return refused('CONTEXT_EXCEEDED');
  if (cell.parallel > entry.parallel) return refused('PARALLEL_UNSUPPORTED');
  if (cell.build && !o.startBuild) return refused('NO_BUILD_CONFIGURED');
  const room = o.modelBytesAllowed(cell);
  if (room === null || entry.memory.peakBytes + residentBeside(o, entry) > room) return refused('INSUFFICIENT_MEMORY');

  const cases = casesOf(o.plan, cell.round, cell.contextTokens);
  const outputMax = cases.reduce((n, c) => n + c.maxOutputTokens, 0);
  const wallMax = Math.ceil(cases.length / cell.parallel) * o.plan.callTimeoutMs + LOAD_TIMEOUT_MS;
  let reservationId: string;
  try {
    const energy = Math.ceil((entry.power.milliwatts * wallMax) / 3_600_000);
    const { reservation } = o.ledger.reserve({ taskId: o.taskId, operation: 'bench.cell', idempotencyKey: digestOf([o.plan.seed, cell.id]), attempt: 1, inputDigest: digestOf([suiteDigest(), cell]), model: entry.id, payer: 'imputed', rateCard: entry.rateCard, ceiling: { input_tokens: cases.length * cell.contextTokens, output_tokens: outputMax, hardware_ms: wallMax, energy_mwh: energy }, wallMs: wallMax });
    o.ledger.start(reservation.id);
    reservationId = reservation.id;
  } catch (error) { return refused(error instanceof AxalError ? error.code : 'BUDGET_UNAVAILABLE'); }

  const samples: HostSample[] = [];
  const sample = (): void => { samples.push(o.sample()); };
  const observations: Observation[] = [];
  const began = o.monotonicMs();
  let identity: RuntimeIdentity | null = null; let loadMs: number | null = null; let reason: string | null = null;
  let stopBuild: (() => Promise<void>) | null = null; let stopSampling = (): void => {};
  const loadTimer = new AbortController(); const loadAlarm = setTimeout(() => loadTimer.abort(), LOAD_TIMEOUT_MS);
  try {
    // Only a runtime that this process manages can be made cold on purpose.
    if (adapter.managed) await adapter.close();
    // Only this model may be in memory, or its numbers and the machine are both wrong.
    await closeOthers(o, adapter);
    sample();
    stopSampling = o.every?.(sample) ?? stopSampling;
    if (cell.build) stopBuild = o.startBuild!();
    const loading = o.monotonicMs();
    const limit = AbortSignal.any([signal, loadTimer.signal]);
    identity = await adapter.describe(limit);
    checkIdentity(entry, identity);
    // MLX-LM loads its weights at the first request, so a tiny one belongs to the loading time.
    if (adapter.managed && adapter.countTokens) {
      await adapter.countTokens([{ role: 'user', content: 'load' }], limit);
      loadMs = Math.round(o.monotonicMs() - loading);
    }
    clearTimeout(loadAlarm);
    for (let i = 0; i < cases.length; i += cell.parallel) {
      // Again before each batch, and once more after the last: what ran is paid, what follows never starts.
      const ended = o.authority?.refusal() ?? null;
      if (ended) throw new AxalError(ended, 'the approval ended during this cell');
      const batch = cases.slice(i, i + cell.parallel);
      observations.push(...await Promise.all(batch.map((c) => observe(o, cell, adapter, c, adapter.managed && i === 0, signal))));
      sample();
    }
    const ended = o.authority?.refusal() ?? null;
    if (ended) throw new AxalError(ended, 'the approval ended during this cell');
    if (signal.aborted) throw new AxalError('CANCELLED', 'stopped');
  } catch (error) { reason = signal.aborted ? 'CANCELLED' : loadTimer.signal.aborted ? 'TIMEOUT' : error instanceof AxalError ? error.code : 'ADAPTER_PROTOCOL'; } finally {
    clearTimeout(loadAlarm);
    stopSampling();
    await stopBuild?.();
  }
  const wallMs = Math.max(1, Math.ceil(o.monotonicMs() - began));
  const known = <K extends keyof HostSample>(k: K): number[] => samples.map((s) => s[k]).filter((v): v is number => v !== null);
  const complete = <K extends keyof HostSample>(k: K): boolean => samples.length > 0 && known(k).length === samples.length;
  const power = known('milliwatts');
  const measuredEnergy = complete('milliwatts') ? Math.ceil((power.reduce((a, b) => a + b, 0) / power.length) * wallMs / 3_600_000) : null;
  const sumOf = (k: 'inputTokens' | 'outputTokens'): number | null => (observations.length === cases.length && observations.every((x) => x[k] !== null) ? observations.reduce((n, x) => n + x[k]!, 0) : null);
  // A case that never started is still a planned case.
  for (const c of cases.slice(observations.length)) observations.push({ cellId: cell.id, caseId: c.id, cold: false, behaviour: null, promptDigest: null, status: 'failed', code: 'NOT_RUN', valid: false, correct: false, inputTokens: null, cachedInputTokens: null, outputTokens: null, timeToFirstTokenMs: null, totalMs: 0, peakMemoryBytes: null });
  const swap = known('swapUsedBytes');
  const row: Omit<CellResult, 'costMicros'> = {
    ...cell, status: reason ? 'failed' : 'run', reason, identity, before: samples[0] ?? null, totalBytes: samples[0]?.totalBytes ?? null, minAvailableBytes: complete('availableBytes') ? Math.min(...known('availableBytes')) : null,
    swapGrowthBytes: complete('swapUsedBytes') ? Math.max(...swap) - swap[0]! : null, energyMwh: measuredEnergy, loadMs, wallMs,
  };
  // Without a power meter the rated maximum is charged. The report still shows the energy as unknown.
  const settled = o.ledger.settle(reservationId, { usage: { input_tokens: sumOf('inputTokens'), output_tokens: sumOf('outputTokens'), hardware_ms: wallMs, energy_mwh: measuredEnergy ?? Math.ceil((entry.power.milliwatts * wallMs) / 3_600_000) }, wallMs, outcome: reason === 'CANCELLED' ? 'cancelled' : reason ? 'failed' : 'succeeded', evidenceDigest: cellEvidence(row, observations) });
  return { observations, result: { ...row, costMicros: settled.status === 'unresolved' ? null : settled.reservation.billedMicros } };
}

/** What the ledger keeps of a cell. It can be computed again from the report alone. */
export const cellEvidence = (row: Omit<CellResult, 'costMicros'>, observations: readonly Observation[]): Sha256Digest => digestOf([row, observations]);
/** Every cell that was started, as the ledger must show it. */
export const paidCells = (r: Pick<BenchReport, 'cells' | 'observations'>): PaidRow[] => r.cells.filter((c) => c.status !== 'refused').map(({ costMicros, ...row }) => ({ operation: 'bench.cell', model: row.modelId, evidence: cellEvidence(row, r.observations.filter((x) => x.cellId === row.id)), costMicros }));
/** For `assess`: confirms a finished report against the host's own records. Pass the retrieval report of the same run too. */
export const confirmReport = (o: Parameters<typeof confirmRun>[0], also: readonly PaidRow[] = []) => (r: BenchReport): string[] => confirmRun(o, r.verification, r.startedAt, [...paidCells(r), ...also]);

const LOAD_TIMEOUT_MS = 600_000;
/** Memory of the other models whose runtime this process cannot stop. */
export const residentBeside = (o: Pick<BenchOptions, 'subjects' | 'loaded'>, entry: ModelEntry): number =>
  (o.loaded ?? o.subjects).filter((s) => !s.adapter.managed && s.entry.id !== entry.id).reduce((n, s) => n + s.entry.memory.peakBytes, 0);
export async function closeOthers(o: Pick<BenchOptions, 'subjects' | 'loaded'>, adapter: ModelAdapter): Promise<void> {
  for (const s of o.loaded ?? o.subjects) if (s.adapter !== adapter && s.adapter.managed) await s.adapter.close();
}

async function observe(o: BenchOptions, cell: Cell, adapter: ModelAdapter, c: Case, cold: boolean, signal: AbortSignal): Promise<Observation> {
  const base = { cellId: cell.id, caseId: c.id, cold, behaviour: null };
  const nothing = { inputTokens: null, cachedInputTokens: null, outputTokens: null, timeToFirstTokenMs: null, peakMemoryBytes: null };
  // A plain timer, because AbortSignal.timeout does not keep the process alive while a runtime hangs.
  const timer = new AbortController(); const timeout = timer.signal;
  const alarm = setTimeout(() => timer.abort(), o.plan.callTimeoutMs);
  const limit = AbortSignal.any([signal, timeout]);
  let promptDigest: Sha256Digest | null = null;
  let began = o.monotonicMs();
  const spent = (): number => Math.max(0, Math.round(o.monotonicMs() - began));
  try {
    if (!adapter.chat) throw new AxalError('UNSUPPORTED_CAPABILITY', 'the runtime cannot generate text');
    const expected = expectedOf(c);
    // The nonce depends on the round and not on the model, so every model gets the same text.
    const nonce = digestOf([o.plan.seed, cell.round, cell.contextTokens, cell.parallel, cell.build, c.id]).slice(7, 19);
    const messages = buildMessages(c, Math.floor(((cell.contextTokens - c.maxOutputTokens) * o.plan.bytesPerTokenTenths) / 10), nonce);
    promptDigest = digestOf(messages);
    const exact = await adapter.countTokens?.(messages, limit);
    if (exact !== undefined && exact + c.maxOutputTokens > cell.contextTokens) throw new AxalError('CONTEXT_EXCEEDED', 'the prompt is too long for this tokenizer; lower bytesPerTokenTenths');
    began = o.monotonicMs();
    const r = await Promise.race([
      adapter.chat({ requestId: `${cell.id}/${c.id}`, messages, images: [], maxOutputTokens: c.maxOutputTokens, temperatureMilli: 0, seed: 1, reasoning: c.capability === 'reason', jsonSchema: expected.schema }, limit),
      new Promise<never>((_, reject) => limit.addEventListener('abort', () => reject(new AxalError('CANCELLED', 'stopped')), { once: true })),
    ]);
    const numbers = { ...r.usage, timeToFirstTokenMs: r.timeToFirstTokenMs, totalMs: spent(), peakMemoryBytes: r.peakMemoryBytes };
    let output: ParsedOutput;
    try { output = expected.parse(r); } catch (error) { return { ...base, promptDigest, status: 'completed', code: error instanceof AxalError ? error.code : 'OUTPUT_INVALID', valid: false, correct: false, ...numbers }; }
    let correct = false;
    try { correct = c.grade(output) === true; } catch { /* An answer that breaks the grader is wrong. */ }
    return { ...base, promptDigest, status: 'completed', code: null, valid: true, correct, ...numbers };
  } catch (error) {
    if (timeout.aborted && adapter.managed) await adapter.close().catch(() => undefined);
    return { ...base, promptDigest, status: timeout.aborted ? 'timeout' : 'failed', code: timeout.aborted ? 'TIMEOUT' : error instanceof AxalError ? error.code : 'ADAPTER_PROTOCOL', valid: false, correct: false, ...nothing, totalMs: spent() };
  } finally { clearTimeout(alarm); }
}

export type Summary = {
  modelId: string; contextTokens: number; parallel: number; build: boolean; cells: { run: number; refused: number; failed: number }; refusals: string[];
  calls: number; completed: number; valid: number; correct: number; inputTokens: { min: number; max: number } | null;
  coldTotalMs: Percentiles; warmTotalMs: Percentiles; timeToFirstTokenMs: Percentiles; decodeTokensPerSecond: Percentiles;
  /** Calls that reused a cached prompt or did not say. Their first token is not comparable. */
  cacheUncertain: number;
  peakModelBytes: number | null; minHeadroomPpm: number | null; swapGrowthBytes: number | null; energyMwh: number | null; costMicros: number | null;
};
export function summarize(cells: readonly CellResult[], observations: readonly Observation[]): Summary[] {
  const groups = new Map<string, CellResult[]>();
  for (const c of cells) { const k = JSON.stringify([c.modelId, c.contextTokens, c.parallel, c.build]); groups.set(k, [...(groups.get(k) ?? []), c]); }
  const all = (values: readonly (number | null)[], f: (n: number[]) => number): number | null => (values.length > 0 && values.every((v) => v !== null) ? f(values as number[]) : null);
  const add = (n: number[]): number => n.reduce((a, b) => a + b, 0);
  return [...groups.keys()].sort().map((k) => {
    const group = groups.get(k)!; const g = group[0]!;
    const run = group.filter((c) => c.status !== 'refused');
    const ids = new Set(group.map((c) => c.id));
    const obs = observations.filter((x) => ids.has(x.cellId));
    const done = obs.filter((x) => x.status === 'completed');
    const warm = done.filter((x) => !x.cold);
    const speeds = done.flatMap((x) => { const ms = x.timeToFirstTokenMs === null ? 0 : x.totalMs - x.timeToFirstTokenMs; return x.outputTokens !== null && x.outputTokens > 1 && ms > 0 ? [Math.round(((x.outputTokens - 1) * 1000) / ms)] : []; });
    return {
      modelId: g.modelId, contextTokens: g.contextTokens, parallel: g.parallel, build: g.build,
      cells: { run: group.filter((c) => c.status === 'run').length, refused: group.length - run.length, failed: group.filter((c) => c.status === 'failed').length }, refusals: [...new Set(group.filter((c) => c.status === 'refused').map((c) => c.reason!))].sort(),
      calls: obs.length, completed: done.length, valid: done.filter((x) => x.valid).length, correct: done.filter((x) => x.correct).length,
      inputTokens: all(done.map((x) => x.inputTokens), () => 1) === null ? null : { min: Math.min(...done.map((x) => x.inputTokens!)), max: Math.max(...done.map((x) => x.inputTokens!)) },
      coldTotalMs: percentiles(done.filter((x) => x.cold).map((x) => x.totalMs)), warmTotalMs: percentiles(warm.map((x) => x.totalMs)), timeToFirstTokenMs: percentiles(warm.flatMap((x) => (x.timeToFirstTokenMs === null ? [] : [x.timeToFirstTokenMs]))), decodeTokensPerSecond: percentiles(speeds),
      cacheUncertain: done.filter((x) => x.cachedInputTokens !== 0).length,
      peakModelBytes: all(done.map((x) => x.peakMemoryBytes), (n) => Math.max(...n)), minHeadroomPpm: all(run.map((c) => (c.minAvailableBytes === null || !c.totalBytes ? null : Math.floor((c.minAvailableBytes * 1e6) / c.totalBytes))), (n) => Math.min(...n)),
      swapGrowthBytes: all(run.map((c) => c.swapGrowthBytes), (n) => Math.max(...n)), energyMwh: all(run.map((c) => c.energyMwh), add), costMicros: all(run.map((c) => c.costMicros), add),
    };
  });
}

/**
 * Why a configuration may not be recommended. An empty list means that it can go to the independent
 * comparison of #24. It is not a promotion. A report is a file that anybody can edit, so its own word
 * "verified" counts for nothing: `confirm` has to find the run in the host's records.
 */
export function assess(report: BenchReport, s: Summary, minimum = { rounds: 3, headroomPpm: 200_000 }, confirm?: (r: BenchReport) => string[]): string[] {
  const { digest, ...body } = report;
  const entry = report.models.find((m) => m.entry.id === s.modelId)!.entry;
  const planned = report.plan.rounds * report.plan.caseIds.length;
  return [
    digestOf(body) !== digest && 'REPORT_CHANGED', report.origin !== 'measured' && 'NOT_MEASURED', entry.license.decisionId === null && 'RIGHTS_MISSING', ...(report.authorization !== 'verified' || !confirm ? ['AUTHORIZATION_NOT_VERIFIED'] : confirm(report)),
    s.cells.run < minimum.rounds && 'TOO_FEW_REPEATS', (s.cells.refused > 0 || s.cells.failed > 0 || s.calls < planned) && 'INCOMPLETE', s.completed < s.calls && 'CALLS_FAILED',
    s.minHeadroomPpm === null ? 'HEADROOM_UNKNOWN' : s.minHeadroomPpm < minimum.headroomPpm && 'HEADROOM_TOO_SMALL', s.swapGrowthBytes === null ? 'SWAP_UNKNOWN' : s.swapGrowthBytes > 0 && 'SWAP_GREW',
    s.costMicros === null && 'COST_UNKNOWN', s.valid < s.completed && 'INVALID_OUTPUT',
  ].filter((x): x is string => typeof x === 'string');
}

/**
 * Mixed work on one computer, in simulated time (#144). The gateway, its memory governor, the account of the host and
 * the ledger are the real ones. The models are scripts, and their speed is an assumption. So a result compares ways to
 * admit work under these assumptions. It is no measurement of a machine or a model.
 */
import { AxalError, digestOf, openDatabase, sha256, type Clock, type Sha256Digest } from '#shared';
import { HostMemory, InferenceGateway, ModelRegistry, syntheticDigest, type ChatRequest, type ChatResult, type GatewayRequest, type EvidenceSource, type GatewayResult, type ModelAdapter, type ModelEntry, type OnText, type RuntimeIdentity } from '../../src/inference/index.ts';
import { BudgetLedger, percentiles, type Percentiles, type RateCard } from '../../src/ledger/index.ts';
import { hourlyCost, loadTiers, modelBytesAllowed, type Host } from '../hardware/plan.ts';
import { openBenchBudget } from './budget.ts';
import { MixedQueue, ReserveQueue, type Admission, type QueueLimits, type QueueResult, type ReserveLimits } from './mixed-queue.ts';

export const KINDS = ['interactive', 'embedding', 'ranking', 'reasoning', 'indexing', 'research'] as const;
export type Kind = (typeof KINDS)[number];
/** All durations are assumptions. They were chosen before the first run, and no result changed them. */
export const PROFILE: Readonly<Record<Kind, { model: string; firstMs: number; serviceMs: readonly [number, number]; deadlineMs: number; everyMs: number; burst: number; rightPercent: number }>> = {
  interactive: { model: 'coder', firstMs: 800, serviceMs: [4000, 12_000], deadlineMs: 30_000, everyMs: 60_000, burst: 1, rightPercent: 80 },
  embedding: { model: 'embedder', firstMs: 0, serviceMs: [200, 400], deadlineMs: 10_000, everyMs: 120_000, burst: 4, rightPercent: 100 },
  ranking: { model: 'ranker', firstMs: 0, serviceMs: [300, 700], deadlineMs: 10_000, everyMs: 120_000, burst: 1, rightPercent: 95 },
  reasoning: { model: 'reasoner', firstMs: 3000, serviceMs: [60_000, 180_000], deadlineMs: 900_000, everyMs: 600_000, burst: 1, rightPercent: 70 },
  indexing: { model: 'embedder', firstMs: 0, serviceMs: [3000, 6000], deadlineMs: 1_800_000, everyMs: 900_000, burst: 12, rightPercent: 100 },
  research: { model: 'reasoner', firstMs: 3000, serviceMs: [24_000, 75_000], deadlineMs: 600_000, everyMs: 360_000, burst: 1, rightPercent: 75 },
};
export const ASSUMED = { coderBytes: 10e9, reasonerBytes: 30e9, serverBytes: 1.5e9, loadMsPerGB: 500, unloadMs: 1500, stopMs: 400, /** Each other call on the machine makes a new one this much slower, and so does a build. */ slowerPercent: 40, cancelPercent: 5 } as const;

export type Item = { id: string; caller: number; kind: Kind; atMs: number; serviceMs: number; deadlineMs: number; right: boolean; cancelAfterMs: number | null; fails: boolean };
export type Trace = { seed: string; callers: number; durationMs: number; items: Item[]; digest: Sha256Digest };
/** A harder hour for #226: every caller asks at the same moment twice a minute, and long background work never runs out. */
const STRESS: Partial<Record<Kind, { everyMs: number; burst: number; together?: true }>> = { interactive: { everyMs: 30_000, burst: 1, together: true }, reasoning: { everyMs: 240_000, burst: 1 }, indexing: { everyMs: 600_000, burst: 24 } };
/** The same seed gives the same work. It does not depend on how the work is admitted, so two ways can be compared pair by pair. */
export function makeTrace(seed: string, callers: number, durationMs: number, failPercent = 0, stress = false, research = false): Trace {
  const items: Item[] = [];
  const kinds = KINDS.filter((kind) => research || kind !== 'research');
  for (let caller = 0; caller < callers; caller++) for (const kind of kinds) {
    const hard = stress ? STRESS[kind] : undefined, p = { ...PROFILE[kind], ...hard }; let n = 0;
    const draw = (what: string): number => Number.parseInt(sha256([seed, caller, kind, n, what].join('/')).slice(7, 19), 16) / 2 ** 48;
    for (let at = hard?.together ? 0 : Math.floor(draw('start') * p.everyMs); at < durationMs; at += hard?.together ? p.everyMs : Math.floor(p.everyMs * (0.5 + draw('gap')))) {
      for (let b = 0; b < p.burst; b++) {
        n += 1; const [low, high] = p.serviceMs;
        items.push({ id: `${kind}-${caller}-${n}`, caller, kind, atMs: at, serviceMs: Math.floor(low + draw('service') * (high - low)), deadlineMs: at + p.deadlineMs, right: draw('right') * 100 < p.rightPercent, cancelAfterMs: draw('cancel') * 100 < ASSUMED.cancelPercent ? Math.floor(draw('when') * p.serviceMs[1]) : null, fails: draw('fail') * 100 < failPercent });
      }
    }
  }
  items.sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : 1));
  return { seed, callers, durationMs, items, digest: digestOf(items) };
}

/** Time that passes only when nothing is left to do now. */
export class VirtualTime implements Clock {
  #now = 0; #seq = 0; readonly #start: number;
  #events: { at: number; seq: number; run: () => void }[] = [];
  constructor(startMs: number) { this.#start = startMs; }
  now = (): number => this.#now;
  nowMs(): number { return this.#start + this.#now; }
  at = (ms: number, run: () => void): void => { this.#events.push({ at: Math.max(ms, this.#now), seq: this.#seq += 1, run }); };
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new AxalError('CANCELLED', 'stopped')); return; }
      signal?.addEventListener('abort', () => reject(new AxalError('CANCELLED', 'stopped')), { once: true });
      this.at(this.#now + ms, resolve);
    });
  }
  async run(each: () => void): Promise<void> {
    for (;;) {
      // Every promise that can go on does so before the clock moves.
      await new Promise((r) => setImmediate(r)); each();
      if (!this.#events.length) return;
      let first = 0; for (let i = 1; i < this.#events.length; i++) { const [a, b] = [this.#events[i]!, this.#events[first]!]; if (a.at < b.at || (a.at === b.at && a.seq < b.seq)) first = i; }
      const [e] = this.#events.splice(first, 1); this.#now = e!.at; e!.run();
    }
  }
}

type Load = { active: number };
/** What happened to one piece of work, by the clock of the simulation. Null: it did not happen. */
export type Times = {
  arrivedMs: number; /** The gateway was asked, and it did not refuse for lack of room. */ admittedMs: number | null; /** Loading of the model that this call caused. */ loadMs: number | null; /** The runtime began to generate. */ generatingMs: number | null;
  /** The runtime made its first piece of text. Nobody outside the gateway may have seen it. */ adapterTokenMs: number | null; generatedMs: number | null;
  /** The last look at evidence and permission began and ended. */ checkMs: readonly [number, number] | null;
  /** The caller saw the first text or got the result. Null for a call that showed nothing. */ visibleMs: number | null; deliveredMs: number;
};
type Mark = { load: number | null; generating: number | null; token: number | null; generated: number | null; checks: [number, number | null][]; seen: number | null };
/** A runtime in simulated time. A managed one loads on its first call and keeps its memory until it is closed. */
class TimedRuntime implements ModelAdapter {
  readonly residence?: string; loaded = false; loads = 0; closes = 0; calls = 0; stuck = false; working = 0; lost = 0;
  /** When it last loaded, and for how long. */ lastLoad: readonly [number, number] | null = null;
  readonly #ending = new Set<() => void>();
  readonly entry: ModelEntry; readonly managed: boolean; readonly #time: VirtualTime; readonly #load: Load; readonly #items: ReadonlyMap<string, Item>; readonly #mark: (id: string) => Mark;
  constructor(entry: ModelEntry, managed: boolean, time: VirtualTime, load: Load, items: ReadonlyMap<string, Item>, mark: (id: string) => Mark, readonlyName?: string) { this.#mark = mark; this.entry = entry; this.managed = managed; this.#time = time; this.#load = load; this.#items = items; if (readonlyName) this.residence = readonlyName; }
  async describe(signal: AbortSignal): Promise<RuntimeIdentity> {
    if (this.managed && !this.loaded) { this.loads += 1; this.loaded = true; const from = this.#time.now(); await this.#time.sleep(Math.round((this.entry.memory.peakBytes / 1e9) * ASSUMED.loadMsPerGB), signal); this.lastLoad = [from, this.#time.now()]; }
    const e = this.entry; return { runtime: 'synthetic', runtimeVersion: '1', weightsDigest: e.weightsDigest, templateDigest: null, contextTokens: e.contextTokens, locality: 'synthetic' };
  }
  async #work(id: string, signal: AbortSignal, savedMs = 0): Promise<Item> {
    const item = this.#items.get(id)!; this.calls += 1;
    const slower = 1 + (ASSUMED.slowerPercent / 100) * this.#load.active; this.#load.active += 1; this.working += 1;
    // The end of a process ends every call in it, also one that somebody still waits for.
    const gone = new AbortController(), end = (): void => { if (!signal.aborted) this.lost += 1; gone.abort(); }; this.#ending.add(end);
    try {
      await this.#time.sleep(Math.round((item.serviceMs - savedMs) * slower), AbortSignal.any([signal, gone.signal]));
      if (item.fails) throw new AxalError('ADAPTER_UNAVAILABLE', 'scripted failure');
      return item;
    } catch (e) { if (gone.signal.aborted) throw new AxalError('ADAPTER_UNAVAILABLE', 'the process ended'); if (signal.aborted) await this.#time.sleep(ASSUMED.stopMs); throw e; } finally { this.#ending.delete(end); this.#load.active -= 1; this.working -= 1; }
  }
  async chat(r: ChatRequest, signal: AbortSignal, onText?: OnText): Promise<ChatResult> {
    const slower = 1 + (ASSUMED.slowerPercent / 100) * this.#load.active, first = Math.round(PROFILE[this.#items.get(r.requestId)!.kind].firstMs * slower), mark = this.#mark(r.requestId), text = this.#items.get(r.requestId)!.right ? 'right' : 'wrong';
    let over = false; mark.generating = this.#time.now();
    this.#time.at(this.#time.now() + first, () => { if (!over && !signal.aborted) { mark.token = this.#time.now(); onText?.(text.slice(0, 1)); } });
    const item = await this.#work(r.requestId, signal).finally(() => { over = true; });
    mark.generated = this.#time.now(); onText?.(text.slice(1));
    return { text: item.right ? 'right' : 'wrong', finishReason: 'stop', usage: { inputTokens: item.kind === 'research' ? 5100 : 100, cachedInputTokens: 0, outputTokens: 100 }, timeToFirstTokenMs: first, peakMemoryBytes: null };
  }
  async embed(texts: readonly string[], signal: AbortSignal) {
    const [id, waves] = texts[0]!.split('/');
    // The gateway submits the same eight documents. The scripted backend pays 120 ms per wave of documents.
    const savedMs = waves === undefined ? 0 : (texts.length - Number(waves)) * 120;
    await this.#work(id!, signal, savedMs);
    return { vectors: texts.map(() => [1, 0]), usage: { inputTokens: 100 * texts.length, cachedInputTokens: 0, outputTokens: null } };
  }
  async rerank(query: string, documents: readonly string[], signal: AbortSignal) { await this.#work(query, signal); return { scores: documents.map((_, i) => i), usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: null } }; }
  async close(): Promise<void> { if (this.stuck) throw new Error('it does not end'); for (const end of [...this.#ending]) end(); if (!this.loaded) return; await this.#time.sleep(ASSUMED.unloadMs); this.loaded = false; this.closes += 1; }
}

export type Policy = { name: 'immediate' } | { name: 'queue'; limits: QueueLimits } | { name: 'reserve'; limits: ReserveLimits };
export const QUEUE_LIMITS: QueueLimits = { maxWaiting: 64, maxPerTask: 24, patienceMs: 60_000 };
export const RESERVE_LIMITS: ReserveLimits = { ...QUEUE_LIMITS, backgroundSlots: 2, exclusivePpm: 150_000, drainAfterMs: 240_000 };
/** Somebody waits for these. The others may take their time. */
const LANE: Readonly<Record<Kind, 'interactive' | 'background'>> = { interactive: 'interactive', embedding: 'interactive', ranking: 'interactive', reasoning: 'background', indexing: 'background', research: 'background' };
export type Experiment = { contextTokens: number; indexBatchSize: number | null; residency: 'adaptive' | 'pinned-coder' };
export type MixedOptions = {
  host: Host; build: boolean; trace: Trace; policy: Policy;
  experiment?: Experiment;
  /** Free memory at a time, as `freeBytes` of the gateway gets it. Null: unreadable, or the machine swaps. */ freeBytes?: (nowMs: number) => number | null;
  /** The reasoner refuses to end. */ stuckUnload?: boolean; maxCostMicros?: number;
  /** The permission ends at this time. */ permittedUntilMs?: number; /** The coder is registered again with other settings at this time. */ replacedAtMs?: number;
  /** This share of the questions and of the long reasoning rests on evidence. Reading it takes `checkMs`, and the gateway reads it three times. */ evidence?: { percent: number; checkMs: number; /** Nobody may use the evidence after this time. */ withdrawnAtMs?: number };
};
export type Outcome = { id: string; kind: Kind; caller: number; end: 'answered' | 'cancelled' | 'refused' | 'failed'; code: string | null; right: boolean; inTime: boolean; waitedMs: number; totalMs: number; firstTokenMs: number | null; cancelMs: number | null; form: 'plain' | 'evidence' | 'none'; times: Times; /** Text that the caller saw before the call ended without a result. */ provisional: boolean };
export type MixedReport = {
  schemaVersion: 'axal.mixed-load/1'; /** Never `measured`. */ origin: 'simulated'; hostId: string; build: boolean; callers: number; policy: Policy['name']; traceDigest: Sha256Digest; capacityBytes: number; simulatedMs: number;
  experiment: Experiment; planned: number; accepted: number; acceptedPerHour: number; deadlineMisses: number;
  byKind: Record<Kind, { planned: number; accepted: number; waitedMs: Percentiles; firstTokenMs: Percentiles; /** From the arrival, measured at the event and not computed from the answer. */ adapterTokenMs: Percentiles; visibleMs: Percentiles; totalMs: Percentiles; deadlineMisses: number }>; codes: Record<string, number>;
  /** Interactive work that ended without a result in time, for whatever reason. */ interactiveMissed: number; /** The caller with the lowest accepted share of interactive work, in parts per million. Null without such work. */ worstCallerPpm: number | null;
  /** Reasoning and index work that ended in time with a result, right or wrong. */ backgroundFinished: number; provisional: number; /** Answered chats without one of the two times. Has to be zero. */ missingTimes: number; /** Text that the caller saw before the last check of its evidence. Has to be zero. */ earlyDeliveries: number;
  cancelMs: Percentiles; peakResidentBytes: number; loads: number; evictions: number; /** Calls that somebody waited for and that ended with a runtime. Has to be zero. */ lostCalls: number; longestQueue: number;
  ledger: { attempts: number; open: number; settledTwice: number }; leftResident: number; /** Memory still charged for models that are gone. Has to be zero. */ leakedBytes: number; billedMicros: number; /** Calls whose cost nobody knows. Then no price for each accepted task is given. */ unknownBills: number; microsPerAccepted: number | null; outcomes: Outcome[]; digest: Sha256Digest;
  /** Per-attempt simulated energy from rated power. The benchmark has no host power readings. */ energy: { estimatedMwh: number | null; measuredMwh: null };
};

const entryOf = (id: string, peakBytes: number, capabilities: ModelEntry['capabilities'], parallel: number): ModelEntry => ({
  id, locality: 'synthetic', source: null, weightsDigest: syntheticDigest(id), quantization: 'none', templateDigest: null, runtime: { name: 'synthetic', version: '1' }, license: { spdx: 'none', evidenceDigest: digestOf('synthetic'), commercialUse: 'permitted', decisionId: 'dec_synthetic1', expiresAt: null },
  capabilities, contextTokens: 32_768, maxOutputTokens: 4096, parallel, memory: { peakBytes, basis: 'projected' }, power: { milliwatts: 140_000, basis: 'rated_maximum' }, embeddingDimensions: capabilities.includes('embed') ? 2 : null, rateCard: { id: 'simulated', version: 1 },
});
const START = Date.UTC(2026, 11, 24, 13);

export async function simulate(o: MixedOptions): Promise<MixedReport> {
  const { host, trace } = o; const tiers = loadTiers();
  const experiment: Experiment = { contextTokens: 32_768, indexBatchSize: null, residency: 'adaptive', ...o.experiment };
  const { contextTokens, indexBatchSize, residency } = experiment;
  if (!Number.isInteger(contextTokens) || contextTokens < 2048 || contextTokens > 32_768 || (indexBatchSize !== null && (!Number.isInteger(indexBatchSize) || indexBatchSize < 1 || indexBatchSize > 8)) || !['adaptive', 'pinned-coder'].includes(residency)) throw new AxalError('CONFIG_INVALID', 'invalid mixed-load experiment');
  if (!host.runsModels || host.memoryGiB === null) throw new AxalError('MEMORY_UNKNOWN', 'nobody knows how much memory models may use here');
  const capacityBytes = modelBytesAllowed(host.memoryGiB * 2 ** 30, o.build, tiers.assumptions);
  const time = new VirtualTime(START); const clock: Clock = time; const items = new Map(trace.items.map((i) => [i.id, i])), marks = new Map<string, Mark>(trace.items.map((i) => [i.id, { load: null, generating: null, token: null, generated: null, checks: [], seen: null }])), mark = (id: string): Mark => marks.get(id)!; const load: Load = { active: o.build ? 1 : 0 };
  if (items.size !== trace.items.length) throw new AxalError('CONFIG_INVALID', 'a mixed-load request id appears more than once');
  const db = openDatabase(':memory:', { clock });
  const account = new HostMemory(db, { hostId: host.id, capacityBytes, clock, machine: { boot: 'simulated', space: 'simulated', pid: 1, started: () => 'simulated', alive: () => true } });
  const ledger = new BudgetLedger(db, { project: 'studioos-engineering', policyVersion: 'policy-simulated', clock, isAuthentic: () => true });
  const hourly = hourlyCost(tiers.purchase, 160);
  const rates: RateCard = { id: 'simulated', version: 1, currency: 'USD', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-12-01T00:00:00.000Z', maxInputTokens: null, source: 'assumption of bench/hardware/tiers.json', evidenceDigest: digestOf(tiers.purchase), rates: { input_tokens: { micros: 0, per: 1 }, output_tokens: { micros: 0, per: 1 }, cached_input_tokens: { micros: 0, per: 1 }, hardware_ms: { micros: Math.ceil(hourly.totalMicros / 3600), per: 1000 }, energy_mwh: { micros: 0, per: 1 } } };
  ledger.addRateCard(rates);
  // One small budget for each piece of work. The ledger reads the whole history of a budget at each step, so one budget for hundreds of calls would be slow.
  const tasks = new Map<string, string>(); const budgetOf = (id: string): string => { let t = tasks.get(id); if (!t) tasks.set(id, t = openBenchBudget(ledger, clock, { name: id, maxCostMicros: o.maxCostMicros ?? 1e9, approver: 'human:simulated', policyVersion: 'policy-simulated', sourceSha: '0'.repeat(40) })); return t; };

  const entries = [entryOf('coder', ASSUMED.coderBytes, ['generate'], 2), entryOf('reasoner', ASSUMED.reasonerBytes, ['reason'], 1), entryOf('embedder', ASSUMED.serverBytes, ['embed'], 4), entryOf('ranker', ASSUMED.serverBytes, ['rerank'], 2)];
  for (const entry of entries) { entry.contextTokens = contextTokens; entry.maxOutputTokens = Math.min(entry.maxOutputTokens, contextTokens); }
  const registry = new ModelRegistry(); const runtimes = new Map<string, TimedRuntime>(); const pins = new Map<string, string>();
  const taskClass = { coder: 'triage', reasoner: 'planning', embedder: 'embedding', ranker: 'reranking' } as const;
  for (const e of entries) {
    const modelDigest = registry.register(e); pins.set(e.id, modelDigest); const managed = e.id === 'reasoner' || (e.id === 'coder' && residency === 'adaptive');
    registry.qualify({ id: `q-${e.id}`, modelId: e.id, modelDigest, taskClass: taskClass[e.id as keyof typeof taskClass], hardwareProfile: host.id, origin: 'synthetic', verdict: 'qualified', suiteDigest: digestOf('s'), reportDigest: digestOf('r'), reviewId: null, sampleSize: 1, acceptedPpm: 1_000_000, latencyP95Ms: null, measuredAt: '2026-12-20T00:00:00.000Z', expiresAt: '2027-12-01T00:00:00.000Z' });
    const r = new TimedRuntime(e, managed, time, load, items, mark, managed ? undefined : digestOf(e.id)); runtimes.set(e.id, r);
    // The servers of the operator run all the time.
    if (!managed) account.declare(e, r);
  }
  runtimes.get('reasoner')!.stuck = o.stuckUnload === true;
  if (o.replacedAtMs !== undefined) time.at(o.replacedAtMs, () => pins.set('coder', 'other settings'));
  const permitted = (): boolean => o.permittedUntilMs === undefined || time.now() < o.permittedUntilMs;
  // Not a part of the trace, so the traces of #144 keep their digests.
  const formOf = (i: Item): Outcome['form'] => (PROFILE[i.kind].firstMs === 0 ? 'none' : o.evidence && Number.parseInt(sha256(`${trace.seed}/${i.id}/evidence`).slice(7, 19), 16) / 2 ** 48 * 100 < o.evidence.percent ? 'evidence' : 'plain');
  const evidence: EvidenceSource = { fetch: async (ids, _scope, signal) => {
    const checks = mark(ids[0]!.slice(2)).checks, check: [number, number | null] = [time.now(), null]; checks.push(check);
    await time.sleep(o.evidence!.checkMs, signal); check[1] = time.now();
    return ids.map((id) => ({ id, text: `simulated evidence for ${id}`, contentDigest: sha256(`simulated evidence for ${id}`), rights: o.evidence!.withdrawnAtMs !== undefined && time.now() >= o.evidence!.withdrawnAtMs ? 'denied' as const : 'permitted' as const, evidenceState: 'verified', sensitivity: 'internal' as const }));
  } };
  const gateway = new InferenceGateway({
    policyVersion: 'policy-simulated', clock, registry, ledger, adapters: runtimes, hardwareProfile: host.id, capacityBytes, host: account, monotonicMs: time.now, evidence, ...(o.freeBytes ? { freeBytes: () => o.freeBytes!(time.now()) } : {}),
    authorizer: { authorize: () => ({ allowed: permitted(), reason: 'simulated', humanReviewed: false, stillValid: permitted }), rightsValid: () => true },
  });
  const queue: Admission<GatewayResult> | null = o.policy.name === 'queue' ? new MixedQueue<GatewayResult>(o.policy.limits, time.now, time.at) : o.policy.name === 'reserve' ? new ReserveQueue<GatewayResult>(o.policy.limits, time.now, time.at) : null;
  /** Does the interactive model still fit beside this one? The account answers for all programs, and the gateway asks it again. */
  const spares = (model: string): boolean => {
    const others = account.residents().filter((x) => x.modelId !== 'coder' && x.modelId !== model && x.kind !== 'managed').reduce((n, x) => n + x.bytes, 0);
    return others + ASSUMED.coderBytes + (model === 'coder' ? 0 : runtimes.get(model)!.managed ? runtimes.get(model)!.entry.memory.peakBytes : 0) <= capacityBytes;
  };

  const outcomes: Outcome[] = []; let peak = 0;
  const requestOf = (i: Item): GatewayRequest => {
    const content = i.kind === 'research' ? `${i.id}${' fact'.repeat(3000)}` : i.id;
    const chat = { kind: 'chat' as const, messages: [{ role: 'user' as const, content }], ...(formOf(i) === 'evidence' ? { evidenceIds: [`e-${i.id}`] } : {}), output: { kind: 'text' as const }, maxOutputTokens: 1000, temperatureMilli: 0, seed: 1 };
    const texts = i.kind === 'indexing' && indexBatchSize !== null ? Array.from({ length: 8 }, (_, j) => `${i.id}/${Math.ceil(8 / indexBatchSize)}/${j}`) : [i.id];
    const [capability, input] = i.kind === 'ranking' ? ['rerank', { kind: 'rerank', query: i.id, documents: ['a', 'b'] }] as const : i.kind === 'embedding' || i.kind === 'indexing' ? ['embed', { kind: 'embed', texts }] as const : [PROFILE[i.kind].model === 'reasoner' ? 'reason' : 'generate', chat] as const;
    return { requestId: i.id, taskId: budgetOf(i.id), taskDigest: digestOf(i.caller), idempotencyKey: `mixed:${i.id}:attempt-1`, attempt: 1, capability, taskClass: taskClass[PROFILE[i.kind].model as keyof typeof taskClass], sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 0, exclude: [], wallMs: 3_600_000, input } as GatewayRequest;
  };
  const one = async (i: Item): Promise<void> => {
    const stop = new AbortController(); let ended = false, cancelledAt: number | null = null, late = false;
    const cancel = (at: number, isLate: boolean): void => time.at(at, () => { if (!ended && cancelledAt === null) { cancelledAt = time.now(); late = isLate; stop.abort(); } });
    if (i.cancelAfterMs !== null) cancel(i.atMs + i.cancelAfterMs, false);
    // Nobody waits for an answer after its deadline.
    cancel(i.deadlineMs, true);
    const p = PROFILE[i.kind], m = mark(i.id), chat = p.firstMs > 0; let admitted: number | null = null;
    const start = async (signal: AbortSignal): Promise<GatewayResult> => {
      const began = time.now(), x = await gateway.run(requestOf(i), signal, chat ? () => { m.seen ??= time.now(); } : undefined);
      if (x.status !== 'refused') admitted = began;
      return x;
    };
    const r: QueueResult<GatewayResult> = queue ? await queue.submit({ id: i.id, taskId: `caller-${i.caller}`, deadlineMs: i.deadlineMs, expectedMs: p.serviceMs[0], needsRoom: runtimes.get(p.model)!.managed, lane: LANE[i.kind], kind: i.kind, spares: () => spares(p.model), pin: () => pins.get(p.model) ?? null, start, signal: stop.signal }) : { by: 'gateway', result: await start(stop.signal), waitedMs: 0 };
    ended = true; const at = time.now(); const g = r.by === 'gateway' ? r.result : null; const answered = g?.status === 'completed';
    const code = late ? 'LATE' : r.by === 'queue' ? r.code : g!.status === 'completed' ? null : g!.code;
    const right = answered && (g.output.kind === 'text' ? g.output.text === 'right' : i.right);
    // A runtime loads for the call that found it empty, and that call waited for all of it.
    const loaded = runtimes.get(p.model)!.lastLoad, form = formOf(i), last = form === 'evidence' ? m.checks[2] : undefined;
    if (admitted !== null && loaded && loaded[0] >= admitted && loaded[1] <= (m.generating ?? at)) m.load = loaded[1] - loaded[0];
    const times: Times = { arrivedMs: i.atMs, admittedMs: admitted, loadMs: m.load, generatingMs: m.generating, adapterTokenMs: m.token, generatedMs: m.generated, checkMs: last && last[1] !== null ? [last[0], last[1]] : null, visibleMs: m.seen ?? (answered ? at : null), deliveredMs: at };
    outcomes.push({ form, times, provisional: !answered && m.seen !== null, id: i.id, kind: i.kind, caller: i.caller, end: answered ? 'answered' : cancelledAt !== null ? 'cancelled' : g?.status === 'failed' ? 'failed' : 'refused', code, right, inTime: at <= i.deadlineMs, waitedMs: r.waitedMs, totalMs: at - i.atMs, firstTokenMs: answered && g.timeToFirstTokenMs !== null ? at - i.atMs - (workMs.get(i.id) ?? 0) + g.timeToFirstTokenMs : null, cancelMs: cancelledAt === null ? null : at - cancelledAt });
    queue?.wake();
  };
  // The wall time of a call includes loading, so the first text comes that much later.
  const workMs = new Map<string, number>();
  for (const r of runtimes.values()) { const chat = r.chat.bind(r); r.chat = async (q, s, t) => { const began = time.now(); const x = await chat(q, s, t); workMs.set(q.requestId, time.now() - began); return x; }; }
  for (const i of trace.items) time.at(i.atMs, () => { void one(i); });
  await time.run(() => { peak = Math.max(peak, account.usedBytes()); });
  if (outcomes.length !== trace.items.length) throw new AxalError('SIMULATION_INCOMPLETE', 'the mixed trace did not record every arrival');

  const attempts = ledger.attempts(); const accepted = outcomes.filter((x) => x.right && x.inTime);
  const billedMicros = attempts.reduce((n, a) => n + (a.billedMicros ?? 0), 0);
  const simulatedMs = outcomes.reduce((end, row) => Math.max(end, row.times.deliveredMs), Math.max(1, trace.durationMs));
  const managed = [...runtimes.values()].filter((r) => r.managed), sum = (f: (r: TimedRuntime) => number): number => managed.reduce((n, r) => n + f(r), 0);
  outcomes.sort((a, b) => (a.id < b.id ? -1 : 1));
  const of = (k: Kind) => outcomes.filter((x) => x.kind === k), codes: Record<string, number> = {};
  for (const x of outcomes) { const c = x.code ?? (x.inTime ? (x.right ? 'ACCEPTED' : 'WRONG') : 'LATE'); codes[c] = (codes[c] ?? 0) + 1; }
  const shares = Array.from({ length: trace.callers }, (_, c) => of('interactive').filter((x) => x.caller === c)).filter((x) => x.length).map((x) => Math.round((x.filter((y) => y.right && y.inTime).length * 1e6) / x.length));
  const unknownBills = attempts.filter((a) => a.state !== 'released' && a.billedMicros === null).length;
  const energy = attempts.filter((a) => a.startedAt !== null && a.state !== 'released').map((a) => a.usage?.energy_mwh ?? null);
  const missed = (x: Outcome): boolean => !x.inTime || x.code === 'LATE' || x.code === 'TOO_LATE';
  const byKind = Object.fromEntries(KINDS.map((kind) => {
    const rows = of(kind);
    return [kind, {
      planned: rows.length, accepted: rows.filter((x) => x.right && x.inTime).length, deadlineMisses: rows.filter(missed).length,
      waitedMs: percentiles(rows.map((x) => x.waitedMs)), firstTokenMs: percentiles(rows.flatMap((x) => x.firstTokenMs ?? [])),
      adapterTokenMs: percentiles(rows.flatMap((x) => x.times.adapterTokenMs === null ? [] : x.times.adapterTokenMs - x.times.arrivedMs)),
      visibleMs: percentiles(rows.flatMap((x) => x.form === 'none' || x.times.visibleMs === null ? [] : x.times.visibleMs - x.times.arrivedMs)),
      totalMs: percentiles(rows.map((x) => x.totalMs)),
    }];
  })) as MixedReport['byKind'];
  const body = {
    schemaVersion: 'axal.mixed-load/1' as const, origin: 'simulated' as const, hostId: host.id, build: o.build, callers: trace.callers, policy: o.policy.name, traceDigest: trace.digest, capacityBytes, simulatedMs, experiment,
    planned: trace.items.length, accepted: accepted.length, acceptedPerHour: Math.round((accepted.length * 3_600_000 * 10) / simulatedMs) / 10,
    deadlineMisses: outcomes.filter(missed).length, byKind,
    interactiveMissed: of('interactive').filter((x) => x.end !== 'answered' || !x.inTime).length, worstCallerPpm: shares.length ? Math.min(...shares) : null, backgroundFinished: outcomes.filter((x) => LANE[x.kind] === 'background' && x.end === 'answered' && x.inTime).length,
    provisional: outcomes.filter((x) => x.provisional).length, missingTimes: outcomes.filter((x) => x.form !== 'none' && x.end === 'answered' && (x.times.adapterTokenMs === null || x.times.visibleMs === null)).length,
    earlyDeliveries: outcomes.filter((x) => x.form === 'evidence' && x.times.visibleMs !== null && (x.times.checkMs === null || x.times.visibleMs < x.times.checkMs[1])).length,
    codes: Object.fromEntries(Object.entries(codes).sort()), cancelMs: percentiles(outcomes.flatMap((x) => x.cancelMs ?? [])), peakResidentBytes: peak, loads: sum((r) => r.loads), evictions: sum((r) => r.closes), lostCalls: sum((r) => r.lost), longestQueue: queue?.longest ?? 0,
    ledger: { attempts: attempts.length, open: attempts.filter((a) => a.state === 'reserved' || a.state === 'unresolved').length, settledTwice: attempts.length - new Set(attempts.map((a) => a.idempotencyKey)).size },
    leftResident: account.usedBytes(), leakedBytes: account.usedBytes() - [...runtimes.values()].filter((r) => r.loaded || !r.managed).reduce((n, r) => n + r.entry.memory.peakBytes, 0), billedMicros, unknownBills, microsPerAccepted: accepted.length && !unknownBills ? Math.ceil(billedMicros / accepted.length) : null, outcomes,
    energy: { estimatedMwh: energy.length && energy.every((mwh) => mwh !== null) ? energy.reduce((a, b) => a + b, 0) : null, measuredMwh: null },
  };
  return { ...body, digest: digestOf(body) };
}

export type Comparison = {
  callers: number; build: boolean; traceDigest: Sha256Digest; immediate: MixedReport; queue: MixedReport; reserve: MixedReport; /** Pieces of work that only one of the two first ways completed. */ onlyImmediate: number; onlyQueue: number;
  /** Kinds where the queue is worse than immediate refusal, also when the total got better. */ worseKinds: Kind[]; /** The same for the reserve. */ worseWithReserve: Kind[];
  /** Accepted interactive work as a share of what immediate refusal gives, in parts per million. Null when that is zero. */ interactivePpm: { queue: number | null; reserve: number | null };
};
export type CompareOptions = { limits?: QueueLimits; reserve?: ReserveLimits; evidence?: MixedOptions['evidence']; experiment?: Experiment };
/** All ways get exactly the same work. */
export async function compare(host: Host, build: boolean, trace: Trace, options: CompareOptions = {}): Promise<Comparison> {
  const common = { host, build, trace, ...(options.evidence ? { evidence: options.evidence } : {}), ...(options.experiment ? { experiment: options.experiment } : {}) };
  const immediate = await simulate({ ...common, policy: { name: 'immediate' } }), queue = await simulate({ ...common, policy: { name: 'queue', limits: options.limits ?? QUEUE_LIMITS } }), reserve = await simulate({ ...common, policy: { name: 'reserve', limits: options.reserve ?? RESERVE_LIMITS } });
  const good = (r: MixedReport): Set<string> => new Set(r.outcomes.filter((x) => x.right && x.inTime).map((x) => x.id)), a = good(immediate), b = good(queue);
  const worse = (r: MixedReport): Kind[] => KINDS.filter((k) => r.byKind[k].accepted < immediate.byKind[k].accepted), base = immediate.byKind.interactive.accepted;
  const share = (r: MixedReport): number | null => (base === 0 ? null : Math.round((r.byKind.interactive.accepted * 1e6) / base));
  return { callers: trace.callers, build, traceDigest: trace.digest, immediate, queue, reserve, onlyImmediate: [...a].filter((x) => !b.has(x)).length, onlyQueue: [...b].filter((x) => !a.has(x)).length, worseKinds: worse(queue), worseWithReserve: worse(reserve), interactivePpm: { queue: share(queue), reserve: share(reserve) } };
}
export function table(hostId: string, all: readonly Comparison[]): string {
  const time = (p: Percentiles): string => (p.p95 === null ? 'unknown' : `${(p.p95 / 1000).toFixed(1)} s`);
  const row = (c: Comparison, r: MixedReport): string => `| ${c.callers} | ${c.build ? 'yes' : 'no'} | ${r.policy} | ${r.accepted} of ${r.planned} | ${r.acceptedPerHour} | ${KINDS.map((k) => `${r.byKind[k].accepted}/${r.byKind[k].planned}`).join(' | ')} | ${time(r.byKind.interactive.visibleMs)} | ${r.deadlineMisses} | ${(r.peakResidentBytes / 1e9).toFixed(0)} of ${(r.capacityBytes / 1e9).toFixed(0)} GB | ${r.evictions} | ${r.microsPerAccepted === null ? 'unknown' : `$${(r.microsPerAccepted / 1e6).toFixed(3)}`} |`;
  return [`**${hostId} simulation**`, '', `| Callers | Build | Admission | Accepted | Per hour | ${KINDS.join(' | ')} | Interactive first visible text, p95 | Deadline misses | Peak memory | Unloads | Cost per accepted |`, `| ${Array(10 + KINDS.length).fill('---').join(' | ')} |`, ...all.flatMap((c) => [row(c, c.immediate), row(c, c.queue), row(c, c.reserve)])].join('\n');
}

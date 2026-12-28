/**
 * Mixed work on one computer, in simulated time (#144). The gateway, its memory governor, the account of the host and
 * the ledger are the real ones. The models are scripts, and their speed is an assumption. So a result compares ways to
 * admit work under these assumptions. It is no measurement of a machine or a model.
 */
import { AxalError, digestOf, openDatabase, sha256, type Clock, type Sha256Digest } from '#shared';
import { HostMemory, InferenceGateway, ModelRegistry, syntheticDigest, type ChatRequest, type ChatResult, type GatewayRequest, type GatewayResult, type ModelAdapter, type ModelEntry, type RuntimeIdentity } from '../../src/inference/index.ts';
import { BudgetLedger, percentiles, type Percentiles, type RateCard } from '../../src/ledger/index.ts';
import { hourlyCost, loadTiers, modelBytesAllowed, type Host } from '../hardware/plan.ts';
import { openBenchBudget } from './budget.ts';
import { MixedQueue, type QueueLimits, type QueueResult } from './mixed-queue.ts';

export const KINDS = ['interactive', 'embedding', 'ranking', 'reasoning', 'indexing'] as const;
export type Kind = (typeof KINDS)[number];
/** All durations are assumptions. They were chosen before the first run, and no result changed them. */
export const PROFILE: Readonly<Record<Kind, { model: string; firstMs: number; serviceMs: readonly [number, number]; deadlineMs: number; everyMs: number; burst: number; rightPercent: number }>> = {
  interactive: { model: 'coder', firstMs: 800, serviceMs: [4000, 12_000], deadlineMs: 30_000, everyMs: 60_000, burst: 1, rightPercent: 80 },
  embedding: { model: 'embedder', firstMs: 0, serviceMs: [200, 400], deadlineMs: 10_000, everyMs: 120_000, burst: 4, rightPercent: 100 },
  ranking: { model: 'ranker', firstMs: 0, serviceMs: [300, 700], deadlineMs: 10_000, everyMs: 120_000, burst: 1, rightPercent: 95 },
  reasoning: { model: 'reasoner', firstMs: 3000, serviceMs: [60_000, 180_000], deadlineMs: 900_000, everyMs: 600_000, burst: 1, rightPercent: 70 },
  indexing: { model: 'embedder', firstMs: 0, serviceMs: [3000, 6000], deadlineMs: 1_800_000, everyMs: 900_000, burst: 12, rightPercent: 100 },
};
export const ASSUMED = { coderBytes: 10e9, reasonerBytes: 30e9, serverBytes: 1.5e9, loadMsPerGB: 500, unloadMs: 1500, stopMs: 400, /** Each other call on the machine makes a new one this much slower, and so does a build. */ slowerPercent: 40, cancelPercent: 5 } as const;

export type Item = { id: string; caller: number; kind: Kind; atMs: number; serviceMs: number; deadlineMs: number; right: boolean; cancelAfterMs: number | null; fails: boolean };
export type Trace = { seed: string; callers: number; durationMs: number; items: Item[]; digest: Sha256Digest };
/** The same seed gives the same work. It does not depend on how the work is admitted, so two ways can be compared pair by pair. */
export function makeTrace(seed: string, callers: number, durationMs: number, failPercent = 0): Trace {
  const items: Item[] = [];
  for (let caller = 0; caller < callers; caller++) for (const kind of KINDS) {
    const p = PROFILE[kind]; let n = 0;
    const draw = (what: string): number => Number.parseInt(sha256([seed, caller, kind, n, what].join('/')).slice(7, 19), 16) / 2 ** 48;
    for (let at = Math.floor(draw('start') * p.everyMs); at < durationMs; at += Math.floor(p.everyMs * (0.5 + draw('gap')))) {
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
/** A runtime in simulated time. A managed one loads on its first call and keeps its memory until it is closed. */
class TimedRuntime implements ModelAdapter {
  readonly residence?: string; loaded = false; loads = 0; closes = 0; calls = 0; stuck = false; working = 0; lost = 0;
  readonly #ending = new Set<() => void>();
  readonly entry: ModelEntry; readonly managed: boolean; readonly #time: VirtualTime; readonly #load: Load; readonly #items: ReadonlyMap<string, Item>;
  constructor(entry: ModelEntry, managed: boolean, time: VirtualTime, load: Load, items: ReadonlyMap<string, Item>, readonlyName?: string) { this.entry = entry; this.managed = managed; this.#time = time; this.#load = load; this.#items = items; if (readonlyName) this.residence = readonlyName; }
  async describe(signal: AbortSignal): Promise<RuntimeIdentity> {
    if (this.managed && !this.loaded) { this.loads += 1; this.loaded = true; await this.#time.sleep(Math.round((this.entry.memory.peakBytes / 1e9) * ASSUMED.loadMsPerGB), signal); }
    const e = this.entry; return { runtime: 'synthetic', runtimeVersion: '1', weightsDigest: e.weightsDigest, templateDigest: null, contextTokens: e.contextTokens, locality: 'synthetic' };
  }
  async #work(id: string, signal: AbortSignal): Promise<Item> {
    const item = this.#items.get(id)!; this.calls += 1;
    const slower = 1 + (ASSUMED.slowerPercent / 100) * this.#load.active; this.#load.active += 1; this.working += 1;
    // The end of a process ends every call in it, also one that somebody still waits for.
    const gone = new AbortController(), end = (): void => { if (!signal.aborted) this.lost += 1; gone.abort(); }; this.#ending.add(end);
    try {
      await this.#time.sleep(Math.round(item.serviceMs * slower), AbortSignal.any([signal, gone.signal]));
      if (item.fails) throw new AxalError('ADAPTER_UNAVAILABLE', 'scripted failure');
      return item;
    } catch (e) { if (gone.signal.aborted) throw new AxalError('ADAPTER_UNAVAILABLE', 'the process ended'); if (signal.aborted) await this.#time.sleep(ASSUMED.stopMs); throw e; } finally { this.#ending.delete(end); this.#load.active -= 1; this.working -= 1; }
  }
  async chat(r: ChatRequest, signal: AbortSignal): Promise<ChatResult> {
    const slower = 1 + (ASSUMED.slowerPercent / 100) * this.#load.active, item = await this.#work(r.requestId, signal);
    return { text: item.right ? 'right' : 'wrong', finishReason: 'stop', usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 100 }, timeToFirstTokenMs: Math.round(PROFILE[item.kind].firstMs * slower), peakMemoryBytes: null };
  }
  async embed(texts: readonly string[], signal: AbortSignal) { await this.#work(texts[0]!, signal); return { vectors: texts.map(() => [1, 0]), usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: null } }; }
  async rerank(query: string, documents: readonly string[], signal: AbortSignal) { await this.#work(query, signal); return { scores: documents.map((_, i) => i), usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: null } }; }
  async close(): Promise<void> { if (this.stuck) throw new Error('it does not end'); for (const end of [...this.#ending]) end(); if (!this.loaded) return; await this.#time.sleep(ASSUMED.unloadMs); this.loaded = false; this.closes += 1; }
}

export type Policy = { name: 'immediate' } | { name: 'queue'; limits: QueueLimits };
export const QUEUE_LIMITS: QueueLimits = { maxWaiting: 64, maxPerTask: 24, patienceMs: 60_000 };
export type MixedOptions = {
  host: Host; build: boolean; trace: Trace; policy: Policy;
  /** Free memory at a time, as `freeBytes` of the gateway gets it. Null: unreadable, or the machine swaps. */ freeBytes?: (nowMs: number) => number | null;
  /** The reasoner refuses to end. */ stuckUnload?: boolean; maxCostMicros?: number;
  /** The permission ends at this time. */ permittedUntilMs?: number; /** The coder is registered again with other settings at this time. */ replacedAtMs?: number;
};
export type Outcome = { id: string; kind: Kind; caller: number; end: 'answered' | 'cancelled' | 'refused' | 'failed'; code: string | null; right: boolean; inTime: boolean; waitedMs: number; totalMs: number; firstTokenMs: number | null; cancelMs: number | null };
export type MixedReport = {
  schemaVersion: 'axal.mixed-load/1'; /** Never `measured`. */ origin: 'simulated'; hostId: string; build: boolean; callers: number; policy: Policy['name']; traceDigest: Sha256Digest; capacityBytes: number; simulatedMs: number;
  planned: number; accepted: number; acceptedPerHour: number; byKind: Record<Kind, { planned: number; accepted: number; waitedMs: Percentiles; firstTokenMs: Percentiles }>; codes: Record<string, number>;
  cancelMs: Percentiles; peakResidentBytes: number; loads: number; evictions: number; /** Calls that somebody waited for and that ended with a runtime. Has to be zero. */ lostCalls: number; longestQueue: number;
  ledger: { attempts: number; open: number; settledTwice: number }; leftResident: number; /** Memory still charged for models that are gone. Has to be zero. */ leakedBytes: number; billedMicros: number; microsPerAccepted: number | null; outcomes: Outcome[]; digest: Sha256Digest;
};

const entryOf = (id: string, peakBytes: number, capabilities: ModelEntry['capabilities'], parallel: number): ModelEntry => ({
  id, locality: 'synthetic', source: null, weightsDigest: syntheticDigest(id), quantization: 'none', templateDigest: null, runtime: { name: 'synthetic', version: '1' }, license: { spdx: 'none', evidenceDigest: digestOf('synthetic'), commercialUse: 'permitted', decisionId: 'dec_synthetic1', expiresAt: null },
  capabilities, contextTokens: 32_768, maxOutputTokens: 4096, parallel, memory: { peakBytes, basis: 'projected' }, power: { milliwatts: 140_000, basis: 'rated_maximum' }, embeddingDimensions: capabilities.includes('embed') ? 2 : null, rateCard: { id: 'simulated', version: 1 },
});
const START = Date.UTC(2026, 11, 24, 13);

export async function simulate(o: MixedOptions): Promise<MixedReport> {
  const { host, trace } = o; const tiers = loadTiers();
  if (!host.runsModels || host.memoryGiB === null) throw new AxalError('MEMORY_UNKNOWN', 'nobody knows how much memory models may use here');
  const capacityBytes = modelBytesAllowed(host.memoryGiB * 2 ** 30, o.build, tiers.assumptions);
  const time = new VirtualTime(START); const clock: Clock = time; const items = new Map(trace.items.map((i) => [i.id, i])); const load: Load = { active: o.build ? 1 : 0 };
  const db = openDatabase(':memory:', { clock });
  const account = new HostMemory(db, { hostId: host.id, capacityBytes, clock, machine: { boot: 'simulated', space: 'simulated', pid: 1, started: () => 'simulated', alive: () => true } });
  const ledger = new BudgetLedger(db, { project: 'studioos-engineering', policyVersion: 'policy-simulated', clock, isAuthentic: () => true });
  const hourly = hourlyCost(tiers.purchase, 160);
  const rates: RateCard = { id: 'simulated', version: 1, currency: 'USD', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-12-01T00:00:00.000Z', maxInputTokens: null, source: 'assumption of bench/hardware/tiers.json', evidenceDigest: digestOf(tiers.purchase), rates: { input_tokens: { micros: 0, per: 1 }, output_tokens: { micros: 0, per: 1 }, cached_input_tokens: { micros: 0, per: 1 }, hardware_ms: { micros: Math.ceil(hourly.totalMicros / 3600), per: 1000 }, energy_mwh: { micros: 0, per: 1 } } };
  ledger.addRateCard(rates);
  // One small budget for each piece of work. The ledger reads the whole history of a budget at each step, so one budget for hundreds of calls would be slow.
  const tasks = new Map<string, string>(); const budgetOf = (id: string): string => { let t = tasks.get(id); if (!t) tasks.set(id, t = openBenchBudget(ledger, clock, { name: id, maxCostMicros: o.maxCostMicros ?? 1e9, approver: 'human:simulated', policyVersion: 'policy-simulated', sourceSha: '0'.repeat(40) })); return t; };

  const entries = [entryOf('coder', ASSUMED.coderBytes, ['generate'], 2), entryOf('reasoner', ASSUMED.reasonerBytes, ['reason'], 1), entryOf('embedder', ASSUMED.serverBytes, ['embed'], 4), entryOf('ranker', ASSUMED.serverBytes, ['rerank'], 2)];
  const registry = new ModelRegistry(); const runtimes = new Map<string, TimedRuntime>(); const pins = new Map<string, string>();
  const taskClass = { coder: 'triage', reasoner: 'planning', embedder: 'embedding', ranker: 'reranking' } as const;
  for (const e of entries) {
    const modelDigest = registry.register(e); pins.set(e.id, modelDigest); const managed = e.id === 'coder' || e.id === 'reasoner';
    registry.qualify({ id: `q-${e.id}`, modelId: e.id, modelDigest, taskClass: taskClass[e.id as keyof typeof taskClass], hardwareProfile: host.id, origin: 'synthetic', verdict: 'qualified', suiteDigest: digestOf('s'), reportDigest: digestOf('r'), reviewId: null, sampleSize: 1, acceptedPpm: 1_000_000, latencyP95Ms: null, measuredAt: '2026-12-20T00:00:00.000Z', expiresAt: '2027-12-01T00:00:00.000Z' });
    const r = new TimedRuntime(e, managed, time, load, items, managed ? undefined : digestOf(e.id)); runtimes.set(e.id, r);
    // The servers of the operator run all the time.
    if (!managed) account.declare(e, r);
  }
  runtimes.get('reasoner')!.stuck = o.stuckUnload === true;
  if (o.replacedAtMs !== undefined) time.at(o.replacedAtMs, () => pins.set('coder', 'other settings'));
  const permitted = (): boolean => o.permittedUntilMs === undefined || time.now() < o.permittedUntilMs;
  const gateway = new InferenceGateway({
    policyVersion: 'policy-simulated', clock, registry, ledger, adapters: runtimes, hardwareProfile: host.id, capacityBytes, host: account, monotonicMs: time.now, ...(o.freeBytes ? { freeBytes: () => o.freeBytes!(time.now()) } : {}),
    authorizer: { authorize: () => ({ allowed: permitted(), reason: 'simulated', humanReviewed: false, stillValid: permitted }), rightsValid: () => true },
  });
  const queue = o.policy.name === 'queue' ? new MixedQueue<GatewayResult>(o.policy.limits, time.now, time.at) : null;

  const outcomes: Outcome[] = []; let peak = 0;
  const requestOf = (i: Item): GatewayRequest => {
    const chat = { kind: 'chat' as const, messages: [{ role: 'user' as const, content: i.id }], output: { kind: 'text' as const }, maxOutputTokens: 1000, temperatureMilli: 0, seed: 1 };
    const [capability, input] = i.kind === 'ranking' ? ['rerank', { kind: 'rerank', query: i.id, documents: ['a', 'b'] }] as const : i.kind === 'embedding' || i.kind === 'indexing' ? ['embed', { kind: 'embed', texts: [i.id] }] as const : [i.kind === 'reasoning' ? 'reason' : 'generate', chat] as const;
    return { requestId: i.id, taskId: budgetOf(i.id), taskDigest: digestOf(i.caller), idempotencyKey: `mixed:${i.id}:attempt-1`, attempt: 1, capability, taskClass: taskClass[PROFILE[i.kind].model as keyof typeof taskClass], sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 0, exclude: [], wallMs: 3_600_000, input } as GatewayRequest;
  };
  const one = async (i: Item): Promise<void> => {
    const stop = new AbortController(); let ended = false, cancelledAt: number | null = null, late = false;
    const cancel = (at: number, isLate: boolean): void => time.at(at, () => { if (!ended && cancelledAt === null) { cancelledAt = time.now(); late = isLate; stop.abort(); } });
    if (i.cancelAfterMs !== null) cancel(i.atMs + i.cancelAfterMs, false);
    // Nobody waits for an answer after its deadline.
    cancel(i.deadlineMs, true);
    const start = (signal: AbortSignal): Promise<GatewayResult> => gateway.run(requestOf(i), signal); const p = PROFILE[i.kind];
    const r: QueueResult<GatewayResult> = queue ? await queue.submit({ id: i.id, taskId: `caller-${i.caller}`, deadlineMs: i.deadlineMs, expectedMs: p.serviceMs[0], needsRoom: runtimes.get(p.model)!.managed, pin: () => pins.get(p.model) ?? null, start, signal: stop.signal }) : { by: 'gateway', result: await start(stop.signal), waitedMs: 0 };
    ended = true; const at = time.now(); const g = r.by === 'gateway' ? r.result : null; const answered = g?.status === 'completed';
    const code = late ? 'LATE' : r.by === 'queue' ? r.code : g!.status === 'completed' ? null : g!.code;
    const right = answered && (g.output.kind === 'text' ? g.output.text === 'right' : i.right);
    outcomes.push({ id: i.id, kind: i.kind, caller: i.caller, end: answered ? 'answered' : cancelledAt !== null ? 'cancelled' : g?.status === 'failed' ? 'failed' : 'refused', code, right, inTime: at <= i.deadlineMs, waitedMs: r.waitedMs, totalMs: at - i.atMs, firstTokenMs: answered && g.timeToFirstTokenMs !== null ? at - i.atMs - (workMs.get(i.id) ?? 0) + g.timeToFirstTokenMs : null, cancelMs: cancelledAt === null ? null : at - cancelledAt });
    queue?.wake();
  };
  // The wall time of a call includes loading, so the first text comes that much later.
  const workMs = new Map<string, number>();
  for (const r of runtimes.values()) { const chat = r.chat.bind(r); r.chat = async (q, s) => { const began = time.now(); const x = await chat(q, s); workMs.set(q.requestId, time.now() - began); return x; }; }
  for (const i of trace.items) time.at(i.atMs, () => { void one(i); });
  await time.run(() => { peak = Math.max(peak, account.usedBytes()); });

  const attempts = ledger.attempts(); const accepted = outcomes.filter((x) => x.right && x.inTime);
  const billedMicros = attempts.reduce((n, a) => n + (a.billedMicros ?? 0), 0); const simulatedMs = Math.max(trace.durationMs, time.now());
  const managed = [...runtimes.values()].filter((r) => r.managed), sum = (f: (r: TimedRuntime) => number): number => managed.reduce((n, r) => n + f(r), 0);
  outcomes.sort((a, b) => (a.id < b.id ? -1 : 1));
  const of = (k: Kind) => outcomes.filter((x) => x.kind === k), codes: Record<string, number> = {};
  for (const x of outcomes) { const c = x.code ?? (x.inTime ? (x.right ? 'ACCEPTED' : 'WRONG') : 'LATE'); codes[c] = (codes[c] ?? 0) + 1; }
  const body = {
    schemaVersion: 'axal.mixed-load/1' as const, origin: 'simulated' as const, hostId: host.id, build: o.build, callers: trace.callers, policy: o.policy.name, traceDigest: trace.digest, capacityBytes, simulatedMs,
    planned: trace.items.length, accepted: accepted.length, acceptedPerHour: Math.round((accepted.length * 3_600_000 * 10) / simulatedMs) / 10,
    byKind: Object.fromEntries(KINDS.map((k) => [k, { planned: of(k).length, accepted: of(k).filter((x) => x.right && x.inTime).length, waitedMs: percentiles(of(k).map((x) => x.waitedMs)), firstTokenMs: percentiles(of(k).flatMap((x) => x.firstTokenMs ?? [])) }])) as MixedReport['byKind'],
    codes: Object.fromEntries(Object.entries(codes).sort()), cancelMs: percentiles(outcomes.flatMap((x) => x.cancelMs ?? [])), peakResidentBytes: peak, loads: sum((r) => r.loads), evictions: sum((r) => r.closes), lostCalls: sum((r) => r.lost), longestQueue: queue?.longest ?? 0,
    ledger: { attempts: attempts.length, open: attempts.filter((a) => a.state === 'reserved' || a.state === 'unresolved').length, settledTwice: attempts.length - new Set(attempts.map((a) => a.idempotencyKey)).size },
    leftResident: account.usedBytes(), leakedBytes: account.usedBytes() - [...runtimes.values()].filter((r) => r.loaded || !r.managed).reduce((n, r) => n + r.entry.memory.peakBytes, 0), billedMicros, microsPerAccepted: accepted.length ? Math.ceil(billedMicros / accepted.length) : null, outcomes,
  };
  return { ...body, digest: digestOf(body) };
}

export type Comparison = { callers: number; build: boolean; traceDigest: Sha256Digest; immediate: MixedReport; queue: MixedReport; /** Pieces of work that only one of the two ways completed. */ onlyImmediate: number; onlyQueue: number; /** Kinds that got worse, also when the total got better. */ worseKinds: Kind[] };
/** Both ways get exactly the same work. */
export async function compare(host: Host, build: boolean, trace: Trace, limits: QueueLimits = QUEUE_LIMITS): Promise<Comparison> {
  const immediate = await simulate({ host, build, trace, policy: { name: 'immediate' } }), queue = await simulate({ host, build, trace, policy: { name: 'queue', limits } });
  const good = (r: MixedReport): Set<string> => new Set(r.outcomes.filter((x) => x.right && x.inTime).map((x) => x.id)), a = good(immediate), b = good(queue);
  return { callers: trace.callers, build, traceDigest: trace.digest, immediate, queue, onlyImmediate: [...a].filter((x) => !b.has(x)).length, onlyQueue: [...b].filter((x) => !a.has(x)).length, worseKinds: KINDS.filter((k) => queue.byKind[k].accepted < immediate.byKind[k].accepted) };
}
export function table(hostId: string, all: readonly Comparison[]): string {
  const time = (p: Percentiles): string => (p.p95 === null ? 'unknown' : `${(p.p95 / 1000).toFixed(1)} s`);
  const row = (c: Comparison, r: MixedReport): string => `| ${c.callers} | ${c.build ? 'yes' : 'no'} | ${r.policy} | ${r.accepted} of ${r.planned} | ${r.acceptedPerHour} | ${KINDS.map((k) => `${r.byKind[k].accepted}/${r.byKind[k].planned}`).join(' | ')} | ${time(r.byKind.interactive.firstTokenMs)} | ${(r.peakResidentBytes / 1e9).toFixed(0)} of ${(r.capacityBytes / 1e9).toFixed(0)} GB | ${r.evictions} | ${r.microsPerAccepted === null ? 'unknown' : `$${(r.microsPerAccepted / 1e6).toFixed(3)}`} |`;
  return [`**${hostId}: simulated, not measured**`, '', `| Callers | Build | Admission | Accepted | Per hour | ${KINDS.join(' | ')} | Interactive first text, p95 | Peak memory | Unloads | Cost per accepted |`, `| ${Array(8 + KINDS.length + 1).fill('---').join(' | ')} |`, ...all.flatMap((c) => [row(c, c.immediate), row(c, c.queue)])].join('\n');
}

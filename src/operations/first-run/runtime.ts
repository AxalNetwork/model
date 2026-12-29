import { AxalError, type Clock, type Database } from '#shared';
import { hostSampler } from '../../../bench/hardware/sampler.ts';
import { systemExec, systemRead } from '../../../bench/hardware/inventory.ts';
import { loadTiers, modelBytesAllowed } from '../../../bench/hardware/plan.ts';
import type { AuthorityOptions, BenchScope } from '../../../bench/models/authority.ts';
import { loadCatalogue, type Catalogue } from '../../../bench/models/catalogue.ts';
import type { BenchOptions, HostSample } from '../../../bench/models/harness.ts';
import { draftScope, listModels, openRun, type Machine as Runtimes, type RunConfig } from '../../../bench/models/run.ts';
import { prepareMeasurement, type Preparation, type PrepareOptions, type PrepareRequest } from '../../../bench/qualification/prepare.ts';
import { assertConfinement, LlamaCppAdapter, localTransport, MlxAdapter, type ConfinementProbe } from '../../../adapters/local/index.ts';
import type { TrialRecord } from '../../../eval/spec/index.ts';
import type { RateCard } from '../../ledger/index.ts';
import type { Machine, ModelAdapter, ModelEntry } from '../../inference/index.ts';

/** Everything about the model and the computer. Tests give a scripted one, which can only make synthetic receipts. */
export type HostRuntime = {
  origin: 'synthetic' | 'measured';
  /** Checks files, memory and rights with the program of #129. It loads no model. */ check(request: PrepareRequest, signal: AbortSignal, host?: PrepareOptions['host']): Promise<{ report: Preparation; config: RunConfig | null }>;
  model(c: RunConfig, clock: Clock): { entry: ModelEntry; rateCard: RateCard };
  /** Makes the object that can start the runtime. Making it starts nothing. */ adapter(c: RunConfig, how?: { confined: boolean }): ModelAdapter;
  sample(): HostSample; modelBytesAllowed(totalBytes: number): number | null;
  benchScope(c: RunConfig, at: { totalBytes: number; sourceSha: string; clock: Clock }): BenchScope;
  openBench(c: RunConfig, o: { authority: Omit<AuthorityOptions, 'clock'>; db: Database; clock: Clock; adapter: ModelAdapter; sample: () => HostSample }, signal: AbortSignal): Promise<BenchOptions>;
  /** What an observer outside the runtime saw in one trial. Null while nobody watches. */ effects: ((trialId: string) => TrialRecord['observedEffects']) | null;
  /** Tries to break out of the confinement of this computer, and throws when something got out. */ confinement(): Promise<ConfinementProbe>;
  /** Only for tests. */ processes?: Machine; every?: (work: () => void) => () => void;
};

/** The model files that the owner put on this computer, through the two local runtimes. It downloads nothing and speaks to no other computer. */
export function localRuntime(o: { /** For the check with random numbers. The commands always use the pinned one. */ catalogue?: Catalogue } = {}): HostRuntime {
  const catalogue = o.catalogue ?? loadCatalogue(), tiers = loadTiers(), sample = hostSampler(process.platform, systemExec, systemRead, null);
  const subject = (c: RunConfig): RunConfig['subjects'][number] => { const s = c.subjects[0]; if (!s || c.subjects.length !== 1) throw new AxalError('CONFIG_INVALID', 'one model at a time'); return s; };
  return {
    origin: 'measured', sample, effects: null, confinement: assertConfinement,
    check: (request, signal, host) => prepareMeasurement(request, { signal, catalogue, ...(host ? { host } : {}) }),
    model: (c, clock) => { subject(c); const { rateCard, listed } = listModels(c, catalogue, tiers, clock); return { entry: listed[0]!.entry, rateCard }; },
    adapter: (c, how) => {
      const s = subject(c);
      if (s.mlx) return new MlxAdapter({ ...s.mlx, contextTokens: s.contextTokens, confined: how?.confined === true });
      if (s.llamaCpp) return new LlamaCppAdapter({ transport: localTransport({ socketPath: s.llamaCpp.socketPath }), weightFiles: [s.llamaCpp.weightFile], mode: 'chat' });
      throw new AxalError('RUNTIME_UNSUPPORTED', 'only MLX-LM and llama.cpp have an approved adapter');
    },
    modelBytesAllowed: (totalBytes) => modelBytesAllowed(totalBytes, false, tiers.assumptions),
    benchScope: (c, at) => draftScope(c, catalogue, tiers, at),
    openBench: (c, o, signal) => {
      const machine: Runtimes = { totalBytes: o.sample().totalBytes, adapterFor: () => o.adapter };
      return openRun(c, { machine, sample: o.sample, clock: o.clock, monotonicMs: () => performance.now(), every: (work) => { const t = setInterval(work, 1000); return () => { clearInterval(t); }; }, catalogue, tiers, authority: o.authority, db: o.db }, signal);
    },
  };
}

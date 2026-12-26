import { readFileSync } from 'node:fs';
import { AxalError } from '#shared';
import { energyRate, hardwareRate } from '../../src/ledger/index.ts';
import { blockers, bytesOf, modelOf, type Artifact, type CandidateModel, type Catalogue } from '../models/catalogue.ts';

export type Host = { id: string; name: string; status: 'not_inventoried' | 'option' | 'conditional'; memoryGiB: number | null; bandwidthGBs: number | null; runsModels: boolean; evidence: string };
export type Assumptions = { osBytes: number; buildBytes: number; headroomPercent: number; gpuShareSmallPercent: number; gpuShareLargePercent: number; gpuShareLargeAboveGiB: number; runtimeOverheadPercent: number; note: string };
export type Purchase = { hostId: string; currency: string; priceMicros: number; residualMicros: number; months: number; powerMilliwatts: number; microsPerKwh: number; evidence: string };
export type Tiers = { schemaVersion: 'axal.tiers/1'; collectedAt: string; hosts: Host[]; assumptions: Assumptions; purchase: Purchase };
export const loadTiers = (): Tiers => JSON.parse(readFileSync(new URL('./tiers.json', import.meta.url), 'utf8')) as Tiers;

export const CONTEXTS = [8192, 32_768] as const;
export type Load = { contextTokens: number; parallel: number; build: boolean };

/** 16-bit keys and values for every cached token of every parallel call. */
export const cacheBytes = (m: Pick<CandidateModel, 'kv'>, contextTokens: number, parallel: number): number => 2 * m.kv.layers * m.kv.heads * m.kv.headDim * 2 * contextTokens * parallel;
/** Projected peak of the model process: all weights stay resident, however few parameters are active. */
export const peakBytes = (m: Pick<CandidateModel, 'kv'>, weights: number, load: Pick<Load, 'contextTokens' | 'parallel'>, a: Assumptions): number =>
  weights + cacheBytes(m, load.contextTokens, load.parallel) + Math.ceil((weights * a.runtimeOverheadPercent) / 100);

const limits = (total: number, a: Assumptions): { limitBytes: number; gpuBytes: number } => ({
  limitBytes: Math.floor((total * (100 - a.headroomPercent)) / 100),
  gpuBytes: Math.floor((total * (total > a.gpuShareLargeAboveGiB * 2 ** 30 ? a.gpuShareLargePercent : a.gpuShareSmallPercent)) / 100),
});
/** Bytes that all models together may use on a machine with this much memory. */
export function modelBytesAllowed(totalBytes: number, build: boolean, a: Assumptions): number {
  const { limitBytes, gpuBytes } = limits(totalBytes, a);
  return Math.max(0, Math.min(gpuBytes, limitBytes - a.osBytes - (build ? a.buildBytes : 0)));
}

export type Fit = { needBytes: number; limitBytes: number; fits: boolean; reason: 'FITS' | 'MEMORY_UNKNOWN' | 'NO_MODELS_HERE' | 'OVER_GPU_SHARE' | 'OVER_HEADROOM' };
/** Whether models of the given sizes run together on ONE machine. Memory of other machines never counts. */
export function fit(host: Host, modelBytes: readonly number[], build: boolean, a: Assumptions): Fit {
  const models = modelBytes.reduce((n, b) => n + b, 0);
  const needBytes = models + a.osBytes + (build ? a.buildBytes : 0);
  if (host.memoryGiB === null) return { needBytes, limitBytes: 0, fits: false, reason: 'MEMORY_UNKNOWN' };
  if (!host.runsModels) return { needBytes, limitBytes: 0, fits: false, reason: 'NO_MODELS_HERE' };
  const { limitBytes, gpuBytes: gpu } = limits(host.memoryGiB * 2 ** 30, a);
  const reason = needBytes > limitBytes ? 'OVER_HEADROOM' : models > gpu ? 'OVER_GPU_SHARE' : 'FITS';
  return { needBytes, limitBytes, fits: reason === 'FITS', reason };
}

/** Speed that memory bandwidth allows at best: one token reads every active weight once. Real speed is lower. */
export function decodeCeiling(host: Host, m: CandidateModel, weights: number): number | null {
  if (host.bandwidthGBs === null || m.activeParameters === null) return null;
  return Math.floor((host.bandwidthGBs * 1e9) / (weights * (m.activeParameters / m.parameters)));
}

export type MatrixRow = { artifact: Artifact; model: CandidateModel; host: Host; load: Load; peakBytes: number; fit: Fit; blockers: string[] };
export function matrix(c: Catalogue, t: Tiers): MatrixRow[] {
  const out: MatrixRow[] = [];
  for (const host of t.hosts) for (const artifact of c.artifacts) for (const contextTokens of CONTEXTS) for (const parallel of [1, 2]) for (const build of [false, true]) {
    const model = modelOf(c, artifact);
    const peak = peakBytes(model, bytesOf(artifact), { contextTokens, parallel }, t.assumptions);
    out.push({ artifact, model, host, load: { contextTokens, parallel, build }, peakBytes: peak, fit: fit(host, [peak], build, t.assumptions), blockers: blockers(c, artifact) });
  }
  return out;
}

/** Cost of one hour of real use. Idle time makes every used hour more expensive, so use is an input. */
export function hourlyCost(p: Purchase, productiveHoursPerMonth: number): { hardwareMicros: number; energyMicros: number; totalMicros: number } {
  if (productiveHoursPerMonth < 1) throw new AxalError('PLAN_INVALID', 'a machine that is never used has no hourly cost');
  const h = hardwareRate({ purchaseMicros: p.priceMicros, residualMicros: p.residualMicros, months: p.months, productiveHoursPerMonth });
  const hardwareMicros = Math.ceil((h.micros * 3_600_000) / h.per);
  const energyMicros = Math.ceil((p.powerMilliwatts * energyRate(p.microsPerKwh).micros) / 1_000_000);
  return { hardwareMicros, energyMicros, totalMicros: hardwareMicros + energyMicros };
}

export type Price = { inputMicrosPerMTok: number; outputMicrosPerMTok: number };
/** Output speed at which local and hosted cost the same, when `inputPerOutput` input tokens accompany each output token. */
export function breakEvenTokensPerSecond(hourlyMicros: number, price: Price, inputPerOutput: number): number {
  const perOutputToken = (price.outputMicrosPerMTok + inputPerOutput * price.inputMicrosPerMTok) / 1e6;
  return hourlyMicros / perOutputToken / 3600;
}
export const transferSeconds = (bytes: number, megabitsPerSecond: number): number => Math.ceil((bytes * 8) / (megabitsPerSecond * 1e6));

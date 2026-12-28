import { digestOf, type Sha256Digest } from '#shared';
import type { Capability, GatewayCode, Sensitivity, TaskClass } from './contract.ts';
import type { Specialty } from './specialty.ts';
import type { ModelEntry, ModelRegistry, Qualification } from './registry.ts';

export type RouteRequest = {
  capability: Capability; needsImages: boolean; taskClass: TaskClass; specialty?: Specialty; sensitivity: Sensitivity;
  /** An estimate for the context check, and an upper bound for the price. */
  inputTokens: number; inputTokensMax: number; maxOutputTokens: number; minAcceptedPpm: number; exclude: readonly string[];
  /** The only models that the permission covers. Absent means all. */
  models?: readonly string[];
};
/** Facts about the machine and its policy at the moment of routing. */
export type RouteFacts = {
  policyVersion: string; now: string; hardwareProfile: string;
  /** Memory for models after the operating system, builds and headroom. Null when unknown, which refuses. */
  capacityBytes: number | null;
  hasAdapter: (modelId: string) => boolean;
  rightsValid: (entry: ModelEntry) => boolean;
  /** Worst-case cost of this request in micro-units, or null when it has no price. */
  price: (entry: ModelEntry, inputTokens: number, outputTokens: number) => number | null;
  hostedAllowed: boolean;
};
export type RouteDecision = {
  policyVersion: string; modelId: string | null; modelDigest: Sha256Digest | null; qualificationId: string | null; expectedMicros: number | null;
  reason: string;
  /** Every registered model with everything that ruled it out. An empty list means that it was eligible. */
  considered: { modelId: string; refusals: GatewayCode[] }[];
  digest: Sha256Digest;
};

/** What is wrong with this evidence now. The gateway asks again before and after the work. */
export function qualificationRefusals(q: Qualification | undefined, digest: Sha256Digest, now: string, minAcceptedPpm: number): GatewayCode[] {
  if (!q || q.verdict !== 'qualified') return ['UNQUALIFIED'];
  const out: GatewayCode[] = [];
  if (q.modelDigest !== digest || q.expiresAt <= now || q.measuredAt > now) out.push('QUALIFICATION_STALE');
  if (q.acceptedPpm < minAcceptedPpm) out.push('QUALITY_TOO_LOW');
  return out;
}

function refusals(r: RouteRequest, f: RouteFacts, m: { entry: ModelEntry; digest: Sha256Digest }, q: Qualification | undefined, price: number | null): GatewayCode[] {
  const e = m.entry;
  const out: GatewayCode[] = [];
  const when = (bad: boolean, code: GatewayCode): void => { if (bad) out.push(code); };
  // Trust.
  when(r.models !== undefined && !r.models.includes(e.id), 'NOT_AUTHORIZED');
  when(r.exclude.includes(e.id), 'EXCLUDED');
  when(e.locality === 'hosted' && !f.hostedAllowed, 'HOSTED_DISABLED');
  when(r.sensitivity === 'restricted' || (e.locality === 'hosted' && r.sensitivity !== 'public'), 'SENSITIVITY_REFUSED');
  when(e.license.commercialUse !== 'permitted' || e.license.evidenceDigest === null || e.license.decisionId === null || !f.rightsValid(e), 'RIGHTS_MISSING');
  when(e.license.expiresAt !== null && e.license.expiresAt <= f.now, 'RIGHTS_EXPIRED');
  // Task.
  when(!e.capabilities.includes(r.capability) || (r.needsImages && !e.capabilities.includes('image_input')), 'UNSUPPORTED_CAPABILITY');
  out.push(...qualificationRefusals(q, m.digest, f.now, r.minAcceptedPpm));
  // Resources.
  when(r.inputTokens + r.maxOutputTokens > e.contextTokens, 'CONTEXT_EXCEEDED');
  when(r.maxOutputTokens > e.maxOutputTokens, 'OUTPUT_LIMIT_EXCEEDED');
  when(e.locality !== 'hosted' && (f.capacityBytes === null || e.memory.peakBytes > f.capacityBytes), 'INSUFFICIENT_MEMORY');
  when(price === null, 'RATE_MISSING');
  when(!f.hasAdapter(e.id), 'ADAPTER_MISSING');
  return out;
}

/**
 * Pure and deterministic. Trust and ability filter first. Among the models that pass, the cheapest wins,
 * then the fastest, then the most accurate, then the lowest id.
 */
export function route(r: RouteRequest, registry: ModelRegistry, f: RouteFacts): RouteDecision {
  const all = registry.models().map((m) => {
    const q = registry.latest(m.entry.id, r.taskClass, f.hardwareProfile, r.specialty);
    const price = f.price(m.entry, r.inputTokensMax, r.maxOutputTokens);
    return { ...m, q, price, refusals: refusals(r, f, m, q, price) };
  });
  const eligible = all.filter((m) => m.refusals.length === 0).sort((a, b) =>
    a.price! - b.price! || (a.q!.latencyP95Ms ?? Number.MAX_SAFE_INTEGER) - (b.q!.latencyP95Ms ?? Number.MAX_SAFE_INTEGER) || b.q!.acceptedPpm - a.q!.acceptedPpm || (a.entry.id < b.entry.id ? -1 : 1));
  const best = eligible[0];
  const body = {
    policyVersion: f.policyVersion, modelId: best?.entry.id ?? null, modelDigest: best?.digest ?? null, qualificationId: best?.q?.id ?? null, expectedMicros: best?.price ?? null,
    reason: best ? `lowest cost of ${eligible.length} eligible of ${all.length} registered` : `none of ${all.length} registered models is eligible`,
    considered: all.map((m) => ({ modelId: m.entry.id, refusals: m.refusals })),
  };
  return { ...body, digest: digestOf([r, body]) };
}

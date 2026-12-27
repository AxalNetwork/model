import { AxalError, parseUtc, type Clock } from '../contracts.ts';
import { CONTROLS } from './controls.ts';
import type { Baseline, Capture } from './contract.ts';
import { checkPosture, type PostureReport } from './evaluate.ts';

/** Who asks. The host sets this from its authenticated session. A model never does. */
export type HostCaller = { type: 'host' | 'human' | 'agent' | 'model'; capabilities: readonly string[] };
export const POSTURE_CAPABILITY = 'cloudflare.posture.read';
export interface HostPosture { check(caller: HostCaller): Promise<PostureReport> }

/**
 * The only way for others to get a report. The raw configuration stays in here: rule expressions,
 * Access selectors, addresses and token metadata reach neither the caller nor a model. `read` is the
 * host's own collector, for example over the host-only registry of the connector (#33).
 */
export function openHostPosture(at: { read: () => Promise<Capture>; baseline: Baseline; clock: Clock; maxAgeMs?: number }): HostPosture {
  return {
    async check(caller) {
      if (caller.type !== 'host' && caller.type !== 'human') throw new AxalError('HOST_ONLY', 'only the host reads the security configuration');
      if (!caller.capabilities.includes(POSTURE_CAPABILITY)) throw new AxalError('CAPABILITY_MISSING', 'the session has no permission for this read');
      let capture: Capture;
      try { capture = await at.read(); } catch { throw new AxalError('EVIDENCE_UNREADABLE', 'the configuration could not be read'); }
      const age = at.clock.nowMs() - parseUtc(capture.readAt);
      if (!(age >= 0) || age > (at.maxAgeMs ?? 3_600_000)) throw new AxalError('EVIDENCE_STALE', 'the configuration was read too long ago');
      const report = checkPosture(capture, at.baseline);
      // The checks never copy raw values. This makes sure of it, also after somebody changes them.
      if (leaksOf(report, capture) > 0) throw new AxalError('FINDING_NOT_SANITIZED', 'the report holds a private value and was discarded');
      return report;
    },
  };
}

const KNOWN_TEXT = JSON.stringify(CONTROLS);
/** How many private values of the capture appear in the report. It counts and does not name them. */
export function leaksOf(report: PostureReport, capture: Capture): number {
  const value = <T>(s: { state: string; value?: T }): T | null => (s.state === 'read' ? s.value ?? null : null);
  const deep = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(deep) : v !== null && typeof v === 'object' ? Object.values(v).flatMap(deep) : []);
  const raw = [
    capture.zone, ...(value(capture.dns)?.records ?? []).flatMap((r) => [r.id, r.name, r.content]), ...(value(capture.rulesets) ?? []).flatMap((s) => s.rules).flatMap((r) => [r.id, r.ref, r.expression]),
    ...(value(capture.access) ?? []).flatMap((a) => [a.id, a.domain, ...a.policies.flatMap((p) => [p.id, ...deep([p.include, p.exclude, p.require])])]), ...(value(capture.apiShield)?.operations ?? []).flatMap((o) => [o.host, o.endpoint]),
    // The names of Workers and bindings are part of a finding on purpose. What they hold is not.
    ...(value(capture.workers) ?? []).flatMap((w) => w.bindings).flatMap((b) => [b.id ?? '', b.text ?? '', b.bucket_name ?? '', b.queue_name ?? '']), ...(value(capture.tokens) ?? []).flatMap((t) => [t.id, ...t.policies.flatMap((p) => Object.keys(p.resources)), ...deep(t.condition)]),
  ];
  // Texts that name a Worker or a binding, and words of the catalogue, are not private.
  const open = new Set((value(capture.workers) ?? []).flatMap((w) => [w.script, ...w.bindings.map((b) => b.name)]));
  const shown = JSON.stringify([report.findings, report.results, report.exceptions, report.idleExceptions, report.coverage]);
  return [...new Set(raw)].filter((v) => v.length >= 6 && !open.has(v) && !KNOWN_TEXT.includes(v) && shown.includes(JSON.stringify(v).slice(1, -1))).length;
}

import { readFileSync } from 'node:fs';
import { digestOf, ManualClock, parseUtc, toUtc } from '#shared';
import { IncidentEngine, observe, type EngineOptions, type OperationalObservation } from '../index.ts';

type Event = Partial<OperationalObservation> & { start?: number; at: number; seen?: number };
export interface Scenario { id: string; issue: string; events: Event[]; expect: { original: (string | null)[]; states: (string | null)[]; final: string; notifications: string[]; uncertainty: string[] } }
const file = JSON.parse(readFileSync(new URL('../../../fixtures/incidents/scenarios.json', import.meta.url), 'utf8')) as { epoch: string; scope: EngineOptions['scope']; defaults: Partial<OperationalObservation>; scenarios: Scenario[] };
export const { scope, scenarios } = file;
export const R = 'a'.repeat(40);
export const OLD = 'b'.repeat(40);
export const WWW = 'www.example.test';
export const APP = 'app.example.test';
export const at = (minutes: number): string => toUtc(parseUtc(file.epoch) + Math.round(minutes * 60_000));

export function event({ start, at: when, seen, ...rest }: Event): OperationalObservation {
  return observe({
    ...file.defaults, startedAt: start === undefined ? null : at(start), observedAt: at(when), receivedAt: at(seen ?? when), evidenceDigest: digestOf([rest as object, when]), source: 'github-job', ...rest,
  } as Parameters<typeof observe>[0]);
}
export const test = (status: OperationalObservation['status'], fields: Event): OperationalObservation => event({ stage: 'test', kind: 'execution', status, work: digestOf('unit'), ...fields });
export const smoke = (status: OperationalObservation['status'], fields: Event): OperationalObservation => event({ stage: 'smoke', kind: 'verification', status, host: WWW, servedSha: R, source: 'smoke-receipt', work: digestOf('smoke'), ...fields });
export const version = (host: string, servedSha: string, when: number, releaseSha = R): OperationalObservation => event({ stage: 'version', kind: 'verification', status: servedSha === releaseSha ? 'passed' : 'failed', host, servedSha, releaseSha, start: when, at: when, source: 'host-version' });
export const clock = (): ManualClock => new ManualClock(at(100_000));
export const engine = (options: Partial<EngineOptions> = {}): IncidentEngine => new IncidentEngine({ scope, clock: clock(), ...options });
export const only = <T>(list: T[]): T => { if (list.length !== 1) throw new Error(`expected one, got ${list.length}`); return list[0]!; };
export const incidentOf = (...events: OperationalObservation[]) => { const e = engine(); const report = e.ingest(events); if (report.refused.length) throw new Error(JSON.stringify(report.refused)); return e.incidents()[0] ?? null; };

/** Small seeded generator, so a failing case can be repeated. */
export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function shuffled<T>(items: readonly T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) { const j = Math.floor(next() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

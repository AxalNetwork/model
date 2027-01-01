/** Synthetic infrastructure and telemetry for the offline rehearsal. */
import { AxalError, digestOf, parseUtc, toUtc, type Clock } from '#shared';
import { PROJECT } from '#test-support/records';
import { applyStep, type Artifact, type MockExecutor, type ReleaseProfile, type Step, type Target, type WorkerState } from '../../packages/cloudflare-connector/operations/index.ts';
import { checkPosture, type Baseline, type Capture } from '../../packages/cloudflare-connector/posture/index.ts';
import { freshness, observed, seal, type Measured, type Observation } from '../../packages/cloudflare-connector/observations/index.ts';
import type { ResourceSubject } from './contract.ts';

export const EPOCH = parseUtc('2026-12-24T12:00:00.000Z');
export const MINUTE = 60_000;
export const time = (minute: number): string => toUtc(EPOCH + minute * MINUTE);
export const repository = 'fixture/recovery';
export const development: ResourceSubject = { kind: 'resource', project: PROJECT, account: 'fixture-account', resource: 'site', resourceKind: 'worker', environment: 'development' };
export const staging: ResourceSubject = { ...development, environment: 'staging' };
export const target: Target = { account: development.account, environment: 'development', resource: development.resource };
const artifact = (source: string): Artifact => ({ commitSha: digestOf(['source', source]).slice(7, 47), digest: digestOf(['artifact', source]) });
export const previous = artifact('previous');
export const candidate = artifact('candidate');
export const foreign = artifact('staging');
export const syntheticProfile: ReleaseProfile = {
  repository, sourceSha: previous.commitSha, workflow: '.github/workflows/fixture.yml', environment: 'development', branch: 'main',
  requiredChecks: [], mergeChecks: [], maxBehindCommits: 0, maxBehindMs: 0,
  worker: { name: 'site', main: 'src/worker.ts', customDomains: [], workersDev: false, uploadSourceMaps: false }, queues: {},
};

/** Independent probe for the planted defect. The same request returns a failure only in the candidate build. */
export const errorCount = (release: string): number => release === candidate.commitSha ? 500 : 5;

export function platform(clock: Clock) {
  const versions = [previous, foreign].map((artifact) => ({ artifact, bindings: {}, durableObjectTag: null }));
  const make = (artifact: Artifact): WorkerState => ({ versions, live: [{ artifact, percentage: 100 }], routes: [], queues: {}, storage: [] });
  const states = { development: make(previous), staging: make(foreign) };
  const writes: { key: string; environment: keyof typeof states }[] = [];
  const released: { at: string; artifact: Artifact }[] = [{ at: time(-5), artifact: previous }];
  const select = (where: Target): keyof typeof states => {
    if (where.account !== target.account || where.resource !== target.resource || (where.environment !== 'development' && where.environment !== 'staging')) throw new AxalError('OUTSIDE_FIXTURE', 'unknown synthetic target');
    return where.environment;
  };
  const port: MockExecutor = {
    kind: 'mock',
    read: async (target) => ({ state: structuredClone(states[select(target)]), observedAt: toUtc(clock.nowMs()) }),
    probe: async (target) => {
      const current = states[select(target)].live[0]?.artifact;
      return { artifactDigest: current?.digest ?? null, healthy: current ? errorCount(current.commitSha) < 100 : null };
    },
    apply: async (where, step: Step, key) => {
      const place = select(where);
      writes.push({ key, environment: place });
      states[place] = applyStep(states[place], step);
      if (step.action === 'deploy_version' && place === 'development') released.push({ at: toUtc(clock.nowMs()), artifact: states[place].live[0]!.artifact });
      return { outcome: 'applied' };
    },
  };
  return { port, states, writes, released };
}

export function telemetry(subject: ResourceSubject, from: number, to: number, errors: number | Measured, readAt = to + 1): Observation[] {
  return ['requests', 'errors', 'resource-limit'].map((metric) => {
    const value = metric === 'requests' ? 5_000 : metric === 'resource-limit' ? 0 : errors;
    const window = { from: time(from), to: time(to) };
    return seal({
      signal: 'worker.invocations', metric: metric === 'resource-limit' ? 'requests' : metric,
      resource: { account: subject.account, alias: subject.resource, kind: 'worker', environment: subject.environment as Observation['resource']['environment'] },
      labels: metric === 'resource-limit' ? { status: 'exceededResources' } : {},
      window, value: typeof value === 'number' ? observed(value) : value, unit: metric === 'errors' ? 'errors' : 'requests',
      aggregate: 'sum', series: [], sampling: { state: 'unsampled' }, completeness: { state: typeof value === 'number' ? 'complete' : 'partial', expectedBuckets: 1, seenBuckets: typeof value === 'number' ? 1 : 0 },
      attribution: { state: 'direct' }, freshness: freshness(Date.parse(time(readAt)), window.to, 60 * MINUTE), caveats: [],
      provenance: { template: 'synthetic-counter', dataset: 'fixture', requestDigest: digestOf([subject, window, metric]), responseDigest: digestOf(value), requests: 1, verification: 'mock-only', documentation: 'https://example.invalid/' },
    });
  });
}

const baseline: Baseline = {
  version: 'fixture/1', approvedBy: 'human:fixture-owner', hosts: {}, dnssec: false,
  tls: { mode: 'strict', minVersion: '1.2', httpsOnly: true, hstsMinAge: null },
  waf: { managedRules: false, rateLimit: false, acceptedSkips: [] }, access: { protectedHosts: [], publicPaths: [], maxSessionHours: 4 },
  api: { hosts: [] }, workers: { site: { environment: 'development', publicUrl: false, bindings: [] } }, tokens: { maxDays: 30, unusedDays: 30, requireIp: false },
  events: { maxLoggedOnly: 0 }, approved: {},
  exceptions: [{ control: 'worker.public_url', resource: 'site', reason: 'Synthetic expired exception.', approvedBy: 'human:fixture-owner', expiresAt: time(-1) }],
};

export function posture(readAt: string, exposed: boolean, weaker = false) {
  const notRead = { state: 'unknown', reason: 'not_collected' } as const;
  const capture: Capture = {
    readAt, zone: 'fixture-zone', plan: notRead, dns: notRead, settings: notRead, rulesets: notRead, access: notRead, apiShield: notRead, tokens: notRead, events: notRead,
    workers: { state: 'read', complete: true, value: [{ script: 'site', workers_dev: exposed, preview_urls: false, observability: true, bindings: [] }] },
  };
  return checkPosture(capture, weaker ? { ...baseline, workers: { site: { ...baseline.workers['site']!, publicUrl: true } } } : baseline);
}

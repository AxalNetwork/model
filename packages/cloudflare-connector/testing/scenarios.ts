/** Synthetic incidents and healthy situations, with the class each should get. Written by the author of the rules. */
import { ManualClock, toUtc } from '#shared';
import { classify, detect, type Incident, type IncidentClass, type Topology, type Verdict } from '../automation/index.ts';
import { freshness, observed, seal, unknown, type Measured, type Observation, type ReleaseHistory, type Sampling, type Unit, type UnknownReason } from '../observations/index.ts';

const HOUR = 3_600_000;
export const NOW = Date.parse('2026-12-24T12:00:00.000Z');
export const TOPOLOGY: Topology = { 'site-dev': { related: ['jobs', 'main-db', 'site-host'] } };
type Point = { signal: string; metric: string; resource: string; labels?: Record<string, string>; hoursAgo?: number; value: number | Measured; unit?: Unit; sampling?: Sampling; readHoursAgo?: number; account?: string; environment?: Observation['resource']['environment'] };
export function point(p: Point, now = NOW): Observation {
  const to = now - (p.hoursAgo ?? 1) * HOUR + HOUR; const window = { from: toUtc(to - HOUR), to: toUtc(to) };
  return seal({
    signal: p.signal, metric: p.metric, labels: p.labels ?? {}, window, value: typeof p.value === 'number' ? observed(p.value) : p.value, unit: p.unit ?? 'requests', aggregate: 'sum', series: [], sampling: p.sampling ?? { state: 'unsampled' }, completeness: { state: 'complete', expectedBuckets: 1, seenBuckets: 1 }, attribution: { state: 'direct' }, caveats: [],
    resource: { alias: p.resource, kind: 'worker', environment: p.environment ?? 'development', account: p.account ?? 'dev-account' }, provenance: { template: 't', dataset: 'd', requestDigest: `sha256:${'0'.repeat(64)}`, responseDigest: null, requests: 1, verification: 'mock-only', documentation: 'https://developers.cloudflare.com/' }, freshness: freshness(now - (p.readHoursAgo ?? 0) * HOUR, window.to, HOUR),
  });
}
type Values = { requests: number; errors: number; exceeded?: number; cpu?: number };
const worker = (v: Values, hoursAgo = 1): Observation[] => [
  point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', hoursAgo, value: v.requests }), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', hoursAgo, value: v.errors, unit: 'errors' }),
  point({ signal: 'worker.invocations', metric: 'requests', labels: { status: 'exceededResources' }, resource: 'site-dev', hoursAgo, value: v.exceeded ?? 0 }), point({ signal: 'worker.invocations', metric: 'cpu_p99', resource: 'site-dev', hoursAgo, value: v.cpu ?? 9_000, unit: 'microseconds' }),
];
const http = (total: number, bad: number | Measured, sampling: Sampling = { state: 'unsampled' }): Observation[] => [point({ signal: 'http.status', metric: 'requests', resource: 'site-host', value: total, sampling }), point({ signal: 'http.status', metric: 'requests', labels: { class: '5xx' }, resource: 'site-host', value: bad, sampling })];
const series = (p: Omit<Point, 'value' | 'hoursAgo'>, before: number[], last: number | Measured): Observation[] => [...before.map((value, i) => point({ ...p, value, hoursAgo: before.length + 1 - i })), point({ ...p, value: last })];
const quiet = (hours = 6): Observation[] => Array.from({ length: hours }, (_, i) => worker({ requests: 5_000, errors: 5 }, i + 2)).flat();
const dlq = (value: number | Measured): Observation[] => [point({ signal: 'queue.delivery', metric: 'messages', labels: { outcome: 'dlq' }, resource: 'jobs', value, unit: 'messages' })];
const age = (value: number | Measured): Observation[] => [point({ signal: 'queue.backlog', metric: 'oldest_message_age', resource: 'jobs', value, unit: 'milliseconds' })];
const d1 = { signal: 'd1.activity', metric: 'query_p90', resource: 'main-db', unit: 'milliseconds' as const }; const ai = { signal: 'ai_gateway.usage', metric: 'estimated_cost', resource: 'models', unit: 'usd_micros' as const }; const bill = { signal: 'account.billing', metric: 'billed_cost', resource: 'dev-account', unit: 'usd_micros' as const };
const build = (n: number | Measured): Observation[] => [point({ signal: 'worker.builds', metric: 'builds', labels: { outcome: 'failure' }, resource: 'site-dev', value: n, unit: 'builds' })];
const backlog = { signal: 'queue.backlog', metric: 'backlog_messages', resource: 'jobs', unit: 'messages' as const }; const files = { signal: 'r2.storage', metric: 'payload_bytes', resource: 'files', unit: 'bytes' as const }; const size = { signal: 'd1.storage', metric: 'database_bytes', resource: 'main-db', unit: 'bytes' as const };
const failed = (value: number | Measured): Observation[] => [point({ signal: 'workflow.events', metric: 'events', labels: { event: 'WORKFLOW_FAILURE' }, resource: 'orders', value, unit: 'events' })];
const no = (reason: UnknownReason, lower: number | null = null): Measured => unknown(reason, lower);
const release = (hoursAgo: number, to = 'b', from = 'a'): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), deployments: [{ at: toUtc(NOW - hoursAgo * HOUR), versions: [{ ref: `ver_${to}`, percentage: 100 }] }, { at: toUtc(NOW - 90 * HOUR), versions: [{ ref: `ver_${from}`, percentage: 100 }] }] });
const STEADY = release(80);
const replaced: ReleaseHistory = { state: 'read', complete: true, readAt: toUtc(NOW), deployments: [{ at: toUtc(NOW), versions: [{ ref: 'ver_c', percentage: 100 }] }, ...(release(1) as Extract<ReleaseHistory, { state: 'read' }>).deployments] };

export type Scenario = { id: string; title: string; observations: Observation[]; releases?: Record<string, ReleaseHistory>; expect: IncidentClass[] };
const s = (id: string, title: string, expect: IncidentClass[], observations: Observation[], history: ReleaseHistory = STEADY): Scenario => ({ id, title, expect, observations, releases: { 'dev-account/site-dev': history } });
export const SCENARIOS: readonly Scenario[] = [
  s('reg-1', 'errors begin with the live version', ['release-regression'], [...quiet(), ...worker({ requests: 5_000, errors: 900 })], release(1)),
  s('reg-2', 'CPU limits are hit from the live version on', ['release-regression'], [...quiet(), ...worker({ requests: 5_000, errors: 400, exceeded: 400, cpu: 50_000 })], release(1)),
  s('reg-3', 'the new version came hours before the errors', ['worker-errors'], [...quiet(), ...worker({ requests: 5_000, errors: 900 })], release(4)),
  s('reg-4', 'the deployment lies inside the window', ['worker-errors'], [...quiet(), ...worker({ requests: 5_000, errors: 900 })], release(0.5)),
  s('reg-5', 'the releases are not readable', ['worker-errors'], [...quiet(), ...worker({ requests: 5_000, errors: 900 })], { state: 'unknown', reason: 'permission_denied' }),
  s('reg-6', 'the old version already had the errors', ['worker-errors'], [...quiet().filter((o) => o.window.to < toUtc(NOW - HOUR)), ...worker({ requests: 5_000, errors: 800 }, 2), ...worker({ requests: 5_000, errors: 900 })], release(1)),
  s('reg-7', 'the bad version was replaced just after the window', ['worker-errors'], [...quiet(), ...worker({ requests: 5_000, errors: 900 })], replaced),
  s('err-1', 'one in five requests fails', ['worker-errors'], worker({ requests: 1_000, errors: 200 })), s('err-2', 'errors and edge errors are one incident', ['worker-errors'], [...worker({ requests: 1_000, errors: 200 }), ...http(1_000, 200)]),
  s('err-3', 'errors and dead letters are one incident', ['worker-errors'], [...worker({ requests: 1_000, errors: 200 }), ...dlq(30)]), s('err-4', 'exactly at the limit', ['worker-errors'], worker({ requests: 1_000, errors: 20 })),
  s('res-1', 'CPU limit without a new version', ['resource-exhaustion'], [...quiet(), ...worker({ requests: 5_000, errors: 100, exceeded: 100, cpu: 60_000 })]), s('res-2', 'CPU five times higher, no failure yet', ['resource-exhaustion'], [...quiet(), ...worker({ requests: 5_000, errors: 5, cpu: 45_000 })]),
  s('edge-1', 'the edge answers 5xx and the Worker is healthy', ['edge-errors'], [...worker({ requests: 5_000, errors: 5 }), ...http(5_000, 600)]), s('edge-2', 'sampled, and still far over the limit', ['edge-errors'], http(50_000, 6_000, { state: 'sampled', interval: 100 })),
  s('dlq-1', 'messages give up', ['queue-delivery'], dlq(12)), s('dlq-2', 'some hours are missing and the rest is already too much', ['queue-delivery'], dlq(no('gaps', 12))), s('dlq-3', 'dead letters and an old backlog', ['queue-delivery'], [...dlq(12), ...age(4_000_000)]),
  s('back-1', 'the oldest message waits an hour', ['queue-backlog'], age(3_600_000)), s('back-2', 'backlog at the limit', ['queue-backlog'], age(900_000)),
  s('d1-1', 'queries take ten times longer', ['database-slow'], series(d1, [10, 12, 11, 9, 10, 11], 110)), s('d1-2', 'slow after one earlier spike', ['database-slow'], series(d1, [10, 300, 11, 9, 10, 11], 200)),
  s('build-1', 'a build fails', ['build-failure'], build(1)), s('build-2', 'a failed build and errors have different causes', ['worker-errors', 'build-failure'], [...worker({ requests: 1_000, errors: 200 }), ...build(2)]),
  s('cost-1', 'model cost jumps', ['cost'], series(ai, [2e6, 2.1e6, 1.9e6, 2e6, 2e6], 9e6)), s('cost-2', 'the bill triples', ['cost'], series(bill, [5e6, 5e6, 5.2e6, 4.9e6, 5e6, 5e6, 5.1e6], 16e6)), s('cost-3', 'cost and errors stay apart', ['worker-errors', 'cost'], [...worker({ requests: 1_000, errors: 200 }), ...series(ai, [2e6, 2.1e6, 1.9e6, 2e6, 2e6], 9e6)]),
  s('back-3', 'the backlog grows tenfold', ['queue-backlog'], series(backlog, [400, 500, 450, 500, 480], 5_000)),
  s('flow-1', 'workflows fail', ['workflow-failure'], failed(9)), s('flow-2', 'some hours are missing and the rest is already too much', ['workflow-failure'], failed(no('gaps', 7))),
  s('store-1', 'a bucket doubles', ['storage-growth'], series(files, [4e9, 4e9, 4.1e9, 4.1e9, 4.2e9], 9e9)), s('store-2', 'a database doubles, and errors have another cause', ['worker-errors', 'storage-growth'], [...worker({ requests: 1_000, errors: 200 }), ...series(size, [2e9, 2e9, 2e9, 2e9, 2e9], 4e9)]),
  // Healthy, or not enough to say anything.
  s('ok-1', 'a normal hour', [], [...quiet(), ...worker({ requests: 5_000, errors: 4 })]), s('ok-2', 'traffic is ten times higher and errors keep their share', [], [...quiet(), ...worker({ requests: 50_000, errors: 50 })]), s('ok-3', 'three of five requests fail', [], worker({ requests: 5, errors: 3 })),
  s('ok-4', 'a new version without errors', [], [...quiet(), ...worker({ requests: 5_000, errors: 5 })], release(1)), s('ok-5', 'no telemetry at all', [], [point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: no('no_rows') }), point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: no('no_rows') })]),
  s('ok-6', 'errors are known and the total is not', [], [point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: 300 }), point({ signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', value: no('gaps', 400) })]), s('ok-7', 'the data was read three hours ago', [], worker({ requests: 1_000, errors: 300 }, 4).map((o) => ({ ...o, freshness: freshness(NOW - 3 * HOUR, o.window.to, HOUR) }))),
  s('ok-8', 'the window is not settled and little was seen', [], dlq(no('unsettled', 2))), s('ok-9', 'three sampled errors stand for 300', [], http(10_000, 300, { state: 'sampled', interval: 100 })), s('ok-10', 'edge errors under the minimum', [], http(100, 15)), s('ok-11', 'the 5xx count is unknown', [], http(10_000, no('no_rows'))),
  s('ok-12', 'one message gave up', [], dlq(1)), s('ok-13', 'an empty queue has no oldest message', [], age(no('not_applicable'))), s('ok-14', 'a young backlog', [], age(60_000)), s('ok-15', 'too little history to call it slow', [], series(d1, [10, 11], 200)), s('ok-16', 'three times slower, and still fast', [], series(d1, [10, 12, 11, 9, 10], 34)),
  s('ok-17', 'history with gaps', [], [...[1, 2, 3, 4, 5].map((h) => point({ ...d1, hoursAgo: h + 1, value: no('gaps', 4) })), point({ ...d1, value: 200 })]), s('ok-18', 'model cost doubles from a cent', [], series(ai, [1e4, 1e4, 1e4, 1e4, 1e4], 3e4)), s('ok-19', 'usage without a price', [], series(ai, [2e6, 2e6, 2e6, 2e6, 2e6], no('cost_not_available', 0))),
  s('ok-20', 'an unfinished bill', [], series(bill, [5e6, 5e6, 5e6, 5e6, 5e6, 5e6, 5e6], no('unsettled', 3e6))), s('ok-21', 'builds succeed', [], build(0)), s('ok-22', 'builds cannot be read', [], build(no('permission_denied'))), s('ok-23', 'the bill grows by a third', [], series(bill, [5e6, 5e6, 5.2e6, 4.9e6, 5e6, 5e6, 5.1e6], 6.8e6)),
  s('ok-24', 'errors of yesterday, and now normal', [], [...worker({ requests: 5_000, errors: 900 }, 20), ...quiet(), ...worker({ requests: 5_000, errors: 5 })]), s('ok-25', 'the same hour read twice', [], [...series(d1, [10, 10, 10], 200), ...series(d1, [10, 10, 10], 200)]),
  s('ok-26', 'a small backlog grows', [], series(backlog, [10, 10, 10, 10, 10], 200)), s('ok-27', 'one workflow fails', [], failed(1)), s('ok-28', 'no workflow event at all', [], failed(no('no_rows'))),
  s('ok-29', 'a bucket grows by a tenth', [], series(files, [4e9, 4e9, 4e9, 4e9, 4e9], 4.4e9)), s('ok-30', 'a small bucket triples', [], series(files, [1e6, 1e6, 1e6, 1e6, 1e6], 3e6)), s('ok-31', 'the size of a bucket has gaps', [], series(files, [4e9, 4e9, 4e9, 4e9, 4e9], no('gaps', 9e9))),
];

/** The verdicts of the newest window and of the one before, as the supervisor would have kept them. */
export function look(sc: Pick<Scenario, 'observations' | 'releases'>, now = NOW): { verdicts: Verdict[]; incidents: Incident[] } {
  const clock = new ManualClock(now); const verdicts = detect(sc.observations, clock);
  const last = sc.observations.map((o) => o.window.from).sort().at(-1) ?? '';
  const before = detect(sc.observations.filter((o) => o.window.to <= last).map((o) => ({ ...o, freshness: { ...o.freshness, staleAt: toUtc(now + HOUR) } })), clock);
  return { verdicts, incidents: classify(verdicts, { topology: TOPOLOGY, releases: sc.releases ?? {}, before }) };
}
export type DetectionReport = { scenarios: number; healthy: number; expected: number; found: number; reported: number; recall: number; precision: number; falseAlarms: number; wrong: string[] };
export function detection(): DetectionReport {
  const r: DetectionReport = { scenarios: SCENARIOS.length, healthy: 0, expected: 0, found: 0, reported: 0, recall: 0, precision: 0, falseAlarms: 0, wrong: [] };
  for (const sc of SCENARIOS) {
    const got = look(sc).incidents.map((i) => i.class).sort(); const want = [...sc.expect].sort();
    const hit = want.filter((c) => got.includes(c)).length; r.expected += want.length; r.reported += got.length; r.found += hit;
    if (want.length === 0) { r.healthy += 1; if (got.length > 0) r.falseAlarms += 1; }
    if (JSON.stringify(got) !== JSON.stringify(want)) r.wrong.push(`${sc.id}: ${got.join(', ') || 'nothing'} instead of ${want.join(', ') || 'nothing'}`);
  }
  r.recall = r.found / r.expected; r.precision = r.found / r.reported;
  return r;
}

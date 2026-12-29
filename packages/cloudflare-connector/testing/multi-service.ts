/**
 * Incidents over several services, hour by hour. AUTHORED AND SYNTHETIC: the author of the rules wrote both the numbers
 * and the expected answers, so a pass shows that the code does what was meant, and nothing about real services.
 */
import { toUtc } from '#shared';
import type { IncidentClass, InfrastructureChange, Topology } from '../automation/index.ts';
import { unknown, type Measured, type Observation, type ReleaseHistory } from '../observations/index.ts';
import { NOW, point } from './scenarios.ts';

const HOUR = 3_600_000; const ACCOUNT = 'dev-account'; const h = (hoursAgo: number): string => toUtc(NOW - hoursAgo * HOUR);
export const SERVICES: Topology = { 'site-dev': { related: ['jobs', 'main-db', 'site-host', 'worker-dev'] } };
const worker = (resource: string, errors: number | Measured, hoursAgo = 1, requests: number | Measured = 5_000): Observation[] => [
  point({ signal: 'worker.invocations', metric: 'requests', resource, hoursAgo, value: requests }), point({ signal: 'worker.invocations', metric: 'errors', resource, hoursAgo, value: errors, unit: 'errors' }),
  point({ signal: 'worker.invocations', metric: 'requests', labels: { status: 'exceededResources' }, resource, hoursAgo, value: 0 }), point({ signal: 'worker.invocations', metric: 'cpu_p99', resource, hoursAgo, value: 9_000, unit: 'microseconds' }),
];
const calm = (resource = 'site-dev'): Observation[] => [2, 3, 4, 5, 6, 7].flatMap((n) => worker(resource, 5, n));
const dead = (value: number | Measured): Observation => point({ signal: 'queue.delivery', metric: 'messages', labels: { outcome: 'dlq' }, resource: 'jobs', value, unit: 'messages' });
const waiting = (value: number | Measured): Observation => point({ signal: 'queue.backlog', metric: 'oldest_message_age', resource: 'jobs', value, unit: 'milliseconds' });
const slow = (last: number | Measured): Observation[] => [...[10, 12, 11, 9, 10, 11].map((value, i) => point({ signal: 'd1.activity', metric: 'query_p90', resource: 'main-db', unit: 'milliseconds', value, hoursAgo: 7 - i })), point({ signal: 'd1.activity', metric: 'query_p90', resource: 'main-db', unit: 'milliseconds', value: last })];
const edge = (bad: number | Measured): Observation[] => [point({ signal: 'http.status', metric: 'requests', resource: 'site-host', value: 5_000 }), point({ signal: 'http.status', metric: 'requests', labels: { class: '5xx' }, resource: 'site-host', value: bad })];
const version = (name: string, hoursAgo: number) => ({ at: h(hoursAgo), versions: [{ ref: `ver_${name}`, percentage: 100 }] });
const live = (...deployments: ReturnType<typeof version>[]): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), resource: { account: ACCOUNT, alias: 'site-dev', environment: 'development', kind: 'worker' }, deployments }); const old = version('a', 90);
const change = (resource: string, what: InfrastructureChange['what'], from: number, to: number): InfrastructureChange => ({ account: ACCOUNT, resource, environment: 'development', what, notBefore: h(from), notAfter: h(to), evidence: `sha256:${'1'.repeat(64)}` });
type Infrastructure = { from: string; to: string; changes: InfrastructureChange[] } | null; const seen = (...changes: InfrastructureChange[]): Infrastructure => ({ from: h(24), to: toUtc(NOW), changes });

export type MultiService = {
  id: string; title: string; origin: 'authored-synthetic'; observations: Observation[]; releases: Record<string, ReleaseHistory>; infrastructure: Infrastructure;
  expect: { classes: IncidentClass[]; surroundings: 'candidates' | 'none_seen' | 'unknown' | null; events: [string, string, string][]; /** Has to appear among what is missing or unread. */ says?: string };
};
const s = (id: string, title: string, observations: Observation[], expect: MultiService['expect'], releases: Record<string, ReleaseHistory> = { 'site-dev': live(old) }, infrastructure: Infrastructure = seen()): MultiService =>
  ({ id, title, origin: 'authored-synthetic', observations, expect, infrastructure, releases: Object.fromEntries(Object.entries(releases).map(([k, v]) => [`${ACCOUNT}/${k}`, v.state === 'read' && v.resource ? { ...v, resource: { ...v.resource, alias: k } } : v])) });

export const MULTI_SERVICE: readonly MultiService[] = [
  s('multi-1', 'a release breaks the Worker, and its queue and host follow', [...calm(), ...worker('site-dev', 900), dead(40), ...edge(900)], { classes: ['release-regression'], surroundings: 'candidates', events: [['deployment', 'site-dev', 'before']] }, { 'site-dev': live(version('b', 1), old) }),
  s('multi-2', 'a database becomes slow after its settings changed, and nobody deployed', [...calm(), ...worker('site-dev', 700), ...slow(400)], { classes: ['worker-errors'], surroundings: 'candidates', events: [['infrastructure', 'main-db', 'before']] }, undefined, seen(change('main-db', 'changed', 4, 3))),
  s('multi-3', 'the change of the database could lie before the errors or in them', [...calm(), ...worker('site-dev', 700), ...slow(400)], { classes: ['worker-errors'], surroundings: 'candidates', events: [['infrastructure', 'main-db', 'unclear']] }, undefined, seen(change('main-db', 'changed', 3, 0.5))),
  s('multi-4', 'errors, and nothing changed anywhere', [...calm(), ...worker('site-dev', 700)], { classes: ['worker-errors'], surroundings: 'none_seen', events: [] }),
  s('multi-5', 'errors, and nobody read the infrastructure', [...calm(), ...worker('site-dev', 700)], { classes: ['worker-errors'], surroundings: 'unknown', events: [], says: 'infrastructure: not_read' }, undefined, null),
  s('multi-6', 'a deployment came after the errors and cannot explain them', [...calm(), ...worker('site-dev', 700, 2), ...worker('site-dev', 700)], { classes: ['worker-errors'], surroundings: 'none_seen', events: [] }, { 'site-dev': live(version('c', 0), old) }),
  s('multi-7', 'the history of the Worker contradicts itself', [...calm(), ...worker('site-dev', 900)], { classes: ['worker-errors'], surroundings: 'unknown', events: [], says: 'history_conflicting' }, { 'site-dev': live(version('b', 1), version('c', 1), old) }),
  s('multi-8', 'a version in between was live and nobody measured it', [...calm().filter((o) => o.window.to <= h(2)), ...worker('site-dev', 900)], { classes: ['worker-errors'], surroundings: 'candidates', events: [['deployment', 'site-dev', 'before'], ['deployment', 'site-dev', 'before']] }, { 'site-dev': live(version('c', 1), version('b', 2), old) }),
  s('multi-9', 'a rollback to the first version brings errors of its own', [...calm(), ...worker('site-dev', 900)], { classes: ['release-regression'], surroundings: 'candidates', events: [['deployment', 'site-dev', 'before']] }, { 'site-dev': live(version('a', 1), version('b', 40), old) }),
  s('multi-10', 'the queue signal comes late, the Worker is already known to be bad', [...calm(), ...worker('site-dev', 900), dead(unknown('unsettled'))], { classes: ['worker-errors'], surroundings: 'none_seen', events: [], says: 'queue.dead_letters of jobs' }),
  s('multi-11', 'the Worker says 5 errors and 900 at once', [...calm(), ...worker('site-dev', 900), point({ signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', value: 5, unit: 'errors' })], { classes: [], surroundings: null, events: [] }),
  s('multi-12', 'only the count of errors arrived, and the edge is bad', [...worker('site-dev', 900, 1, unknown('gaps', 1_000)), ...edge(900)], { classes: ['edge-errors'], surroundings: 'none_seen', events: [], says: 'worker.error_share of site-dev' }),
  s('multi-13', 'the related Worker was deployed, and the queue waits', [...calm(), ...worker('site-dev', 5), waiting(4_000_000)], { classes: ['queue-backlog'], surroundings: 'candidates', events: [['deployment', 'worker-dev', 'before']] }, { 'site-dev': live(old), 'worker-dev': live(version('w2', 2), version('w1', 90)) }),
  s('multi-14', 'the same names in another account have nothing to do with it', [...calm(), ...worker('site-dev', 700)], { classes: ['worker-errors'], surroundings: 'none_seen', events: [] }, undefined, seen({ ...change('main-db', 'changed', 4, 3), account: 'other-account' })),
  s('multi-15', 'a resource may be missing, and nobody confirmed it', [...calm(), ...worker('site-dev', 700)], { classes: ['worker-errors'], surroundings: 'unknown', events: [['infrastructure', 'main-db', 'before']], says: 'infrastructure of main-db: unproven' }, undefined, seen(change('main-db', 'unproven', 4, 3))),
  s('multi-16', 'every service is quiet', [...calm(), ...worker('site-dev', 5), dead(0), ...edge(4), ...slow(11)], { classes: [], surroundings: null, events: [] }),
];

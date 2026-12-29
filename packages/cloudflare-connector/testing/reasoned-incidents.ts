/**
 * Incidents over Workers, queues, D1, KV, R2 and Workflows, with the strongest thing that may be said about each.
 * AUTHORED AND SYNTHETIC: the author of the rules wrote the numbers and the answers, so a pass shows that the code does
 * what was meant. It says nothing about real services, and it is no independent evaluation.
 */
import { toUtc } from '#shared';
import type { InfrastructureChange, Statement, Topology } from '../automation/index.ts';
import { unknown, type Measured, type Observation, type ReleaseHistory } from '../observations/index.ts';
import { NOW, point } from './scenarios.ts';

const HOUR = 3_600_000; const ACCOUNT = 'dev-account'; const h = (hoursAgo: number): string => toUtc(NOW - hoursAgo * HOUR);
export const PARTS: Topology = { 'site-dev': { related: ['jobs', 'main-db', 'cache', 'files', 'orders'] } };
type Kind = Observation['resource']['kind'];
const of = (kind: Kind, p: Parameters<typeof point>[0]): Observation => { const o = point(p); return { ...o, resource: { ...o.resource, kind } }; };
export const worker = (errors: number | Measured, hoursAgo = 1, requests: number | Measured = 5_000): Observation[] => [of('worker', { signal: 'worker.invocations', metric: 'requests', resource: 'site-dev', hoursAgo, value: requests }), of('worker', { signal: 'worker.invocations', metric: 'errors', resource: 'site-dev', hoursAgo, value: errors, unit: 'errors' })];
export const calm = (from = 2): Observation[] => [from, from + 1, from + 2, from + 3, from + 4].flatMap((n) => worker(5, n));
export const dead = (value: number | Measured, hoursAgo = 1): Observation => of('queue', { signal: 'queue.delivery', metric: 'messages', labels: { outcome: 'dlq' }, resource: 'jobs', value, unit: 'messages', hoursAgo });
const slow = (last: number | Measured): Observation[] => [10, 12, 11, 9, 10, 11, last].map((value, i) => of('d1', { signal: 'd1.activity', metric: 'query_p90', resource: 'main-db', unit: 'milliseconds', value, hoursAgo: 7 - i }));
const failed = (value: number | Measured, hoursAgo = 1): Observation => of('workflow', { signal: 'workflow.events', metric: 'events', labels: { event: 'WORKFLOW_FAILURE' }, resource: 'orders', value, unit: 'events', hoursAgo });
const bucket = (last: number): Observation[] => [4e9, 4e9, 4.1e9, 4.1e9, 4.2e9, last].map((value, i) => of('r2', { signal: 'r2.storage', metric: 'payload_bytes', resource: 'files', unit: 'bytes', value, hoursAgo: 6 - i }));
export const cache = (value: number | Measured, action = 'read'): Observation => of('kv', { signal: 'kv.operations', metric: 'operations', labels: { action }, resource: 'cache', value, unit: 'operations' });
export const store = (value: number | Measured, status = 'internalError'): Observation => of('r2', { signal: 'r2.operations', metric: 'operations', labels: { status }, resource: 'files', value, unit: 'operations' });

export const version = (name: string, hoursAgo: number) => ({ at: h(hoursAgo), versions: [{ ref: `ver_${name}`, percentage: 100 }] });
export const live = (...deployments: ReturnType<typeof version>[]): ReleaseHistory => ({ state: 'read', complete: true, readAt: toUtc(NOW), deployments: [...deployments, version('a', 90)] });
export const change = (resource: string, from: number, to: number, what: InfrastructureChange['what'] = 'changed', account = ACCOUNT): InfrastructureChange => ({ account, resource, environment: 'development', what, notBefore: h(from), notAfter: h(to), evidence: `sha256:${'1'.repeat(64)}` });
type Infrastructure = { from: string; to: string; changes: InfrastructureChange[] } | null;
export type Reasoned = {
  id: string; title: string; origin: 'authored-synthetic'; observations: Observation[]; context: Observation[]; history: ReleaseHistory; infrastructure: Infrastructure;
  /** What the first incident has to say, and nothing stronger: the kind, the code and the resource, and a limit where one has to be named. */
  expect: { incidents: number; says: [Statement['kind'], string, string | null, string?][]; never: Statement['kind'][] };
};
type More = { context?: Observation[]; history?: ReleaseHistory; changes?: InfrastructureChange[] | null };
export const story = (id: string, title: string, observations: Observation[], more: More, says: Reasoned['expect']['says'], incidents = 1, never: Statement['kind'][] = ['verified_recovery', 'supported_correlation']): Reasoned =>
  ({ id, title, origin: 'authored-synthetic', observations, context: more.context ?? [], history: more.history ?? live(), infrastructure: more.changes === null ? null : { from: h(24), to: toUtc(NOW), changes: more.changes ?? [] }, expect: { incidents, says, never } });

export const REASONED: readonly Reasoned[] = [
  story('why-1', 'errors begin with a deployment, and nothing else changed', [...calm(), ...worker(900)], { history: live(version('b', 1)) }, [['supported_correlation', 'NORMAL_BEFORE_BAD_AFTER', 'site-dev']], 1, ['verified_recovery']),
  story('why-2', 'the KV namespace was hardly read while the Worker failed, and no rule judges that', [...calm(), ...worker(900)], { context: [cache(40)] }, [['observed', 'OVER_THE_LIMIT', 'site-dev'], ['observed', 'READING_WITHOUT_A_RULE', 'cache']]),
  story('why-3', 'the KV namespace changed in a quiet hour just before the bad one', [...calm(), ...worker(900)], { changes: [change('cache', 2, 1)] }, [['supported_correlation', 'NORMAL_BEFORE_BAD_AFTER', 'cache']], 1, ['verified_recovery']),
  story('why-4', 'a deployment and a KV change fit equally well', [...calm(3), ...worker(900)], { history: live(version('b', 1)), changes: [change('cache', 2, 1)] }, [['possible_explanation', 'CLOSE_IN_TIME', 'cache', 'ANOTHER_CHANGE_FITS_TOO'], ['possible_explanation', 'CLOSE_IN_TIME', 'site-dev', 'ANOTHER_CHANGE_FITS_TOO']]),
  story('why-5', 'a deployment fits, and nobody read the infrastructure', [...calm(), ...worker(900)], { history: live(version('b', 1)), changes: null }, [['possible_explanation', 'CLOSE_IN_TIME', 'site-dev', 'NOT_EVERYTHING_WAS_READ'], ['missing_evidence', 'NOT_READ', null]]),
  story('why-6', 'the Worker already had the errors before the deployment', [...calm(3), ...worker(800, 2), ...worker(900)], { history: live(version('b', 1)) }, [['possible_explanation', 'SPEAKS_AGAINST_IT', 'site-dev', 'ALREADY_BAD_BEFORE']]),
  story('why-7', 'the version ran well for hours before the errors', [...calm(), ...worker(900)], { history: live(version('b', 5)) }, [['possible_explanation', 'SPEAKS_AGAINST_IT', 'site-dev', 'NORMAL_UNDER_THIS_VERSION']]),
  story('why-8', 'the queue binding changed in the middle of the incident', [...calm(3), ...worker(800, 2), ...worker(900), dead(40, 2), dead(40)], { changes: [change('jobs', 0.8, 0.4)] }, [['observed', 'CHANGED_DURING_THE_INCIDENT', 'jobs', 'TOO_LATE_TO_EXPLAIN_THE_START']]),
  story('why-9', 'the time of the database change could lie before the errors or in them', [...calm(), ...worker(700), ...slow(400)], { changes: [change('main-db', 2, 0.5)] }, [['possible_explanation', 'CLOSE_IN_TIME', 'main-db', 'TIME_UNCLEAR'], ['missing_evidence', 'UNSUPPORTED_SIGNAL', 'main-db']]),
  story('why-10', 'a slow database, and nobody can read its failed queries', slow(400), {}, [['observed', 'OVER_THE_LIMIT', 'main-db'], ['missing_evidence', 'UNSUPPORTED_SIGNAL', 'main-db'], ['observed', 'NOTHING_CHANGED_NEARBY', null]]),
  story('why-11', 'workflows fail together with the Worker, and R2 answers with errors', [...calm(), ...worker(900), failed(9)], { context: [store(70), cache(unknown('rate_limited'))] }, [['observed', 'OVER_THE_LIMIT', 'orders'], ['observed', 'READING_WITHOUT_A_RULE', 'files'], ['missing_evidence', 'NO_NUMBER', 'cache']]),
  story('why-12', 'the bucket doubles while the Worker fails: two incidents', [...calm(), ...worker(900), ...bucket(9e9)], {}, [['observed', 'NOTHING_CHANGED_NEARBY', null]], 2),
  story('why-13', 'the bucket may be missing, and nobody confirmed it', [...calm(), ...worker(900)], { changes: [change('files', 3, 1, 'unproven')] }, [['missing_evidence', 'CHANGE_UNPROVEN', 'files'], ['missing_evidence', 'NOT_READ', null]]),
  story('why-14', 'the same change happened in another account', [...calm(3), ...worker(900)], { changes: [change('cache', 2, 1, 'changed', 'other-account')] }, [['observed', 'NOTHING_CHANGED_NEARBY', null]]),
  story('why-15', 'the queue signal is not settled yet', [...calm(), ...worker(900), dead(unknown('unsettled', 2))], {}, [['missing_evidence', 'NO_VERDICT', 'jobs']]),
  story('why-16', 'two deployments at one instant', [...calm(), ...worker(900)], { history: live(version('b', 1), version('c', 1)) }, [['missing_evidence', 'NO_VERSION', 'site-dev'], ['missing_evidence', 'NOT_READ', null]]),
  story('why-17', 'dead letters reached the limit in a read with gaps', [...calm(), ...worker(5), dead(unknown('gaps', 12))], {}, [['observed', 'OVER_THE_LIMIT', 'jobs'], ['observed', 'WITHIN_THE_LIMIT', 'site-dev']]),
  story('why-18', 'the settings of the Workflow changed between a good hour and the failures', [failed(0, 3), failed(0, 2), failed(9)], { changes: [change('orders', 1, 1)] }, [['supported_correlation', 'NORMAL_BEFORE_BAD_AFTER', 'orders']], 1, ['verified_recovery']),
  story('why-20', 'the KV namespace changed in an hour that nobody read', [...calm(3), ...worker(900)], { changes: [change('cache', 2, 1)] }, [['possible_explanation', 'CLOSE_IN_TIME', 'cache', 'NOT_SHOWN_NORMAL_BEFORE']]),
  story('why-19', 'every service is quiet', [...calm(), ...worker(5), ...slow(11), failed(0), dead(0)], { context: [cache(900), store(0)] }, [], 0),
];

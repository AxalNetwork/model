import { deriveId } from '#shared';
import type { EvidenceItem } from '../../../src/diagnosis/index.ts';
import { bindVersion, previousDeployment, toEvidence, validatesCurrent, type ReleaseHistory } from '../observations/index.ts';
import { hasGap, historyOf, resourceKey, windowsOf, type ResourceId, type Verdict } from './detect.ts';

export const INCIDENT_CLASSES = ['release-regression', 'resource-exhaustion', 'worker-errors', 'edge-errors', 'traffic-loss', 'queue-delivery', 'queue-backlog', 'database-slow', 'build-failure', 'workflow-failure', 'storage-growth', 'cost'] as const;
export type IncidentClass = (typeof INCIDENT_CLASSES)[number];
/** One alarm of an incident. The incident is over when every one of them is normal again. */
export type Alarm = ResourceId & { rule: string; /** End of the last bad window. */ until: string };
export type Incident = {
  /** Equal for the same class and resource while it is open, so repeated alarms are one incident. */
  id: string; class: IncidentClass; account: string; resource: string; environment: Verdict['environment'];
  alarms: Alarm[];
  firstWindow: string; lastWindow: string;
  /** `supported` when independent signals agree or a version is bound. `single-signal` needs more reading first. */
  basis: 'supported' | 'single-signal';
  supporting: EvidenceItem[]; contradicting: EvidenceItem[];
  /** What nobody could read. Each entry can change the answer. */
  missing: string[];
  /** The live version, if the evidence is about it alone. */
  version: { state: 'bound'; ref: string; /** Start of the deployment. The same version can be live twice. */ since: string } | { state: 'unbound'; reason: string };
};
/** Which resources belong together, from the owner's configuration: a Worker with its queues, databases and host. Only inside one account and one environment. */
export type Topology = Readonly<Record<string, { related: readonly string[] }>>;
const CLASS: Record<string, IncidentClass> = {
  'traffic.lost': 'traffic-loss',
  'worker.error_share': 'worker-errors', 'worker.exceeded_resources': 'resource-exhaustion', 'worker.cpu': 'resource-exhaustion', 'http.server_errors': 'edge-errors', 'queue.dead_letters': 'queue-delivery', 'queue.backlog_age': 'queue-backlog', 'd1.slow': 'database-slow', 'ai.cost': 'cost', 'billing.cost': 'cost', 'build.failed': 'build-failure', 'queue.backlog_size': 'queue-backlog', 'workflow.failed': 'workflow-failure', 'storage.growth': 'storage-growth',
};
/** The class that explains the others comes first. */
const ORDER: readonly IncidentClass[] = ['resource-exhaustion', 'worker-errors', 'edge-errors', 'traffic-loss', 'queue-delivery', 'queue-backlog', 'database-slow', 'workflow-failure', 'build-failure', 'storage-growth', 'cost'];
/** These have causes of their own. They do not explain errors, and errors do not explain them. */
const APART: ReadonlySet<IncidentClass> = new Set(['build-failure', 'storage-growth', 'cost']);
const evidence = (list: Verdict[]): EvidenceItem[] => [...new Map(list.flatMap((v) => v.evidence.map(toEvidence)).map((e) => [e.ref, e])).values()];

/** Groups the anomalies of related resources. Deterministic: the same verdicts give the same incidents. */
export function classify(verdicts: readonly Verdict[], context: { topology: Topology; /** By `account/alias`, see `resourceKey`. */ releases: Readonly<Record<string, ReleaseHistory>>; before: readonly Verdict[] }): Incident[] {
  const left = new Set(verdicts.filter((v) => v.state === 'anomaly'));
  const incidents: Incident[] = [];
  const places = [...new Map([...left].map((v) => [`${v.account}/${v.environment}`, v] as const)).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  for (const place of places) for (const owner of new Set([...Object.keys(context.topology).sort(), ...[...left].map((v) => v.resource).sort()])) {
    const names = new Set([owner, ...(Object.hasOwn(context.topology, owner) ? context.topology[owner]?.related ?? [] : [])]);
    const family = (v: Verdict): boolean => v.account === place.account && v.environment === place.environment && names.has(v.resource);
    const group = [...left].filter(family);
    if (group.length === 0) continue;
    const found = ORDER.filter((c) => group.some((v) => CLASS[v.rule] === c));
    const apart = found.filter((c) => APART.has(c)); const joined = found.filter((c) => !APART.has(c));
    for (const classes of [joined, ...apart.map((c) => [c])] as IncidentClass[][]) {
      const [head] = classes; if (!head) continue;
      const mine = group.filter((v) => classes.includes(CLASS[v.rule] ?? 'cost'));
      const first = mine.find((v) => CLASS[v.rule] === head) as Verdict;
      incidents.push(describe(head, first, mine, verdicts.filter(family), context));
    }
    for (const v of group) left.delete(v);
  }
  return incidents.sort((a, b) => (a.id < b.id ? -1 : 1));
}

function describe(head: IncidentClass, first: Verdict, mine: Verdict[], family: Verdict[], context: Parameters<typeof classify>[1]): Incident {
  const history = historyOf(context.releases, first);
  const bound = !history ? { state: 'unbound' as const, reason: 'history_unknown' } : history.state === 'unknown' && history.reason === 'history_of_another_resource' ? { state: 'unbound' as const, reason: history.reason } : bindVersion(first.window, history);
  const onlyLive = history !== undefined && validatesCurrent(first.window, history);
  // A regression needs three things: the live version alone in the window, and the same rule normal under another version just before.
  const [earlier] = windowsOf(context.before.filter((v) => v.rule === first.rule && resourceKey(v) === resourceKey(first) && v.environment === first.environment && v.window.to <= first.window.from));
  const earlierBound = earlier && history ? bindVersion(earlier.window, history) : null;
  // A deployment in between that nobody measured could be the cause as well.
  const adjacent = history !== undefined && bound.state === 'bound' && earlierBound?.state === 'bound' && previousDeployment(history, bound.since)?.at === earlierBound.since;
  const regression = (head === 'worker-errors' || head === 'resource-exhaustion') && onlyLive && bound.state === 'bound' && earlier?.state === 'normal' && earlier.contested.length === 0 && !hasGap([], earlier, first.window.from) && adjacent && earlierBound?.state === 'bound' && earlierBound.ref !== bound.ref;
  const kind: IncidentClass = regression ? 'release-regression' : head;
  return {
    id: deriveId('art', 'cloudflare-incident', head, first.account, first.resource, first.environment), class: kind, account: first.account, resource: first.resource, environment: first.environment,
    alarms: mine.map((v) => ({ rule: v.rule, account: v.account, resource: v.resource, environment: v.environment, until: v.window.to })).sort((a, b) => (alarmKey(a) < alarmKey(b) ? -1 : 1)),
    firstWindow: mine.map((v) => v.window.from).sort()[0] ?? first.window.from, lastWindow: mine.map((v) => v.window.to).sort().at(-1) ?? first.window.to,
    basis: regression || new Set(mine.map((v) => v.signal)).size > 1 ? 'supported' : 'single-signal',
    supporting: evidence([...mine, ...(regression && earlier ? [earlier] : [])]), contradicting: evidence(family.filter((v) => v.state === 'normal' && related(kind, v))),
    missing: [...family.filter((v) => v.state === 'unknown' && !unjudged(v)).map((v) => `${v.rule} of ${v.resource}: ${v.reason}`), ...(bound.state === 'unbound' && first.signal.startsWith('worker.') ? [`version of ${first.resource}: ${bound.reason}`] : [])].sort(),
    version: bound.state === 'bound' && onlyLive ? { state: 'bound', ref: bound.ref, since: bound.since } : { state: 'unbound', reason: bound.state === 'bound' ? 'not_the_live_version' : bound.reason },
  };
}
export const alarmKey = (a: ResourceId & { rule: string }): string => `${a.rule} ${resourceKey(a)} ${a.environment}`;
/** A site that never had enough traffic to compare with. Reading it again would not help. */
const unjudged = (v: Verdict): boolean => v.kind === 'drop' && ['TOO_LITTLE_HISTORY', 'TOO_LITTLE_TRAFFIC'].includes(v.reason);
/** Edge errors without Worker errors speak against the Worker, and the other way round. */
const related = (kind: IncidentClass, v: Verdict): boolean => (kind === 'edge-errors' && v.rule === 'worker.error_share') || ((kind === 'worker-errors' || kind === 'release-regression') && v.rule === 'http.server_errors');

import { deriveId } from '#shared';
import type { EvidenceItem } from '../../../src/diagnosis/index.ts';
import { bindVersion, toEvidence, validatesCurrent, type ReleaseHistory } from '../observations/index.ts';
import type { Verdict } from './detect.ts';

export const INCIDENT_CLASSES = ['release-regression', 'resource-exhaustion', 'worker-errors', 'edge-errors', 'queue-delivery', 'queue-backlog', 'database-slow', 'build-failure', 'cost'] as const;
export type IncidentClass = (typeof INCIDENT_CLASSES)[number];
export type Incident = {
  /** Equal for the same class and resource while it is open, so repeated alarms are one incident. */
  id: string; class: IncidentClass; resource: string; environment: Verdict['environment'];
  firstWindow: string; lastWindow: string;
  /** `supported` when independent signals agree or a version is bound. `single-signal` needs more reading first. */
  basis: 'supported' | 'single-signal';
  supporting: EvidenceItem[]; contradicting: EvidenceItem[];
  /** What nobody could read. Each entry can change the answer. */
  missing: string[];
  /** The live version, if the evidence is about it alone. */
  version: { state: 'bound'; ref: string } | { state: 'unbound'; reason: string };
};
/** Which resources belong together, from the owner's configuration: a Worker with its queues, databases and host. */
export type Topology = Readonly<Record<string, { related: readonly string[] }>>;
const CLASS: Record<string, IncidentClass> = {
  'worker.error_share': 'worker-errors', 'worker.exceeded_resources': 'resource-exhaustion', 'worker.cpu': 'resource-exhaustion', 'http.server_errors': 'edge-errors', 'queue.dead_letters': 'queue-delivery', 'queue.backlog_age': 'queue-backlog', 'd1.slow': 'database-slow', 'ai.cost': 'cost', 'billing.cost': 'cost', 'build.failed': 'build-failure',
};
/** The class that explains the others comes first. */
const ORDER: readonly IncidentClass[] = ['resource-exhaustion', 'worker-errors', 'edge-errors', 'queue-delivery', 'queue-backlog', 'database-slow', 'build-failure', 'cost'];
const evidence = (list: Verdict[]): EvidenceItem[] => [...new Map(list.flatMap((v) => v.evidence.map(toEvidence)).map((e) => [e.ref, e])).values()];

/** Groups the anomalies of related resources. Deterministic: the same verdicts give the same incidents. */
export function classify(verdicts: readonly Verdict[], context: { topology: Topology; releases: Readonly<Record<string, ReleaseHistory>>; before: readonly Verdict[] }): Incident[] {
  const left = new Set(verdicts.filter((v) => v.state === 'anomaly'));
  const incidents: Incident[] = [];
  const owners = [...Object.keys(context.topology).sort(), ...[...left].map((v) => v.resource).sort()];
  for (const owner of new Set(owners)) {
    const family = new Set([owner, ...(context.topology[owner]?.related ?? [])]);
    const group = [...left].filter((v) => family.has(v.resource));
    if (group.length === 0) continue;
    const found = ORDER.filter((c) => group.some((v) => CLASS[v.rule] === c));
    // Cost and builds have causes of their own. They do not explain errors, and errors do not explain them.
    const apart = found.filter((c) => c === 'cost' || c === 'build-failure'); const joined = found.filter((c) => c !== 'cost' && c !== 'build-failure');
    for (const classes of [joined, ...apart.map((c) => [c])] as IncidentClass[][]) {
      const [head] = classes; if (!head) continue;
      const mine = group.filter((v) => classes.includes(CLASS[v.rule] ?? 'cost'));
      const first = mine.find((v) => CLASS[v.rule] === head) as Verdict;
      incidents.push(describe(head, first, mine, verdicts.filter((v) => family.has(v.resource)), context));
    }
    for (const v of group) left.delete(v);
  }
  return incidents.sort((a, b) => (a.id < b.id ? -1 : 1));
}

function describe(head: IncidentClass, first: Verdict, mine: Verdict[], family: Verdict[], context: Parameters<typeof classify>[1]): Incident {
  const history = context.releases[first.resource];
  const bound = history ? bindVersion(first.window, history) : { state: 'unbound' as const, reason: 'history_unknown' };
  const onlyLive = history !== undefined && validatesCurrent(first.window, history);
  // A regression needs three things: the live version alone in the window, and the same rule normal under another version just before.
  const earlier = context.before.filter((v) => v.rule === first.rule && v.resource === first.resource && v.window.to <= first.window.from).sort((a, b) => (a.window.to < b.window.to ? 1 : -1))[0];
  const earlierBound = earlier && history ? bindVersion(earlier.window, history) : null;
  const regression = (head === 'worker-errors' || head === 'resource-exhaustion') && onlyLive && bound.state === 'bound' && earlier?.state === 'normal' && earlierBound?.state === 'bound' && earlierBound.ref !== bound.ref;
  const kind: IncidentClass = regression ? 'release-regression' : head;
  return {
    id: deriveId('art', 'cloudflare-incident', head, first.resource, first.environment), class: kind, resource: first.resource, environment: first.environment,
    firstWindow: mine.map((v) => v.window.from).sort()[0] ?? first.window.from, lastWindow: mine.map((v) => v.window.to).sort().at(-1) ?? first.window.to,
    basis: regression || new Set(mine.map((v) => v.signal)).size > 1 ? 'supported' : 'single-signal',
    supporting: evidence([...mine, ...(regression && earlier ? [earlier] : [])]), contradicting: evidence(family.filter((v) => v.state === 'normal' && related(kind, v))),
    missing: [...family.filter((v) => v.state === 'unknown').map((v) => `${v.rule} of ${v.resource}: ${v.reason}`), ...(bound.state === 'unbound' && first.signal.startsWith('worker.') ? [`version of ${first.resource}: ${bound.reason}`] : [])].sort(),
    version: bound.state === 'bound' && onlyLive ? { state: 'bound', ref: bound.ref } : { state: 'unbound', reason: bound.state === 'bound' ? 'not_the_live_version' : bound.reason },
  };
}
/** Edge errors without Worker errors speak against the Worker, and the other way round. */
const related = (kind: IncidentClass, v: Verdict): boolean => (kind === 'edge-errors' && v.rule === 'worker.error_share') || ((kind === 'worker-errors' || kind === 'release-regression') && v.rule === 'http.server_errors');

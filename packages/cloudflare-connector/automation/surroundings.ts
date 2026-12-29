import { parseUtc } from '#shared';
import { historyProblem, type ReleaseHistory } from '../observations/index.ts';
import type { Incident, Topology } from './classify.ts';
import { historyOf } from './detect.ts';

/**
 * One difference between two inventories, as a portable record. Nobody knows the moment of the change, only that it
 * lies between the two reads. `resource` is the alias that observations use.
 */
export type InfrastructureChange = { account: string; resource: string; /** Without it, nobody knows whether the change belongs to the environment of an incident. */ environment?: Incident['environment']; what: 'added' | 'changed' | 'missing' | 'unproven'; notBefore: string; notAfter: string; /** Digest of the evidence. */ evidence: string };
export type Nearby = {
  kind: 'deployment' | 'infrastructure'; resource: string; relation: 'same' | 'related'; what: string; notBefore: string; notAfter: string;
  /** `unclear`: the change could lie before the first bad window or in it. */
  position: 'before' | 'during' | 'unclear'; evidence: string | null;
};
export type Surroundings = {
  /** `none_seen` needs complete lists for the whole time. Without them the answer is `unknown`, also when something was found. */
  state: 'candidates' | 'none_seen' | 'unknown';
  events: Nearby[]; /** What was not read, or cannot be used. */ unread: string[];
  /** Being close in time is a reason to look, and never the proof of a cause. */
  cause: 'not_established';
};
/** What changed in and around the resources of an incident, before it began and while it lasted. */
export function surroundings(incident: Incident, at: { topology: Topology; releases: Readonly<Record<string, ReleaseHistory>>; /** Null when no two inventories were compared. `from` and `to` are the times between which the comparison sees changes. */ infrastructure: { from: string; to: string; changes: readonly InfrastructureChange[] } | null; withinMs?: number }): Surroundings {
  const [first, last] = [parseUtc(incident.firstWindow), parseUtc(incident.lastWindow)]; const start = first - (at.withinMs ?? 6 * 3_600_000);
  const own = new Set([incident.resource, ...incident.alarms.map((a) => a.resource)]);
  const family = new Set([...own, ...Object.entries(at.topology).filter(([owner, { related }]) => own.has(owner) || related.some((r) => own.has(r))).flatMap(([owner, { related }]) => [owner, ...related])]);
  const events: Nearby[] = []; const unread: string[] = [];
  const add = (e: Omit<Nearby, 'relation' | 'position'>): void => {
    const [a, b] = [parseUtc(e.notBefore), parseUtc(e.notAfter)]; if (b < start || a >= last) return;
    events.push({ ...e, relation: own.has(e.resource) ? 'same' : 'related', position: b <= first ? 'before' : a > first && b < last ? 'during' : 'unclear' });
  };
  const workers = new Set([...incident.alarms.filter((a) => a.rule.startsWith('worker.')).map((a) => a.resource), ...[...family].filter((r) => Object.hasOwn(at.releases, `${incident.account}/${r}`))]);
  for (const resource of [...workers].sort()) {
    const h = historyOf(at.releases, { account: incident.account, resource, environment: incident.environment });
    if (!h || h.state === 'unknown') { unread.push(`deployments of ${resource}: ${!h ? 'not_read' : h.reason === 'history_of_another_resource' ? h.reason : 'history_unknown'}`); continue; }
    const problem = historyProblem(h.deployments); if (problem) { unread.push(`deployments of ${resource}: ${problem}`); continue; }
    // The list has to reach over the whole time, and not only over one window of a metric.
    const oldest = h.deployments.at(-1); if (!h.complete || !oldest || parseUtc(oldest.at) > start) unread.push(`deployments of ${resource}: history_too_short`);
    if (h.readAt === undefined || parseUtc(h.readAt) < last) unread.push(`deployments of ${resource}: ${h.readAt === undefined ? 'history_undated' : 'history_outdated'}`);
    for (const d of h.deployments) add({ kind: 'deployment', resource, what: d.versions.length === 1 ? 'one_version' : 'split_traffic', notBefore: d.at, notAfter: d.at, evidence: d.versions.map((v) => v.ref).sort().join('+') });
  }
  if (!at.infrastructure) unread.push('infrastructure: not_read');
  else {
    if (parseUtc(at.infrastructure.from) > start || parseUtc(at.infrastructure.to) < last) unread.push('infrastructure: only_partly_read');
    for (const c of at.infrastructure.changes) if (c.account === incident.account && family.has(c.resource) && (c.environment === undefined || c.environment === incident.environment)) {
      if (c.environment === undefined) unread.push(`infrastructure of ${c.resource}: environment_not_named`);
      if (c.what === 'unproven') unread.push(`infrastructure of ${c.resource}: unproven`);
      add({ kind: 'infrastructure', resource: c.resource, what: c.what, notBefore: c.notBefore, notAfter: c.notAfter, evidence: c.evidence });
    }
  }
  events.sort((a, b) => (a.notAfter < b.notAfter ? 1 : a.notAfter > b.notAfter ? -1 : `${a.resource} ${a.kind}` < `${b.resource} ${b.kind}` ? -1 : 1));
  return { state: unread.length > 0 ? 'unknown' : events.length > 0 ? 'candidates' : 'none_seen', events, unread: [...new Set(unread)].sort(), cause: 'not_established' };
}

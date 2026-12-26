import { AxalError, deriveId, digestOf } from '#shared';
import { ACTIONS, type ActionId, type Proposal } from './propose.ts';
import { AUTONOMOUS_EXECUTION } from './supervisor.ts';

/** A copy of the local things an action could touch. The simulation gets the copy and never the original. */
export type Workspace = { rereads: string[]; merged: Record<string, string[]>; drafts: string[] };
export type Simulation = {
  schemaVersion: 'axal.cloudflare.simulation/1'; id: string; proposal: string; action: ActionId;
  before: string; after: string; undone: string;
  /** Paths of the workspace that would change. An action that touches more than its own is refused. */
  touched: (keyof Workspace)[];
  reversible: boolean; executed: false;
};
const OWN: Partial<Record<ActionId, keyof Workspace>> = { 'evidence.reread': 'rereads', 'incident.merge': 'merged', 'task.draft': 'drafts' };

/**
 * Shows what a local action would do and that it can be undone, on a copy. A change of Cloudflare is
 * never simulated here: that is the preview of the operations module. Nothing is written anywhere.
 */
export function simulateLocal(p: Proposal, workspace: Workspace, at: { stopped: boolean; into?: string }): Simulation {
  if (at.stopped) throw new AxalError('STOPPED', 'everything is stopped');
  const own = OWN[p.action];
  if (!ACTIONS[p.action].local || !own || p.change !== null) throw new AxalError('NOT_LOCAL', 'only a local action without a change can be tried here');
  const copy = structuredClone(workspace); const before = digestOf(copy); const parts = (w: Workspace) => ({ rereads: digestOf(w.rereads), merged: digestOf(w.merged), drafts: digestOf(w.drafts) }); const start = parts(copy);
  const into = at.into ?? p.incident; const list = own === 'merged' ? (Object.hasOwn(copy.merged, into) ? copy.merged[into] ?? [] : []) : copy[own];
  // Doing it twice is the same as doing it once.
  const added = !list.includes(p.id); const next = added ? [...list, p.id] : list;
  if (own === 'merged') copy.merged = { ...copy.merged, [into]: next }; else copy[own] = next;
  const after = digestOf(copy); const end = parts(copy); const touched = (Object.keys(end) as (keyof Workspace)[]).filter((k) => end[k] !== start[k]);
  if (added) {
    const back = next.filter((x) => x !== p.id);
    if (own !== 'merged') copy[own] = back;
    else { copy.merged = { ...copy.merged, [into]: back }; if (!Object.hasOwn(workspace.merged, into)) delete copy.merged[into]; }
  }
  const undone = digestOf(copy);
  return { schemaVersion: 'axal.cloudflare.simulation/1', id: deriveId('art', 'cloudflare-simulation', p.digest, before), proposal: p.id, action: p.action, before, after, undone, touched, reversible: undone === before && touched.every((t) => t === own), executed: AUTONOMOUS_EXECUTION };
}

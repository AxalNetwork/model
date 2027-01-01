import type { Clock, Database } from '#shared';
import { PlannerEngine } from '../planner/index.ts';

export type Operator = { project: string; policyVersion: string; clock: Clock; actorId: string };
/**
 * The command line cannot tell who is typing (#4), so this engine may stop and cancel work, and
 * can never approve, resume or reconcile it.
 */
export const operatorEngine = (db: Database, o: Operator, initialize = true): PlannerEngine => new PlannerEngine({
  db, clock: o.clock, project: o.project, policyVersion: o.policyVersion,
  authority: { mayDecide: (actorId, action) => actorId === o.actorId && action === 'plan.cancel', isAuthentic: () => false },
}, initialize);

/** Read-only observations of Cloudflare (#36). Other modules import from here only. */
import type { Clock } from '../contracts.ts';
import { QueryBudget } from './budget.ts';
import { GraphReader } from './graph-read.ts';
import type { HostSession, ReadPort } from './port.ts';
import { RestReader } from './rest-read.ts';
import { Scope } from './scope.ts';

export * from './port.ts';
export * from './observation.ts';
export * from './budget.ts';
export * from './catalog.ts';
export * from './conflicts.ts';
export * from './costs.ts';
export * from './coverage.ts';
export { connectorPort, observationOperations, sessionOf } from './connector-port.ts';
export * from './evidence.ts';
export * from './identity.ts';
export * from './incident.ts';
export * from './releases.ts';
export * from './scope.ts';
export * from './unsupported.ts';
export { asList, asNumber, asRecord, asTime, Call, type Json, type ReadContext } from './call.ts';
export { queryText, settingsText } from './graphql.ts';
export { GraphReader } from './graph-read.ts';
export { RestReader, type Bill, type BuildRun, type Charge } from './rest-read.ts';

/** Everything one session can read. The caller gives it an authenticated session and the connector's port. */
export function openReader(at: { session: HostSession; port: ReadPort; clock: Clock; budget?: QueryBudget }): { scope: Scope; graph: GraphReader; rest: RestReader; budget: QueryBudget } {
  const scope = new Scope(at.session);
  const budget = at.budget ?? new QueryBudget(at.clock);
  const context = { scope, port: at.port, budget, clock: at.clock };
  return { scope, graph: new GraphReader(context), rest: new RestReader(context), budget };
}

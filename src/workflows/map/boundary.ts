/** Gives the schema report the guards of a route: what each one refuses, and the places its answer comes from. */
import type { BoundaryReader, GraphQueries } from '../../graph/index.ts';
import { domainOf } from './domains.ts';
import { traceWorkflow, type BlobReader } from './trace.ts';

export function boundaryReader(graph: GraphQueries, source: BlobReader): BoundaryReader {
  return async (method, path) => {
    let trace;
    try { trace = await traceWorkflow({ method, path }, { graph, source }); } catch { return null; }
    const guards = trace.guards.filter((guard) => guard.kind === 'authentication' || guard.kind === 'authorization' || guard.kind === 'plan').map((guard) => ({
      text: `${guard.kind} ${guard.status}${guard.code ? ` ${guard.code}` : ''}${guard.condition ? ` when ${guard.condition}` : ''}`,
      kind: guard.kind, basis: [...new Set(guard.basis.map((item) => item.kind))].sort(), ref: guard.ref,
      functions: [...new Set([...guard.decidedBy, ...guard.restsOn])].sort(),
      // A guard with a condition of its own reads it where it refuses.
      places: [guard.ref, ...guard.basis.map((item) => item.ref)],
    }));
    return { workflow: domainOf(trace.route.path) ?? null, authentication: trace.access.authentication, authorization: trace.access.authorization, guards, limits: trace.access.limits };
  };
}

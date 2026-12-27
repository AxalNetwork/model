/** Numbers that somebody will look for and that this package cannot read. Asking for one gives a reason and never a zero. */
export type UnsupportedSignal = {
  signal: string; about: string;
  why:
    | 'NOT_DOCUMENTED' // no page that we found names the field
    | 'NEEDS_INTROSPECTION' // the page says that more fields exist and does not name the filter we need
    | 'CONNECTOR_CANNOT_NAME_IT'; // documented, but a read of the connector cannot point at the resource yet
  /** What comes closest, or null. */
  instead: string | null; documentation: string;
};
const DOCS = 'https://developers.cloudflare.com';
/** Checked against the documentation on 2026-12-27. */
export const UNSUPPORTED_SIGNALS: readonly UnsupportedSignal[] = [
  { signal: 'worker.wall_time', about: 'How long a Worker took from start to end', why: 'NOT_DOCUMENTED', instead: 'worker.invocations cpu_p99, which leaves out waiting', documentation: `${DOCS}/analytics/graphql-api/tutorials/querying-workers-metrics/` },
  { signal: 'http.latency', about: 'How long a visitor waited', why: 'NOT_DOCUMENTED', instead: null, documentation: `${DOCS}/analytics/graphql-api/migration-guides/graphql-api-analytics/` },
  { signal: 'd1.failed_queries', about: 'Statements that D1 refused or could not finish', why: 'NOT_DOCUMENTED', instead: 'worker.log_errors of the Worker that sent them', documentation: `${DOCS}/d1/observability/metrics-analytics/` },
  { signal: 'durable_object.requests', about: 'Requests, CPU and storage of one Durable Object namespace', why: 'NEEDS_INTROSPECTION', instead: 'worker.invocations of the Worker that has the class', documentation: `${DOCS}/durable-objects/observability/metrics-and-analytics/` },
  { signal: 'vectorize.queries', about: 'Queries and stored dimensions of a Vectorize index', why: 'NOT_DOCUMENTED', instead: null, documentation: `${DOCS}/vectorize/` },
  { signal: 'hyperdrive.queries', about: 'Queries and pool size of a Hyperdrive configuration', why: 'CONNECTOR_CANNOT_NAME_IT', instead: null, documentation: `${DOCS}/hyperdrive/observability/metrics/` },
  { signal: 'r2.storage_in_jurisdiction', about: 'Storage of a bucket in a jurisdiction such as eu', why: 'CONNECTOR_CANNOT_NAME_IT', instead: null, documentation: `${DOCS}/r2/platform/metrics-analytics/` },
];
export const unsupportedSignal = (signal: string): UnsupportedSignal | null => UNSUPPORTED_SIGNALS.find((u) => u.signal === signal) ?? null;

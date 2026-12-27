import type { ResourceKind } from './port.ts';
import type { Unit } from './observation.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DOCS = 'https://developers.cloudflare.com';

export type GraphMetric = {
  name: string;
  /** `count`, or a group and a field such as `sum.requests`. Settings call the same field `sum_requests`. */
  select: string;
  unit: Unit;
  aggregate: 'sum' | 'max_of_buckets';
  scale?: number;
  /** A sum of zero with usage behind it means "no price known", not "free". */
  zeroNeedsNoUsage?: true;
};
export type Label = {
  name: string;
  dimension: string;
  /** The only values that may leave the module. Anything else becomes `other`. */
  values: readonly string[];
  /** Turns the raw value into one of `values`, for example a status code into its class. */
  classify?: (raw: unknown) => string;
  /** Report these even when no row names them, so that "none seen" is said out loud. */
  always?: readonly string[];
};
export type GraphTemplate = {
  id: string;
  signal: string;
  transport: 'graphql';
  dataset: string;
  parent: 'accounts' | 'zones';
  resource: ResourceKind;
  /** The filter that pins the resource. The same field is read back and must match. */
  field: string;
  /** Constant filters, for example one action type. */
  where: Readonly<Record<string, string | number>>;
  bucket: { field: string; ms: number };
  labels: readonly Label[];
  metrics: readonly GraphMetric[];
  /** Whether the dataset documents `avg.sampleInterval`. Without it the sampling stays unknown. */
  sampleInterval: boolean;
  /** Our upper bounds. The account's own settings can only make them tighter. */
  maxWindowMs: number;
  retentionMs: number;
  /** How long the newest rows may still change. Our assumption, not a documented promise. */
  settleMs: number;
  staleAfterMs: number;
  shared: boolean;
  /** Pairs `[a, b]` where a can never be larger than b. A row that breaks this makes both numbers unusable. */
  atMost?: readonly (readonly [string, string])[];
  caveats: readonly string[];
  documentation: string;
};

const common = { transport: 'graphql', parent: 'accounts', where: {}, labels: [], bucket: { field: 'datetimeHour', ms: HOUR }, sampleInterval: false, maxWindowMs: 7 * DAY, retentionMs: 30 * DAY, settleMs: 10 * 60_000, staleAfterMs: 30 * 60_000, shared: false } as const;
const httpClass = (raw: unknown): string => (typeof raw === 'number' && raw >= 100 && raw < 600 ? `${Math.floor(raw / 100)}xx` : 'other');

/**
 * Every GraphQL read this package can make. There is no way to pass another query. Field names come
 * from the linked pages, read on 2026-12-25. `datetimeHour` is a common dimension that not every
 * page lists, so a dataset without it answers with an error and the reader reports `malformed`.
 */
export const GRAPH_TEMPLATES: readonly GraphTemplate[] = [
  {
    ...common, id: 'cf.worker.invocations', signal: 'worker.invocations', dataset: 'workersInvocationsAdaptive', resource: 'worker', field: 'scriptName',
    labels: [{ name: 'status', dimension: 'status', values: ['success', 'clientDisconnected', 'scriptThrewException', 'exceededResources', 'internalError'] }],
    metrics: [
      { name: 'requests', select: 'sum.requests', unit: 'requests', aggregate: 'sum' },
      { name: 'errors', select: 'sum.errors', unit: 'errors', aggregate: 'sum' },
      { name: 'subrequests', select: 'sum.subrequests', unit: 'requests', aggregate: 'sum' },
      { name: 'cpu_p50', select: 'quantiles.cpuTimeP50', unit: 'microseconds', aggregate: 'max_of_buckets' },
      { name: 'cpu_p99', select: 'quantiles.cpuTimeP99', unit: 'microseconds', aggregate: 'max_of_buckets' },
      { name: 'memory_p99', select: 'quantiles.memoryUsageBytesP99', unit: 'bytes', aggregate: 'max_of_buckets' },
    ],
    atMost: [['errors', 'requests'], ['cpu_p50', 'cpu_p99']], caveats: ['CPU_UNIT_NOT_STATED_ON_THE_PAGE', 'INVOCATION_STATUS_IS_NOT_HTTP_STATUS'], documentation: `${DOCS}/analytics/graphql-api/tutorials/querying-workers-metrics/`,
  },
  {
    ...common, id: 'cf.http.status', signal: 'http.status', dataset: 'httpRequestsAdaptiveGroups', parent: 'zones', resource: 'hostname', field: 'clientRequestHTTPHost', where: { requestSource: 'eyeball' },
    labels: [{ name: 'class', dimension: 'edgeResponseStatus', values: ['1xx', '2xx', '3xx', '4xx', '5xx'], classify: httpClass, always: ['5xx'] }],
    metrics: [{ name: 'requests', select: 'count', unit: 'requests', aggregate: 'sum' }, { name: 'response_bytes', select: 'sum.edgeResponseBytes', unit: 'bytes', aggregate: 'sum' }],
    sampleInterval: true, caveats: [], documentation: `${DOCS}/analytics/graphql-api/migration-guides/graphql-api-analytics/`,
  },
  {
    ...common, id: 'cf.queue.delivery', signal: 'queue.delivery', dataset: 'queueMessageOperationsAdaptiveGroups', resource: 'queue', field: 'queueId', where: { actionType: 'DeleteMessage' },
    labels: [{ name: 'outcome', dimension: 'outcome', values: ['success', 'dlq', 'fail'], always: ['dlq', 'fail'] }],
    metrics: [{ name: 'messages', select: 'count', unit: 'messages', aggregate: 'sum' }],
    caveats: ['DELETED_FOR_GOOD_WITHOUT_A_DEAD_LETTER_QUEUE'], documentation: `${DOCS}/queues/observability/metrics/`,
  },
  {
    ...common, id: 'cf.queue.backlog_history', signal: 'queue.backlog', dataset: 'queueBacklogAdaptiveGroups', resource: 'queue', field: 'queueId',
    metrics: [{ name: 'backlog_messages', select: 'avg.messages', unit: 'messages', aggregate: 'max_of_buckets' }, { name: 'backlog_bytes', select: 'avg.bytes', unit: 'bytes', aggregate: 'max_of_buckets' }],
    caveats: ['DATASET_NAMED_TWO_WAYS_ON_THE_PAGE', 'HOURLY_AVERAGE_HIDES_PEAKS'], documentation: `${DOCS}/queues/observability/metrics/`,
  },
  {
    ...common, id: 'cf.d1.activity', signal: 'd1.activity', dataset: 'd1AnalyticsAdaptiveGroups', resource: 'd1', field: 'databaseId',
    metrics: [
      { name: 'read_queries', select: 'sum.readQueries', unit: 'queries', aggregate: 'sum' },
      { name: 'write_queries', select: 'sum.writeQueries', unit: 'queries', aggregate: 'sum' },
      { name: 'rows_read', select: 'sum.rowsRead', unit: 'rows', aggregate: 'sum' },
      { name: 'rows_written', select: 'sum.rowsWritten', unit: 'rows', aggregate: 'sum' },
      { name: 'query_p90', select: 'quantiles.queryBatchTimeMsP90', unit: 'milliseconds', aggregate: 'max_of_buckets' },
    ],
    caveats: ['D1_MISSES_FAILURES_BEFORE_SQL', 'D1_TIME_EXCLUDES_QUEUEING'], documentation: `${DOCS}/d1/observability/metrics-analytics/`,
  },
  {
    ...common, id: 'cf.d1.storage', signal: 'd1.storage', dataset: 'd1StorageAdaptiveGroups', resource: 'd1', field: 'databaseId',
    metrics: [{ name: 'database_bytes', select: 'max.databaseSizeBytes', unit: 'bytes', aggregate: 'max_of_buckets' }],
    caveats: [], documentation: `${DOCS}/d1/observability/metrics-analytics/`,
  },
  {
    ...common, id: 'cf.kv.operations', signal: 'kv.operations', dataset: 'kvOperationsAdaptiveGroups', resource: 'kv', field: 'namespaceId',
    labels: [{ name: 'action', dimension: 'actionType', values: ['read', 'write', 'delete', 'list'] }],
    metrics: [{ name: 'operations', select: 'sum.requests', unit: 'operations', aggregate: 'sum' }],
    caveats: [], documentation: `${DOCS}/kv/observability/metrics-analytics/`,
  },
  {
    ...common, id: 'cf.ai_gateway.usage', signal: 'ai_gateway.usage', dataset: 'aiGatewayRequestsAdaptiveGroups', resource: 'ai_gateway', field: 'gateway',
    metrics: [{ name: 'requests', select: 'count', unit: 'requests', aggregate: 'sum' }, { name: 'estimated_cost', select: 'sum.cost', unit: 'usd_micros', aggregate: 'sum', scale: 1_000_000, zeroNeedsNoUsage: true }],
    maxWindowMs: 32 * DAY, retentionMs: 62 * DAY, caveats: ['COST_IS_AN_ESTIMATE_NOT_A_BILL', 'MODELS_WITHOUT_A_PRICE_COUNT_AS_NOTHING'], documentation: `${DOCS}/ai-gateway/observability/analytics/`,
  },
  {
    ...common, id: 'cf.r2.storage', signal: 'r2.storage', dataset: 'r2StorageAdaptiveGroups', resource: 'r2', field: 'bucketName',
    metrics: [
      { name: 'payload_bytes', select: 'max.payloadSize', unit: 'bytes', aggregate: 'max_of_buckets' }, { name: 'metadata_bytes', select: 'max.metadataSize', unit: 'bytes', aggregate: 'max_of_buckets' },
      { name: 'objects', select: 'max.objectCount', unit: 'objects', aggregate: 'max_of_buckets' }, { name: 'unfinished_uploads', select: 'max.uploadCount', unit: 'uploads', aggregate: 'max_of_buckets' },
    ],
    retentionMs: 31 * DAY, caveats: ['HOUR_NOT_LISTED_ON_THE_PAGE'], documentation: `${DOCS}/r2/platform/metrics-analytics/`,
  },
  {
    ...common, id: 'cf.r2.operations', signal: 'r2.operations', dataset: 'r2OperationsAdaptiveGroups', resource: 'r2', field: 'bucketName',
    labels: [{ name: 'status', dimension: 'actionStatus', values: ['success', 'userError', 'internalError'], always: ['internalError'] }],
    metrics: [{ name: 'operations', select: 'sum.requests', unit: 'operations', aggregate: 'sum' }],
    retentionMs: 31 * DAY, caveats: ['HOUR_NOT_LISTED_ON_THE_PAGE'], documentation: `${DOCS}/r2/platform/metrics-analytics/`,
  },
  {
    ...common, id: 'cf.workflow.events', signal: 'workflow.events', dataset: 'workflowsAdaptiveGroups', resource: 'workflow', field: 'workflowName',
    // Events of single steps are in the dataset too. They count as `other`.
    labels: [{ name: 'event', dimension: 'eventType', values: ['WORKFLOW_QUEUED', 'WORKFLOW_START', 'WORKFLOW_SUCCESS', 'WORKFLOW_FAILURE', 'WORKFLOW_TERMINATED'], always: ['WORKFLOW_FAILURE'] }],
    metrics: [{ name: 'events', select: 'count', unit: 'events', aggregate: 'sum' }],
    retentionMs: 31 * DAY, caveats: ['TOTAL_INCLUDES_STEPS', 'TIME_FILTER_NOT_LISTED_ON_THE_PAGE'], documentation: `${DOCS}/workflows/observability/metrics-analytics/`,
  },
];

export const REST_TEMPLATES = {
  'cf.worker.builds': { signal: 'worker.builds', documentation: `${DOCS}/workers/ci-cd/builds/api-reference/`, dataset: 'builds', retentionMs: 90 * DAY },
  'cf.worker.deployments': { signal: 'worker.deployments', documentation: `${DOCS}/workers/versions-and-deployments/`, dataset: 'deployments', retentionMs: null },
  'cf.worker.log_errors': { signal: 'worker.log_errors', documentation: `${DOCS}/workers/observability/query-builder/`, dataset: 'workers-logs', retentionMs: 7 * DAY },
  'cf.worker.traces': { signal: 'worker.traces', documentation: `${DOCS}/workers/observability/traces/`, dataset: 'workers-traces', retentionMs: 7 * DAY },
  'cf.queue.backlog': { signal: 'queue.backlog', documentation: `${DOCS}/queues/observability/metrics/`, dataset: 'queue-metrics', retentionMs: null },
  'cf.account.billing': { signal: 'account.billing', documentation: `${DOCS}/api/resources/billing/subresources/usage/`, dataset: 'billable-usage', retentionMs: null },
} as const;
export type RestTemplateId = keyof typeof REST_TEMPLATES;

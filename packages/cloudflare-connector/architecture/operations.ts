import { SCHEMA_SQL, TELEMETRY_WINDOW_MS, telemetryCount } from './posts.ts';
import type { Field, JsonTemplate, Operation, Pagination, Param, Permission, ResourceKind } from './types.ts';

/** Every read of the core. The data was checked against Cloudflare's OpenAPI document; see contracts/. */

export const str = (from: string): Field => ({ type: 'string', from });
export const key = (from: string): Field => ({ type: 'string', from, required: true, max: 255 });
export const int = (from: string): Field => ({ type: 'integer', from });
export const num = (from: string): Field => ({ type: 'number', from });
export const bool = (from: string): Field => ({ type: 'boolean', from });
const strings = (from: string): Field => ({ type: 'strings', from });
const ref = (from: string, kind: ResourceKind, by: 'name' | 'id' = 'name', type?: string): Field => ({ type: 'ref', from, kind, by, ...(type ? { when: { from: 'type', equals: type } } : {}), ...(kind === 'r2' ? { jurisdictionFrom: 'jurisdiction' } : {}) });
export const list = (from: string, fields: Record<string, Field>): Field => ({ type: 'list', from, fields });

export const named = (kind: ResourceKind, as: 'name' | 'id', param: string, what: string): Param => ({ type: 'resource', kind, as, param, description: `The ${what}.` });
export const worker = named('worker', 'name', 'script_name', 'Worker');
const taggedWorker = named('worker', 'id', 'external_script_id', 'Worker');
const database = named('d1', 'id', 'database_id', 'D1 database');
const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const table: Param = { type: 'pattern', pattern: '^[A-Za-z][A-Za-z0-9_]{0,62}$', maxLength: 63, param: 'table', description: 'The table.' };

const moment = (param: string, what: string): Param => ({ type: 'integer', minimum: 1_577_836_800_000, maximum: 4_102_444_800_000, param, description: `${what} Milliseconds since 1970.` });

export const NONE: Pagination = { style: 'none' };
export const paged = (maxPerPage: number, defaultPerPage: number, total: 'result_info' | 'empty_page' = 'result_info', minPerPage = 1): Pagination => ({ style: 'page', minPerPage, maxPerPage, defaultPerPage, total });

export const groups = (...anyOf: string[]): Permission => ({ anyOf, basis: 'openapi' });
const sibling = (...anyOf: string[]): Permission => ({ anyOf, basis: 'sibling' });
const WORKERS = groups('Workers Scripts Read');

export const ALL_PLANS = 'All plans, as the OpenAPI document states.';
const UNSTATED = 'The OpenAPI document states none.';
const FREE_AND_PAID = 'Free and Paid Workers plans.';
const PAID = 'Needs the Workers Paid plan.';

type Rest = Omit<Operation, 'effect' | 'idempotent' | 'capability' | 'approval' | 'risk' | 'scope' | 'request' | 'input' | 'entitlement' | 'pagination' | 'docs' | 'result'> & {
  /** `METHOD path operationId`; `A` stands for the account and `Z` for the zone. */
  call: string; query?: Record<string, string>; sql?: string; r2?: true; telemetry?: { readonly [key: string]: JsonTemplate }; window?: Operation['window']; risk?: Operation['risk']; input?: Record<string, Param>; entitlement?: string; pagination?: Pagination;
  result: Omit<Operation['result'], 'shape' | 'at'> & { one?: string; list?: string };
};
export function read(r: Rest): Operation {
  const { call, query, sql, r2, telemetry, risk = 'metadata', input = {}, entitlement = UNSTATED, pagination = NONE, result: { one, list: many, ...result }, ...rest } = r;
  const [short = '', operationId = ''] = call.split(' ');
  const path = short.replace(/^A/, '/accounts/{account_id}').replace(/^Z/, '/zones/{zone_id}');
  return {
    ...rest, effect: 'read', idempotent: true, risk, approval: risk === 'schema' ? 'exact' : 'none', capability: risk === 'schema' ? 'cloudflare.schema.read' : 'cloudflare.read',
    scope: path.startsWith('/zones/') ? 'zone' : 'account', input, entitlement, pagination, docs: `https://developers.cloudflare.com/api/operations/${operationId}/`,
    request: sql !== undefined
      ? { protocol: 'rest', method: 'POST', path, body: { sql }, operationId, readBecause: 'The SQL is fixed and only reads the schema, and a token with D1 Read cannot write through this endpoint.' }
      : telemetry ? { protocol: 'rest', method: 'POST', path, body: telemetry, operationId, readBecause: 'The body is fixed, `dry` keeps nothing, and `calculations` returns counts and no event.' }
        : { protocol: 'rest', method: 'GET', path, ...(query ? { query } : {}), ...(r2 ? { headers: { 'cf-r2-jurisdiction': '{jurisdiction}' } } : {}), operationId },
    result: { ...result, shape: many === undefined ? 'one' : 'list', at: many ?? one ?? 'result' },
  };
}

const zoneFields = { name: key('name'), id: key('id'), status: str('status'), type: str('type'), paused: bool('paused'), plan: str('plan.name'), nameServers: strings('name_servers'), createdOn: str('created_on'), modifiedOn: str('modified_on') };
/** A binding's name, its kind and what it points to. Values and texts of a binding are never read. */
const bindings = (from: string): Field => list(from, {
  name: key('name'), type: key('type'),
  d1: ref('database_id', 'd1', 'id'), kv: ref('namespace_id', 'kv', 'id', 'kv_namespace'), durableObject: ref('namespace_id', 'durable_object', 'id', 'durable_object_namespace'), r2: ref('bucket_name', 'r2'), jurisdiction: str('jurisdiction'), queue: ref('queue_name', 'queue'), vectorize: ref('index_name', 'vectorize'),
  worker: ref('service', 'worker'), workflow: ref('workflow_name', 'workflow'), script: ref('script_name', 'worker'), className: str('class_name'),
});
const d1Fields = { name: key('name'), id: key('uuid'), version: str('version'), tables: int('num_tables'), bytes: int('file_size'), jurisdiction: str('jurisdiction'), createdOn: str('created_at') };
const inJurisdiction: Record<string, Param> = { jurisdiction: { type: 'jurisdiction', param: 'jurisdiction', optional: true, description: 'Where the bucket keeps its objects. Without it: default. Each jurisdiction is a listing of its own.' } };
const r2Fields = { name: key('name'), location: str('location'), storageClass: str('storage_class'), jurisdiction: { type: 'param', param: 'jurisdiction', from: 'jurisdiction' } satisfies Field as Field, createdOn: str('creation_date') };
const kvFields = { name: key('title'), id: key('id'), jurisdiction: str('jurisdiction') };
const gatewayFields = {
  name: key('id'), authentication: bool('authentication'), cacheTtl: int('cache_ttl'), collectsLogs: bool('collect_logs'), logpush: bool('logpush'),
  rateLimit: int('rate_limiting_limit'), rateInterval: int('rate_limiting_interval'), rateTechnique: str('rate_limiting_technique'), createdOn: str('created_at'), modifiedOn: str('modified_at'),
};
const workflowFields = { name: key('name'), id: key('id'), script: ref('script_name', 'worker'), className: str('class_name'), createdOn: str('created_on'), modifiedOn: str('modified_on'), triggeredOn: str('triggered_on') };
const containerFields = {
  name: key('name'), id: key('id'), image: str('configuration.image'), instances: int('instances'), maxInstances: int('max_instances'), schedulingPolicy: str('scheduling_policy'),
  durableObject: ref('durable_objects.namespace_id', 'durable_object', 'id'), health: str('health.summary'), createdOn: str('created_at'), modifiedOn: str('updated_at'),
};
const versionFields = { id: key('id'), number: int('number'), source: str('metadata.source'), createdOn: str('metadata.created_on') };

const byName = (kind: ResourceKind, from = 'name') => ({ from, kind, by: 'name' as const });
const byId = (kind: ResourceKind, from = 'id') => ({ from, kind, by: 'id' as const });

export const coreOperations: readonly Operation[] = [
  // Accounts and zones
  read({ id: 'account.get', product: 'Accounts', title: 'Get account', description: 'Reads the name and type of the account of a target.', call: 'A accounts-account-details', permission: groups('Account Settings Read'), entitlement: ALL_PLANS, result: { fields: { name: str('name'), type: str('type'), createdOn: str('created_on') }, account: 'id' } }),
  read({ id: 'zones.list', product: 'Zones', title: 'List zones', description: 'Lists the zones of a target.', call: '/zones zones-get', query: { 'account.id': '{account_id}' }, permission: groups('Zone Zone Read'), pagination: paged(50, 20, 'result_info', 5), result: { list: 'result', fields: zoneFields, key: byId('zone'), account: 'account.id' } }),
  read({ id: 'zones.get', product: 'Zones', title: 'Get zone', description: 'Reads the status, plan and name servers of one zone.', call: 'Z zones-0-get', permission: groups('Zone Read', 'Zone Settings Read'), entitlement: ALL_PLANS, result: { fields: zoneFields, key: byId('zone'), account: 'account.id' } }),
  read({ id: 'dns.records.list', product: 'DNS', title: 'List DNS records', description: 'Lists the DNS records of a zone. Comments and tags are left out.', risk: 'configuration', call: 'Z/dns_records dns-records-for-a-zone-list-dns-records', input: { type: { type: 'enum', values: ['A', 'AAAA', 'CAA', 'CNAME', 'HTTPS', 'MX', 'NS', 'SRV', 'SVCB', 'TXT'], query: 'type', optional: true, description: 'Only records of this type.' } }, permission: groups('DNS Read'), entitlement: ALL_PLANS, pagination: paged(500, 50), result: { list: 'result', fields: { name: key('name'), type: key('type'), id: key('id'), content: str('content'), ttl: int('ttl'), proxied: bool('proxied'), createdOn: str('created_on'), modifiedOn: str('modified_on') } } }),

  // Workers
  read({ id: 'workers.list', product: 'Workers', title: 'List Workers', description: 'Lists the Workers of a target, with compatibility date, handlers and last change. No code.', call: 'A/workers/scripts worker-script-list-workers', permission: WORKERS, entitlement: FREE_AND_PAID, result: { list: 'result', fields: { name: key('id'), id: str('tag'), compatibilityDate: str('compatibility_date'), compatibilityFlags: strings('compatibility_flags'), handlers: strings('handlers'), usageModel: str('usage_model'), logpush: bool('logpush'), lastDeployedFrom: str('last_deployed_from'), createdOn: str('created_on'), modifiedOn: str('modified_on') }, key: byName('worker', 'id') } }),
  read({ id: 'workers.settings.get', product: 'Workers', title: 'Get Worker settings', description: 'Reads the settings and bindings of a Worker. A binding shows its name, type and the resource it points to, never a value or a secret.', risk: 'configuration', call: 'A/workers/scripts/{script_name}/settings worker-script-get-settings', input: { worker }, permission: WORKERS, entitlement: FREE_AND_PAID, result: { fields: { compatibilityDate: str('compatibility_date'), compatibilityFlags: strings('compatibility_flags'), usageModel: str('usage_model'), logpush: bool('logpush'), cpuMs: int('limits.cpu_ms'), observability: bool('observability.enabled'), tailConsumers: list('tail_consumers', { worker: ref('service', 'worker') }), bindings: bindings('bindings') } } }),
  read({ id: 'workers.schedules.list', product: 'Workers', title: 'List cron triggers', description: 'Lists the cron schedules of a Worker.', risk: 'configuration', call: 'A/workers/scripts/{script_name}/schedules worker-cron-trigger-get-cron-triggers', input: { worker }, permission: WORKERS, entitlement: FREE_AND_PAID, result: { list: 'result.schedules', fields: { cron: key('cron'), createdOn: str('created_on'), modifiedOn: str('modified_on') } } }),
  read({ id: 'workers.subdomain.get', product: 'Workers', title: 'Get workers.dev state', description: 'Reads whether a Worker is reachable on its workers.dev address and preview addresses.', risk: 'configuration', call: 'A/workers/scripts/{script_name}/subdomain worker-script-get-subdomain', input: { worker }, permission: WORKERS, entitlement: FREE_AND_PAID, result: { fields: { enabled: bool('enabled'), previewsEnabled: bool('previews_enabled') } } }),
  read({ id: 'workers.routes.list', product: 'Workers', title: 'List Worker routes', description: 'Lists the Worker routes of a zone. A route without a Worker turns Workers off for its pattern.', risk: 'configuration', call: 'Z/workers/routes worker-routes-list-routes', permission: groups('Workers Routes Read'), entitlement: FREE_AND_PAID, result: { list: 'result', fields: { id: key('id'), pattern: key('pattern'), worker: ref('script', 'worker') } } }),
  read({ id: 'workers.domains.list', product: 'Workers', title: 'List custom domains', description: 'Lists the custom domains that are attached to Workers.', risk: 'configuration', call: 'A/workers/domains workers.domains.list', permission: WORKERS, entitlement: FREE_AND_PAID, result: { list: 'result', fields: { hostname: key('hostname'), worker: ref('service', 'worker'), zone: ref('zone_id', 'zone', 'id'), environment: str('environment'), enabled: bool('enabled') }, key: byName('worker', 'service') } }),
  read({ id: 'workers.versions.list', product: 'Workers', title: 'List Worker versions', description: 'Lists the uploaded versions of a Worker. Author names are left out.', call: 'A/workers/scripts/{script_name}/versions worker-versions-list-versions', input: { worker }, permission: WORKERS, pagination: paged(100, 10, 'empty_page'), entitlement: FREE_AND_PAID, result: { list: 'result.items', fields: versionFields }, notes: 'The OpenAPI document gives this list no total and no maximum page size. The end is a page that is not full.' }),
  read({ id: 'workers.versions.get', product: 'Workers', title: 'Get Worker version', description: 'Reads one version of a Worker with its bindings and runtime settings.', risk: 'configuration', call: 'A/workers/scripts/{script_name}/versions/{version_id} worker-versions-get-version-detail', input: { worker, versionId: { type: 'pattern', pattern: UUID, maxLength: 36, param: 'version_id', description: 'The id of the version.' } }, permission: WORKERS, entitlement: FREE_AND_PAID, result: { fields: { ...versionFields, handlers: strings('resources.script.handlers'), compatibilityDate: str('resources.script_runtime.compatibility_date'), compatibilityFlags: strings('resources.script_runtime.compatibility_flags'), usageModel: str('resources.script_runtime.usage_model'), bindings: bindings('resources.bindings') } } }),
  read({ id: 'workers.deployments.list', product: 'Workers', title: 'List deployments', description: 'Lists the deployments of a Worker and the share of traffic of each version. Newest first.', call: 'A/workers/scripts/{script_name}/deployments worker-deployments-list-deployments', input: { worker }, permission: WORKERS, pagination: paged(100, 10), entitlement: FREE_AND_PAID, result: { list: 'result.deployments', fields: { id: key('id'), source: str('source'), strategy: str('strategy'), createdOn: str('created_on'), versions: list('versions', { versionId: key('version_id'), percentage: num('percentage') }) } } }),

  // Workers Builds
  read({ id: 'builds.list', product: 'Workers Builds', title: 'List builds', description: 'Lists the builds of a Worker with outcome, branch and commit. Commands, messages and variables are left out.', call: 'A/builds/workers/{external_script_id}/builds listBuildsByScript', input: { worker: taggedWorker }, permission: groups('Workers CI Read'), pagination: paged(200, 20), result: { list: 'result', fields: { id: key('build_uuid'), status: str('status'), outcome: str('build_outcome'), source: str('build_trigger_metadata.build_trigger_source'), branch: str('build_trigger_metadata.branch'), commit: str('build_trigger_metadata.commit_hash'), createdOn: str('created_on'), stoppedOn: str('stopped_on') } } }),
  read({ id: 'builds.triggers.list', product: 'Workers Builds', title: 'List build triggers', description: 'Lists which branches and paths start a build of a Worker. Commands and variables are left out.', risk: 'configuration', call: 'A/builds/workers/{external_script_id}/triggers listTriggersByScript', input: { worker: taggedWorker }, permission: groups('Workers CI Read'), result: { list: 'result', fields: { id: key('trigger_uuid'), name: str('trigger_name'), branches: strings('branch_includes'), branchesExcluded: strings('branch_excludes'), paths: strings('path_includes'), pathsExcluded: strings('path_excludes'), rootDirectory: str('root_directory'), repository: str('repo_connection.repo_name'), createdOn: str('created_on') } } }),

  // D1
  read({ id: 'd1.list', product: 'D1', title: 'List D1 databases', description: 'Lists the D1 databases of a target. No table or row.', call: 'A/d1/database d1-list-databases', permission: groups('D1 Metadata Read', 'D1 Read'), entitlement: FREE_AND_PAID, pagination: paged(1000, 50, 'result_info', 10), result: { list: 'result', fields: d1Fields, key: byId('d1', 'uuid') } }),
  read({ id: 'd1.get', product: 'D1', title: 'Get D1 database', description: 'Reads size, table count and replication of one D1 database.', call: 'A/d1/database/{database_id} d1-get-database', input: { database }, permission: groups('D1 Metadata Read', 'D1 Read'), entitlement: FREE_AND_PAID, result: { fields: { ...d1Fields, readReplication: str('read_replication.mode') }, key: byId('d1', 'uuid') } }),
  read({ id: 'd1.tables.list', product: 'D1', title: 'List D1 tables', description: 'Lists the tables and views of a D1 database. Needs an exact approval. No row is read.', risk: 'schema', call: 'A/d1/database/{database_id}/query d1-query-database', sql: SCHEMA_SQL.tables, input: { database }, permission: groups('D1 Read'), entitlement: FREE_AND_PAID, result: { list: 'result.0.results', fields: { name: key('name'), type: key('type') } } }),
  read({ id: 'd1.columns.list', product: 'D1', title: 'List D1 columns', description: 'Lists the columns of a D1 table. Needs an exact approval. Default values are left out.', risk: 'schema', call: 'A/d1/database/{database_id}/query d1-query-database', sql: SCHEMA_SQL.columns, input: { database, table }, permission: groups('D1 Read'), entitlement: FREE_AND_PAID, result: { list: 'result.0.results', fields: { name: key('name'), type: str('type'), notNull: int('notnull'), primaryKey: int('pk') } } }),
  read({ id: 'd1.indexes.list', product: 'D1', title: 'List D1 indexes', description: 'Lists the indexes of a D1 table. Needs an exact approval.', risk: 'schema', call: 'A/d1/database/{database_id}/query d1-query-database', sql: SCHEMA_SQL.indexes, input: { database, table }, permission: groups('D1 Read'), entitlement: FREE_AND_PAID, result: { list: 'result.0.results', fields: { name: key('name'), unique: int('unique'), partial: int('partial') } } }),

  // R2, KV
  read({ id: 'r2.list', product: 'R2', title: 'List R2 buckets', description: 'Lists the R2 buckets of a target in one jurisdiction. No object.', call: 'A/r2/buckets r2-list-buckets', r2: true, input: inJurisdiction, permission: groups('Workers R2 Storage Metadata Read', 'Workers R2 Storage Read'), entitlement: 'Needs an activated R2 subscription.', pagination: { style: 'cursor', minPerPage: 1, maxPerPage: 1000, defaultPerPage: 50, query: 'cursor', next: 'result_info.cursor' }, result: { list: 'result.buckets', fields: r2Fields, key: byName('r2') }, notes: 'A cursor belongs to one jurisdiction. The bucket of an answer may leave out its jurisdiction; then the one that was asked for is shown.' }),
  read({ id: 'r2.get', product: 'R2', title: 'Get R2 bucket', description: 'Reads location and storage class of one R2 bucket.', call: 'A/r2/buckets/{bucket_name} r2-get-bucket', r2: true, input: { ...inJurisdiction, bucket: named('r2', 'name', 'bucket_name', 'R2 bucket') }, permission: sibling('Workers R2 Storage Metadata Read', 'Workers R2 Storage Read'), entitlement: 'Needs an activated R2 subscription.', result: { fields: r2Fields, key: byName('r2') } }),
  read({ id: 'kv.list', product: 'KV', title: 'List KV namespaces', description: 'Lists the KV namespaces of a target. No key or value.', call: 'A/storage/kv/namespaces workers-kv-namespace-list-namespaces', permission: groups('Workers KV Storage Metadata Read', 'Workers KV Storage Read'), entitlement: FREE_AND_PAID, pagination: paged(1000, 50), result: { list: 'result', fields: kvFields, key: byId('kv') } }),
  read({ id: 'kv.get', product: 'KV', title: 'Get KV namespace', description: 'Reads the title of one KV namespace. No key or value.', call: 'A/storage/kv/namespaces/{namespace_id} workers-kv-namespace-get-a-namespace', input: { namespace: named('kv', 'id', 'namespace_id', 'KV namespace') }, permission: groups('Workers KV Storage Metadata Read', 'Workers KV Storage Read'), entitlement: FREE_AND_PAID, result: { fields: kvFields, key: byId('kv') } }),

  // Queues, Durable Objects, Workflows, Containers
  read({ id: 'queues.list', product: 'Queues', title: 'List queues', description: 'Lists the queues of a target with their delivery settings. No message.', risk: 'configuration', call: 'A/queues queues-list', permission: groups('Queues Metadata Read', 'Queues Read'), entitlement: FREE_AND_PAID, pagination: paged(500, 50), result: { list: 'result', fields: { name: key('queue_name'), id: key('queue_id'), consumers: int('consumers_total_count'), producers: int('producers_total_count'), deliveryPaused: bool('settings.delivery_paused'), deliveryDelay: int('settings.delivery_delay'), retentionSeconds: int('settings.message_retention_period'), createdOn: str('created_on'), modifiedOn: str('modified_on') }, key: byId('queue', 'queue_id') } }),
  read({ id: 'queues.consumers.list', product: 'Queues', title: 'List queue consumers', description: 'Lists the consumers of a queue with batch, retry and dead letter settings.', risk: 'configuration', call: 'A/queues/{queue_id}/consumers queues-list-consumers', input: { queue: named('queue', 'id', 'queue_id', 'queue') }, permission: groups('Queues Metadata Read', 'Queues Read'), entitlement: FREE_AND_PAID, result: { list: 'result', fields: { id: key('consumer_id'), type: str('type'), worker: ref('script_name', 'worker'), deadLetterQueue: ref('dead_letter_queue', 'queue'), batchSize: int('settings.batch_size'), maxRetries: int('settings.max_retries'), retryDelay: int('settings.retry_delay'), maxConcurrency: int('settings.max_concurrency'), createdOn: str('created_on') } } }),
  read({ id: 'durable_objects.list', product: 'Durable Objects', title: 'List Durable Object namespaces', description: 'Lists the Durable Object namespaces of a target. No object id or stored value.', call: 'A/workers/durable_objects/namespaces durable-objects-namespace-list-namespaces', permission: WORKERS, pagination: paged(1000, 50), entitlement: FREE_AND_PAID, result: { list: 'result', fields: { name: key('name'), id: key('id'), className: str('class'), worker: ref('script', 'worker'), sqlite: bool('use_sqlite') }, key: byId('durable_object') } }),
  read({ id: 'workflows.list', product: 'Workflows', title: 'List Workflows', description: 'Lists the Workflows of a target. No instance or its data.', call: 'A/workflows wor-list-workflows', permission: WORKERS, entitlement: ALL_PLANS, pagination: paged(100, 50), result: { list: 'result', fields: workflowFields, key: byName('workflow') } }),
  read({ id: 'workflows.get', product: 'Workflows', title: 'Get Workflow', description: 'Reads one Workflow: its class, Worker and last trigger.', call: 'A/workflows/{workflow_name} wor-get-workflow-details', input: { workflow: named('workflow', 'name', 'workflow_name', 'Workflow') }, permission: WORKERS, entitlement: ALL_PLANS, result: { fields: workflowFields, key: byName('workflow') } }),
  read({ id: 'workflows.versions.list', product: 'Workflows', title: 'List Workflow versions', description: 'Lists the versions of a Workflow with step and concurrency limits.', call: 'A/workflows/{workflow_name}/versions wor-list-workflow-versions', input: { workflow: named('workflow', 'name', 'workflow_name', 'Workflow') }, permission: WORKERS, entitlement: ALL_PLANS, pagination: paged(100, 50), result: { list: 'result', fields: { id: key('id'), className: str('class_name'), language: str('language'), stepLimit: int('limits.steps'), concurrency: int('concurrency.limit'), createdOn: str('created_on') } } }),
  read({ id: 'containers.list', product: 'Containers', title: 'List container applications', description: 'Lists the container applications of a target. Variables, commands and keys are left out.', risk: 'configuration', call: 'A/containers/applications listApplications', permission: sibling('Workers Containers Read'), entitlement: PAID, pagination: { style: 'cursor', minPerPage: 1, maxPerPage: 500, defaultPerPage: 50, query: 'page_token', next: 'result_info.next_page_token' }, result: { list: 'result', fields: containerFields, key: byId('container'), account: 'account_id' } }),
  read({ id: 'containers.get', product: 'Containers', title: 'Get container application', description: 'Reads one container application. Variables, commands and keys are left out.', risk: 'configuration', call: 'A/containers/applications/{application_id} getApplication', input: { container: named('container', 'id', 'application_id', 'container application') }, permission: groups('Workers Containers Read'), entitlement: PAID, result: { fields: containerFields, key: byId('container'), account: 'account_id' } }),

  // Vectorize, Workers AI, AI Gateway
  read({ id: 'vectorize.list', product: 'Vectorize', title: 'List Vectorize indexes', description: 'Lists the Vectorize indexes of a target. No vector.', call: 'A/vectorize/v2/indexes vectorize-list-vectorize-indexes', permission: groups('Vectorize Read'), entitlement: FREE_AND_PAID, result: { list: 'result', fields: { name: key('name'), dimensions: int('config.dimensions'), metric: str('config.metric'), createdOn: str('created_on'), modifiedOn: str('modified_on') }, key: byName('vectorize') } }),
  read({ id: 'vectorize.info.get', product: 'Vectorize', title: 'Get Vectorize index state', description: 'Reads vector count, dimensions and processing state of one index.', call: 'A/vectorize/v2/indexes/{index_name}/info vectorize-index-info', input: { index: named('vectorize', 'name', 'index_name', 'Vectorize index') }, permission: groups('Vectorize Read'), entitlement: FREE_AND_PAID, result: { fields: { dimensions: int('dimensions'), vectors: int('vectorCount'), processedUpTo: str('processedUpToDatetime') } } }),
  read({ id: 'workers_ai.models.list', product: 'Workers AI', title: 'List Workers AI models', description: "Lists the models of Cloudflare's own catalogue. No model runs.", call: 'A/ai/models/search workers-ai-search-model', permission: groups('Workers AI Metadata Read', 'Workers AI Read'), entitlement: ALL_PLANS, pagination: paged(100, 50, 'empty_page'), result: { list: 'result', fields: { name: key('name'), id: str('id'), description: str('description'), task: str('task.name') } }, notes: 'The OpenAPI document types these items only as objects, so the fields rest on the product documentation.' }),
  read({ id: 'ai_gateway.list', product: 'AI Gateway', title: 'List AI Gateways', description: 'Lists the AI Gateways of a target with cache, log and rate settings. No log entry.', risk: 'configuration', call: 'A/ai-gateway/gateways aig-config-list-gateway', permission: groups('AI Gateway Metadata Read', 'AI Gateway Read'), entitlement: ALL_PLANS, pagination: paged(100, 50, 'empty_page'), result: { list: 'result', fields: gatewayFields, key: byName('ai_gateway', 'id') }, notes: 'The OpenAPI document gives this list no total. The end is a page that is not full.' }),
  read({ id: 'ai_gateway.get', product: 'AI Gateway', title: 'Get AI Gateway', description: 'Reads the cache, log and rate settings of one AI Gateway.', risk: 'configuration', call: 'A/ai-gateway/gateways/{id} aig-config-fetch-gateway', input: { gateway: named('ai_gateway', 'name', 'id', 'AI Gateway') }, permission: groups('AI Gateway Metadata Read', 'AI Gateway Read'), entitlement: ALL_PLANS, result: { fields: gatewayFields, key: byName('ai_gateway', 'id') } }),

  // Telemetry counts. Permission: the OpenAPI document also lists write groups, which are never needed for a count.
  ...([['telemetry.events.count', 'stored events', undefined], ['telemetry.errors.count', 'stored events with an error', '$metadata.error'], ['telemetry.traces.count', 'stored events that belong to a trace', '$metadata.traceId']] as const).map(([id, what, filter]) => read({
    id, product: 'Workers Observability', title: `Count ${what}`, description: `Counts ${what} of one Worker in a window of at most seven days. No event, message or address is returned, and the query is not kept.`, risk: 'telemetry',
    call: 'A/workers/observability/telemetry/query telemetry.query', telemetry: telemetryCount(filter),
    input: { worker: named('worker', 'name', 'worker', 'Worker'), from: moment('from', 'Start of the window, included.'), to: moment('to', 'End of the window.') }, window: { from: 'from', to: 'to', maxMs: TELEMETRY_WINDOW_MS },
    permission: groups('Workers Observability Read', 'Observability Read'), entitlement: 'The Worker must have logs turned on. Retention depends on the plan.',
    result: { one: 'result', account: 'run.accountId', fields: { status: str('run.status'), dry: bool('run.dry'), counts: list('calculations.0.aggregates', { value: num('value'), sampleInterval: num('sampleInterval') }), sampleLevel: num('statistics.abr_level') } },
    notes: 'No counts at all can also mean that the Worker stores no logs. Compare with telemetry.events.count.',
  })),

  // GraphQL
  {
    id: 'analytics.limits.get', product: 'Analytics', title: 'Get analytics limits', description: 'Reads which analytics datasets the plan of a zone may query, how far back and how many rows. No traffic data.',
    effect: 'read', idempotent: true, risk: 'metadata', approval: 'none', capability: 'cloudflare.read', scope: 'zone', input: {}, pagination: NONE,
    request: {
      protocol: 'graphql', variables: { zoneTag: '{zone_id}' },
      document: 'query Limits($zoneTag: string!) { viewer { zones(filter: { zoneTag: $zoneTag }) { settings { httpRequestsAdaptive { enabled maxDuration maxPageSize notOlderThan } firewallEventsAdaptive { enabled maxDuration maxPageSize notOlderThan } } } } }',
    },
    permission: { anyOf: ['Analytics Read'], basis: 'documentation' }, entitlement: 'The answer itself says what the plan includes.',
    result: {
      shape: 'one', at: 'data.viewer.zones.0.settings',
      fields: Object.fromEntries(['httpRequests', 'firewallEvents'].flatMap((d) => [[`${d}Enabled`, bool(`${d}Adaptive.enabled`)], [`${d}MaxSeconds`, int(`${d}Adaptive.maxDuration`)], [`${d}MaxRows`, int(`${d}Adaptive.maxPageSize`)], [`${d}HistorySeconds`, int(`${d}Adaptive.notOlderThan`)]])),
    },
    docs: 'https://developers.cloudflare.com/analytics/graphql-api/features/discovery/settings/',
  },
];

/** What a client might expect and will not find, and why. Shown in the generated reference. */
export const unsupported: readonly { what: string; reason: string }[] = [
  { what: 'Listing accounts', reason: 'The accounts of a credential can belong to other projects. A project sees its own targets instead.' },
  { what: 'Worker source code and module content', reason: 'Source belongs to the repository, and deployed code can contain secrets.' },
  { what: 'Secrets, variables and build tokens, also their values in bindings', reason: 'No principal can read a credential. Binding names and types are shown.' },
  { what: 'KV keys and values, R2 objects, D1 rows, Durable Object storage, vectors, queue messages', reason: 'This is customer or product data, not configuration.' },
  { what: 'Free D1 SQL and D1 export', reason: 'Free SQL is a general execution interface. An export needs write permission and locks the database.' },
  { what: 'Build logs, Worker logs and AI Gateway logs', reason: 'Logs can contain request data and secrets. Observations with redaction are #36.' },
  { what: 'One build by its id', reason: 'The id does not show which Worker it belongs to, so the scope cannot be checked before the read. List the builds of a Worker instead.' },
  { what: 'Workflow instances and Durable Object ids', reason: 'Instance parameters and object names can hold customer data.' },
  { what: 'Other telemetry queries: events, keys, values, live tail, saved queries and free filters', reason: 'Events contain request data, a free filter is a general query, and the rest changes state.' },
  { what: 'Firewall rules, Access policies, tokens and DNS security settings, for clients', reason: 'These records show how to attack a zone. Trusted host code reads them; see the host-only operations.' },
  { what: 'Workers for Platforms, Pages, Hyperdrive and other products', reason: 'Not in the scope of this version. A binding to such a product is reported as a gap. Add an operation with its contract.' },
  { what: 'Every create, change, deletion, deployment, purge and model run', reason: 'The connector is read-only.' },
];

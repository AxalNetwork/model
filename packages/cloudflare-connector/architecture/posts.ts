import { matcher } from './schema.ts';
import type { JsonTemplate, Operation } from './types.ts';

/**
 * Every POST that counts as a read, with the bodies that it may have. A registry accepts no other POST.
 * A new entry is a decision about safety and needs a review.
 */
export const SCHEMA_SQL = {
  tables: "SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view') AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 4) <> '_cf_' ORDER BY name LIMIT 1000",
  columns: 'PRAGMA table_info("{table}")',
  indexes: 'PRAGMA index_list("{table}")',
} as const;
export const TELEMETRY_PATH = '/accounts/{account_id}/workers/observability/telemetry/query';
export const TELEMETRY_WINDOW_MS = 7 * 86_400_000;

type Filter = '$metadata.error' | '$metadata.traceId';
/**
 * Counts the stored events of one Worker. `dry` runs the query without keeping it, and `calculations`
 * returns numbers only, so no event text is asked for.
 */
export const telemetryCount = (filter?: Filter) => ({
  queryId: 'axal-count', view: 'calculations', dry: true, ignoreSeries: true, timeframe: { from: '{from}', to: '{to}' },
  parameters: {
    filterCombination: 'and', calculations: [{ operator: 'count', alias: 'n' }],
    filters: [{ key: '$metadata.service', operation: 'eq', type: 'string', value: '{worker}' }, ...(filter ? [{ key: filter, operation: 'exists', type: 'string' }] : [])],
  },
}) as const;

const fixed = (bodies: readonly JsonTemplate[]) => matcher({ enum: bodies });
const CATALOGUE: Readonly<Record<string, { body: (value: unknown) => boolean; problem?: (op: Operation) => string | null }>> = {
  '/accounts/{account_id}/d1/database/{database_id}/query': { body: fixed(Object.values(SCHEMA_SQL).map((sql) => ({ sql }))), problem: (op) => (op.approval === 'exact' ? null : 'a database is read only with an exact approval') },
  [TELEMETRY_PATH]: {
    body: fixed([telemetryCount(), telemetryCount('$metadata.error'), telemetryCount('$metadata.traceId')]),
    problem(op) {
      const by = (param: string) => Object.entries(op.input).find(([, p]) => p.type !== 'enum' && p.param === param);
      const worker = by('worker')?.[1];
      if (worker?.type !== 'resource' || worker.kind !== 'worker' || worker.as !== 'name') return 'a telemetry query must be about one Worker of the profile';
      const [from, to] = [by('from'), by('to')];
      if (from?.[1].type !== 'integer' || to?.[1].type !== 'integer' || op.window?.from !== from[0] || op.window.to !== to[0] || op.window.maxMs > TELEMETRY_WINDOW_MS) return 'a telemetry query needs a window of at most seven days';
      return op.pagination.style === 'none' ? null : 'a telemetry count has no pages';
    },
  },
};

/** Why a POST is not one of the catalogued reads, or null. */
export function postProblem(op: Operation): string | null {
  const r = op.request;
  if (r.protocol !== 'rest' || r.method !== 'POST') return null;
  const known = Object.hasOwn(CATALOGUE, r.path) ? CATALOGUE[r.path] : undefined;
  if (!known) return 'this POST is not in the catalogue of reads';
  if (!known.body(r.body)) return 'the body is not one of the catalogued bodies';
  return known.problem?.(op) ?? null;
}

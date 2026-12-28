import type { DatabaseRule } from './history.ts';

/**
 * The databases of StudioOS. The order of its migrations and the number its baseline goes up to are those of
 * `scripts/lib/migrationPlan.mjs` (`compareMigrations`, `BASELINE_CUTOFF`). `cloudflare-archive-observer` has a
 * migration and no database binding at this time, so it is not here.
 */
export const STUDIOOS_DATABASES: readonly DatabaseRule[] = [{
  database: 'studioos-db', migrations: 'cloudflare-worker/sql/migrations', statedIn: 'scripts/lib/migrationPlan.mjs',
  bindings: [{ config: 'wrangler.toml', name: 'DB', sources: 'cloudflare-worker/src/' }],
  baseline: { path: 'cloudflare-worker/sql/schema_baseline.sql', through: 219 },
}];

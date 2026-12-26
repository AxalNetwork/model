/**
 * What StudioOS builds or resolves by convention, so that no import names it.
 * Each entry cites the file that states the convention. When that file is
 * gone, the convention is not applied and its edges are unresolved.
 */
export interface Conventions {
  /** Modules written by a build step and never committed. */
  generated: { path: string; writtenBy: string; reexports?: { directory: string; extension: string } }[];
  /** Route modules that mount themselves on an app through a generated registry. */
  registries: { app: string; directory: string; statedIn: string }[];
  /** Bundler aliases that no tsconfig declares: prefix, target, and who may use it. */
  aliases: { prefix: string; target: string; under: string; statedIn: string }[];
  /** Local request path prefixes that reach one app, by the directory that sends them. */
  origins: { from: string; app: string }[];
  /** Directories of ordered schema migrations. */
  migrations: string[];
}

export const STUDIOOS_CONVENTIONS: Conventions = {
  generated: [
    { path: 'cloudflare-worker/src/routes/_registry.ts', writtenBy: 'scripts/build-route-registry.mjs' },
    { path: 'frontend/src/lib/apiModules.generated.js', writtenBy: 'scripts/build-api-index.mjs', reexports: { directory: 'frontend/src/lib/api', extension: '.js' } },
    { path: 'cloudflare-worker/src/services/agents/skillLibrary.generated.ts', writtenBy: 'scripts/build-skill-library.mjs' },
    { path: 'documentation/architecture/MODEL_INVENTORY.json', writtenBy: 'scripts/build-model-inventory.mjs' },
  ],
  registries: [{ app: 'cloudflare-worker/src/index.ts#app', directory: 'cloudflare-worker/src/routes', statedIn: 'scripts/build-route-registry.mjs' }],
  aliases: [{ prefix: '@assets/', target: 'attached_assets/', under: 'frontend/', statedIn: 'frontend/vite.config.js' }],
  origins: [{ from: 'frontend/', app: 'cloudflare-worker/src/index.ts#app' }],
  migrations: ['cloudflare-worker/sql/migrations'],
};

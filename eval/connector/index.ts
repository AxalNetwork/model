/** Tool choice of real clients and local models against the offline Cloudflare connector (#64). Import from here only. */
export * from './contract.ts';
export * from './clients.ts';
export * from './recorded.ts';
export * from './score.ts';
export { LIVE, openHost, openSchemaHost, STAGING, toolNames, type Host, type Recorded, type SchemaHost } from './world.ts';

/**
 * How a host puts the parts together. Everything private comes in from outside: the profile, the
 * credential provider, the signer and the cursor key. Not enabled anywhere: a live run needs the
 * qualification in docs/testing.md first.
 */
import type { Clock } from '#shared';
import { assertSeparated, coreOperations, createConnector, createHttpTransport, createRegistry, engineAuthorization, parseProfile, type Connector, type CredentialProvider, type EnginePortOptions } from '../index.ts';

export type Host = Omit<EnginePortOptions, 'project' | 'clock'> & {
  /** All profiles that this host keeps, so that it can see whether two projects overlap. */
  profiles: readonly unknown[];
  project: string;
  credentials: CredentialProvider;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  cursorKey: Uint8Array;
  clock: Clock;
};

export function openProject(host: Host): Connector {
  const { profiles: given, project, credentials, fetch, cursorKey, clock, ...engine } = host;
  const profiles = given.map(parseProfile);
  assertSeparated(profiles);
  const profile = profiles.find((p) => p.project === project);
  if (!profile) throw new Error('there is no profile for this project');
  const transport = createHttpTransport({ fetch });
  return createConnector({ registry: createRegistry(coreOperations), profile, credentials, clock, cursorKey, rest: transport, graphql: transport, authorization: engineAuthorization({ ...engine, project, clock }) });
}

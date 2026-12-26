/**
 * How a host of this repository puts the parts together. Everything private comes in from outside: the
 * profile, the signed credential manifest, the vault, the signer and the cursor key. Not enabled
 * anywhere: a live run needs the qualification in docs/qualification.md first.
 */
import type { KeyObject } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Clock } from '../contracts.ts';
import { brokerRendering, engineAuthorization, type EnginePortOptions } from '../host/index.ts';
import { assertSeparated, coreOperations, createConnector, createHttpTransport, createRegistry, CredentialHost, parseProfile, SharedState, type AuditPort, type Connector, type PermissionEvidencePort, type SecretStore } from '../index.ts';

export type Host = Omit<EnginePortOptions, 'project' | 'clock'> & {
  /** All profiles that this host keeps, so that it can see whether two projects overlap. */
  profiles: readonly unknown[];
  project: string;
  /** One signed manifest for each credential that the profile names. */
  manifests: readonly unknown[];
  owners: ReadonlyMap<string, KeyObject>;
  /** For example `commandVault('macos', { env: { HOME } })`. */
  store: SecretStore;
  evidence?: PermissionEvidencePort;
  /** A file outside the repository that all processes of this host share. */
  statePath: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  cursorKey: Uint8Array;
  clock: Clock;
  audit?: AuditPort;
};

export async function openProject(host: Host): Promise<{ connector: Connector; credentials: CredentialHost; close: () => void }> {
  const { profiles: given, project, manifests, owners, store, evidence, statePath, fetch, cursorKey, clock, audit, ...engine } = host;
  const profiles = given.map(parseProfile);
  assertSeparated(profiles);
  const profile = profiles.find((p) => p.project === project);
  if (!profile) throw new Error('there is no profile for this project');
  const transport = createHttpTransport({ fetch });
  const state = new SharedState(statePath, clock);
  try {
    const credentials = new CredentialHost({ store, rest: transport, owners, clock, state, rate: state, ...(evidence ? { evidence } : {}) });
    for (const manifest of manifests) await credentials.install(manifest);
    const connector = createConnector({
      registry: createRegistry(coreOperations), profile, credentials, clock, cursorKey, rest: transport, graphql: transport, rendering: brokerRendering, rate: state,
      authorization: engineAuthorization({ ...engine, project, clock }), ...(audit ? { audit } : {}),
      retry: { attempts: 3, maxWaitMs: 2_000, sleep: (ms, signal) => sleep(ms, undefined, { signal }) },
    });
    return { connector, credentials, close: () => state.close() };
  } catch (error) { state.close(); throw error; }
}

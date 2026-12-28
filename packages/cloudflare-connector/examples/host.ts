/**
 * How a host of this repository puts the parts together. Everything private comes in from outside: the
 * profile, the signed credential manifest, the vault, the signer and the cursor key. Not enabled
 * anywhere: a live run needs the qualification in docs/checklist.md first.
 */
import type { KeyObject } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Clock } from '../contracts.ts';
import type { BudgetLedger } from '../../../src/ledger/index.ts';
import { brokerRendering, engineAuthorization, ledgerBudget, type EnginePortOptions } from '../host/index.ts';
import { assertSeparated, coreOperations, createConnector, createHttpTransport, createRegistry, CredentialHost, parseProfile, parseRatePolicy, RequestQuota, credentialBinding, SharedState, type AuditPort, type Connector, type PermissionEvidencePort, type SecretStore } from '../index.ts';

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
  /** How many requests may go out for each account and environment. The only place where that is said. */
  ratePolicies: readonly unknown[];
  /** A file outside the repository that all processes of this host share. */
  statePath: string;
  /** Another shared file: the request budget. It belongs in a backup, because without it every limit starts again. */
  quotaPath: string;
  /** Requests for this grant in each target, and for the checks of each credential. */
  maxRequests: number; maxChecks: number;
  /** The ledger and price list that pay. Null means that no money is limited, and every report says so. */
  money: { ledger: BudgetLedger; rateCard: { id: string; version: number }; payer: 'cash' | 'imputed' } | null;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  cursorKey: Uint8Array;
  clock: Clock;
  audit?: AuditPort;
};

export async function openProject(host: Host): Promise<{ connector: Connector; credentials: CredentialHost; quota: RequestQuota; close: () => void }> {
  const { profiles: given, project, manifests, owners, store, evidence, ratePolicies, statePath, quotaPath, maxRequests, maxChecks, money, fetch, cursorKey, clock, audit, ...engine } = host;
  const profiles = given.map(parseProfile);
  assertSeparated(profiles);
  const profile = profiles.find((p) => p.project === project);
  if (!profile) throw new Error('there is no profile for this project');
  const transport = createHttpTransport({ fetch });
  const state = new SharedState(statePath, clock, ratePolicies.map(parseRatePolicy));
  let quota: RequestQuota | null = null;
  const close = (): void => { quota?.dispose(); state.close(); };
  try {
    const authorization = engineAuthorization({ ...engine, project, clock });
    const requests = quota = new RequestQuota(quotaPath, clock);
    for (const { accountId, environment, credentialRef } of profile.targets) {
      requests.open({ project, accountId, environment, binding: authorization.binding }, maxRequests);
      requests.open({ project, accountId, environment, binding: credentialBinding(credentialRef) }, maxChecks);
    }
    const budget = money ? ledgerBudget({ ...money, quota: requests, taskId: engine.grant.taskId, clock }) : requests;
    const credentials = new CredentialHost({ store, rest: transport, owners, clock, budget, state, rate: state, ...(evidence ? { evidence } : {}) });
    for (const manifest of manifests) await credentials.install(manifest);
    const connector = createConnector({
      registry: createRegistry(coreOperations), profile, credentials, clock, cursorKey, rest: transport, graphql: transport, rendering: brokerRendering, rate: state,
      authorization, budget, ...(audit ? { audit } : {}),
      retry: { attempts: 3, maxWaitMs: 2_000, sleep: (ms, signal) => sleep(ms, undefined, { signal }) },
    });
    return { connector, credentials, quota: requests, close };
  } catch (error) { close(); throw error; }
}

/** Two synthetic projects in two accounts, on the real policy engine and the mock provider. For tests and the offline demonstration only. */
import { ManualClock, sha256, type Clock } from '#shared';
import { attest, type CapabilityGrant } from '../../../security/index.ts';
import { HOUR, PROJECT, REPOSITORY, signerOf, World, type SyntheticPrincipal } from '../../../security/testing.ts';
import { createConnector, type Limits } from '../architecture/connector.ts';
import { createRegistry, type Registry } from '../architecture/define.ts';
import { coreOperations } from '../architecture/operations.ts';
import { RESOURCE_KINDS, type Connector, type CredentialClaims, type CredentialProvider, type Environment, type ProjectProfile, type ResourceKind, type ScopeEntry, type Target } from '../architecture/types.ts';
import { classifyCloudflare, engineAuthorization } from '../security/engine-port.ts';
import { describeRead } from '../security/profile.ts';
import { buildAccount, MockCloudflare, type Account } from './mock-cloudflare.ts';

export const registry = createRegistry(coreOperations);
const NAMES: Record<Exclude<ResourceKind, 'zone' | 'durable_object'>, [keyof Account, string, string]> = {
  worker: ['workers', 'id', 'tag'], d1: ['d1', 'name', 'uuid'], r2: ['r2', 'name', 'name'], kv: ['kv', 'title', 'id'], queue: ['queues', 'queue_name', 'queue_id'], vectorize: ['vectorize', 'name', 'name'], ai_gateway: ['gateways', 'id', 'id'], workflow: ['workflows', 'name', 'name'], container: ['containers', 'name', 'id'],
};
/** Every resource of an account with one of these names. */
export function entriesOf(account: Account, kind: ResourceKind, names: readonly string[]): ScopeEntry[] {
  if (kind === 'zone') return account.zones.map((z) => ({ name: String(z['name']), id: String(z['id']) }));
  if (kind === 'durable_object') return account.durableObjects.filter((d) => names.includes(String(d['script']))).map((d) => ({ name: String(d['name']), id: String(d['id']) }));
  const [list, name, id] = NAMES[kind];
  return (account[list] as Record<string, unknown>[]).filter((x) => names.includes(String(x[name]))).map((x) => ({ name: String(x[name]), id: String(x[id]) }));
}
export const targetOf = (account: Account, alias: string, credentialRef: string, names: readonly string[] | '*', environment: Environment = 'production'): Target => ({
  alias, accountId: account.id, environment, credentialRef,
  resources: Object.fromEntries(RESOURCE_KINDS.map((k) => [k, names === '*' && k !== 'zone' ? '*' : entriesOf(account, k, names === '*' ? [] : names)])),
});
export const profileOf = (project: string, targets: Target[]): ProjectProfile => ({ schemaVersion: '1.0.0', kind: 'CloudflareProjectProfile', project, revision: 1, targets });

export const READ_GROUPS = [...new Set(coreOperations.flatMap((o) => o.permission.anyOf))].sort();
/** Credentials for tests. The values are labels and open nothing. */
export class SyntheticCredentials implements CredentialProvider {
  readonly claims = new Map<string, CredentialClaims>();
  readonly values = new Map<string, string>();
  uses = 0;
  add(ref: string, value: string, claims: Partial<CredentialClaims> & { accountId: string }): this { this.values.set(ref, value); this.claims.set(ref, { permissionGroups: READ_GROUPS, expiresAt: null, active: true, ...claims }); return this; }
  describe(ref: string): CredentialClaims | null { return this.claims.get(ref) ?? null; }
  async withCredential<T>(ref: string, use: (credential: string) => Promise<T>): Promise<T> { this.uses += 1; return use(this.values.get(ref) ?? ''); }
}

export type Setup = {
  project?: string; targets?: (alpha: Account, beta: Account) => Target[]; principal?: SyntheticPrincipal; operations?: readonly string[]; grant?: Partial<CapabilityGrant>;
  limits?: Partial<Limits>; registry?: Registry; clock?: Clock;
};
/** One mock provider and one policy engine that several projects share, as they would in practice. */
export class ConnectorWorld {
  readonly alpha: Account;
  readonly beta: Account;
  readonly mock: MockCloudflare;
  readonly security: World;
  readonly credentials: SyntheticCredentials;
  readonly #approved = new Map<string, { decisionId: string; subjectId: string; subjectDigest: string }>();
  #runs = 0;
  constructor(options: { extra?: number; clock?: ManualClock } = {}) {
    this.alpha = buildAccount('alpha', options.extra);
    this.beta = buildAccount('beta', options.extra);
    // Each credential opens both accounts, so only the connector keeps them apart.
    const both = [this.alpha.id, this.beta.id];
    this.mock = new MockCloudflare([this.alpha, this.beta], { 'synthetic-credential-alpha': both, 'synthetic-credential-beta': both });
    this.credentials = new SyntheticCredentials().add('alpha-read', 'synthetic-credential-alpha', { accountId: this.alpha.id }).add('beta-read', 'synthetic-credential-beta', { accountId: this.beta.id });
    this.security = new World({ classify: classifyCloudflare, ...(options.clock ? { clock: options.clock } : {}) });
  }
  get clock(): ManualClock { return this.security.clock; }

  connect(s: Setup = {}): { connector: Connector; grant: CapabilityGrant; profile: ProjectProfile } {
    const project = s.project ?? 'project-a';
    const reg = s.registry ?? registry;
    const profile = profileOf(project, s.targets?.(this.alpha, this.beta) ?? [targetOf(this.alpha, 'main', 'alpha-read', ['api', 'web'])]);
    const reads = reg.operations.filter((o) => o.approval === 'none' && (!s.operations || s.operations.includes(o.id)));
    const resources = profile.targets.flatMap((t) => reads.map((o) => ({ type: 'tool' as const, id: `cloudflare/${project}/${o.id}:${t.alias}` })));
    const { grant } = this.security.issue(s.principal ?? 'agent:reader-1', { capabilities: ['cloudflare.read'], resources, dataClasses: ['internal_engineering'], maxUses: 1000, expiresAt: this.security.now(24 * HOUR), ...s.grant });
    return { connector: this.open(profile, grant, s), grant, profile };
  }
  open(profile: ProjectProfile, grant: CapabilityGrant, s: Setup = {}): Connector {
    const authorization = engineAuthorization({
      engine: this.security.engine, project: profile.project, grant, repository: REPOSITORY, clock: this.clock, runId: `run-${++this.#runs}`,
      sign: (digest) => attest(signerOf(grant.granteeId), { purpose: 'request', project: PROJECT, digest }, this.clock), approvalFor: (use) => this.#approved.get(use.resourceId) ?? null,
    });
    return createConnector({ registry: s.registry ?? registry, profile, authorization, credentials: this.credentials, rest: this.mock, graphql: this.mock, clock: s.clock ?? this.clock, cursorKey: Buffer.from(sha256(`synthetic cursor key ${profile.project}`).slice(-64), 'hex'), ...(s.limits ? { limits: s.limits } : {}) });
  }
  /** What a person does for one exact read: a grant for its resource and a signed decision on its description. */
  approve(profile: ProjectProfile, operationId: string, input: Record<string, unknown>, principal: SyntheticPrincipal = 'agent:reader-1', project = 'project-a'): { connector: Connector; decisionId: string } {
    const read = describeRead(registry, profile, operationId, input);
    if (!read || profile.project !== project) throw new Error('there is no such read');
    const { decision, attestation } = this.security.decide({ kind: 'Artifact', id: read.use.resourceId, digest: read.digest }, { actions: ['cloudflare.schema.read'], expiresAt: this.security.now(HOUR) });
    const admitted = this.security.engine.admitDecision(decision, attestation);
    if (!admitted.ok) throw new Error(`the synthetic approval was refused: ${admitted.code}`);
    this.#approved.set(read.use.resourceId, { decisionId: decision.id, subjectId: read.use.resourceId, subjectDigest: read.digest });
    const { grant } = this.security.issue(principal, { capabilities: ['cloudflare.schema.read'], resources: [{ type: 'artifact', id: read.use.resourceId }], dataClasses: ['internal_engineering'] });
    return { connector: this.open(profile, grant), decisionId: decision.id };
  }
}

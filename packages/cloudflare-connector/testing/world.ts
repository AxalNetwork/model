/** Two synthetic projects in two accounts, on the real policy engine and the mock provider. For tests and the offline demonstration only. */
import { ManualClock, sha256, type Clock } from '../contracts.ts';
import { attest, type CapabilityGrant } from '../../../security/index.ts';
import { HOUR, PROJECT, REPOSITORY, signerOf, World, type SyntheticPrincipal } from '../../../security/testing.ts';
import { createConnector, createHostReader, type ConnectorOptions, type Limits } from '../architecture/connector.ts';
import { createHostRegistry, createRegistry, type Registry } from '../architecture/define.ts';
import { coreOperations } from '../architecture/operations.ts';
import { ENVIRONMENTS, type Connector, type ProjectProfile, type Target } from '../architecture/types.ts';
import { brokerRendering, classifyCloudflare, engineAuthorization } from '../host/index.ts';
import { hostOperations } from '../architecture/host-operations.ts';
import type { HostReader } from '../architecture/host-records.ts';
import type { RatePolicy } from '../security/policy.ts';
import { RequestQuota } from '../security/quota.ts';
import { MemoryRate } from '../security/rate.ts';
import { describeRead } from '../security/profile.ts';
import { buildAccount, MockCloudflare, type Account } from './mock-cloudflare.ts';
import { openQuota, policiesFor, profileOf, SyntheticCredentials, targetOf } from './portable.ts';

export { entriesOf, profileOf, READ_GROUPS, SyntheticCredentials, targetOf } from './portable.ts';
export { openQuota } from './portable.ts';
export const registry = createRegistry(coreOperations);
export const hostRegistry = createHostRegistry(hostOperations);

export type Setup = {
  project?: string; targets?: (alpha: Account, beta: Account) => Target[]; principal?: SyntheticPrincipal; operations?: readonly string[]; grant?: Partial<CapabilityGrant>;
  limits?: Partial<Limits>; /** Changes to the rate policy. */ rate?: Partial<RatePolicy>; registry?: Registry; clock?: Clock;
  /** Other parts of a host: credentials, budget, audit, rate, retry. */
  host?: Partial<Pick<ConnectorOptions, 'credentials' | 'budget' | 'audit' | 'rate' | 'retry' | 'rendering' | 'rest' | 'graphql'>>;
};
/** One mock provider and one policy engine that several projects share, as they would in practice. */
export class ConnectorWorld {
  readonly alpha: Account;
  readonly beta: Account;
  readonly mock: MockCloudflare;
  readonly security: World;
  readonly credentials: SyntheticCredentials;
  /** The request budget of every project. It has room for all tests; pass `host.budget` to test a limit. */
  readonly quota: RequestQuota;
  readonly #approved = new Map<string, { decisionId: string; subjectId: string; subjectDigest: string }>();
  #runs = 0;
  constructor(options: { extra?: number; clock?: ManualClock } = {}) {
    this.alpha = buildAccount('alpha', options.extra);
    this.beta = buildAccount('beta', options.extra);
    // Each credential opens both accounts, so only the connector keeps them apart.
    const both = [this.alpha.id, this.beta.id];
    this.mock = new MockCloudflare([this.alpha, this.beta], { 'synthetic-credential-alpha': both, 'synthetic-credential-beta': both });
    this.credentials = new SyntheticCredentials().add('alpha-read', 'synthetic-credential-alpha', { accountId: this.alpha.id }).add('alpha-staging', 'synthetic-credential-alpha', { accountId: this.alpha.id }).add('beta-read', 'synthetic-credential-beta', { accountId: this.beta.id })
      .add('alpha-posture', 'synthetic-credential-alpha', { accountId: this.alpha.id, permissionGroups: [...new Set(hostOperations.flatMap((o) => o.permission.anyOf))] });
    this.security = new World({ classify: classifyCloudflare, ...(options.clock ? { clock: options.clock } : {}) });
    this.quota = new RequestQuota(':memory:', this.security.clock);
  }
  /** The rate policies of both accounts in one memory. The group of alpha has the name that `signedManifest` uses. */
  policies(change: Partial<RatePolicy> = {}): RatePolicy[] {
    return policiesFor([this.alpha, this.beta].flatMap((a) => ENVIRONMENTS.map((environment) => ({ accountId: a.id, environment }))), change, (id) => (id === this.alpha.id ? 'alpha-account' : 'beta-account'));
  }
  /** One count for everything in this world, unless a test asks for other limits. A credential host needs the same one as its connector. */
  get rate(): MemoryRate { return this.#rate ??= new MemoryRate(this.clock, this.policies()); }
  #rate: MemoryRate | undefined;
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
  open(profile: ProjectProfile, grant: CapabilityGrant, s: Setup = {}): Connector { return createConnector(this.#options(profile, grant, s.registry ?? registry, s)); }
  /** The posture side of a project: trusted code with a grant of its own, for a principal that is a tool. */
  hostReader(s: Setup = {}): { reader: HostReader; grant: CapabilityGrant; profile: ProjectProfile } {
    const profile = profileOf(s.project ?? 'project-a', s.targets?.(this.alpha, this.beta) ?? [{ ...targetOf(this.alpha, 'main', 'alpha-posture', ['api', 'web']), accountWide: true }]);
    const reads = hostRegistry.operations.filter((o) => !s.operations || s.operations.includes(o.id));
    const { grant } = this.security.issue(s.principal ?? 'tool:test-runner', { capabilities: ['cloudflare.posture.read'], resources: profile.targets.flatMap((t) => reads.map((o) => ({ type: 'tool' as const, id: `cloudflare/${profile.project}/${o.id}:${t.alias}` }))), dataClasses: ['internal_engineering'], maxUses: 1000, expiresAt: this.security.now(24 * HOUR), ...s.grant });
    return { reader: createHostReader(this.#options(profile, grant, hostRegistry, s)), grant, profile };
  }
  #options(profile: ProjectProfile, grant: CapabilityGrant, reg: Registry, s: Setup): ConnectorOptions {
    const authorization = engineAuthorization({
      engine: this.security.engine, project: profile.project, grant, repository: REPOSITORY, clock: this.clock, runId: `run-${++this.#runs}`,
      sign: (digest) => attest(signerOf(grant.granteeId), { purpose: 'request', project: PROJECT, digest }, this.clock), approvalFor: (use) => this.#approved.get(use.resourceId) ?? null,
    });
    return { registry: reg, profile, authorization, budget: s.host?.budget ?? openQuota(this.quota, profile, authorization.binding), credentials: this.credentials, rendering: brokerRendering, rest: this.mock, graphql: this.mock, clock: s.clock ?? this.clock, rate: s.rate || s.clock ? new MemoryRate(s.clock ?? this.clock, this.policies(s.rate)) : this.rate, cursorKey: Buffer.from(sha256(`synthetic cursor key ${profile.project}`).slice(-64), 'hex'), ...(s.limits ? { limits: s.limits } : {}), ...s.host };
  }
  /** What a person does for one exact read: a grant for its resource and a signed decision on its description. */
  approve(profile: ProjectProfile, operationId: string, input: Record<string, unknown>, principal: SyntheticPrincipal = 'agent:reader-1', project = 'project-a', maxUses = 1, s: Setup = {}): { connector: Connector; decisionId: string } {
    const read = describeRead(registry, profile, operationId, input);
    if (!read || profile.project !== project) throw new Error('there is no such read');
    const { decision, attestation } = this.security.decide({ kind: 'Artifact', id: read.use.resourceId, digest: read.digest }, { actions: ['cloudflare.schema.read'], expiresAt: this.security.now(HOUR) });
    const admitted = this.security.engine.admitDecision(decision, attestation);
    if (!admitted.ok) throw new Error(`the synthetic approval was refused: ${admitted.code}`);
    this.#approved.set(read.use.resourceId, { decisionId: decision.id, subjectId: read.use.resourceId, subjectDigest: read.digest });
    const { grant } = this.security.issue(principal, { capabilities: ['cloudflare.schema.read'], resources: [{ type: 'artifact', id: read.use.resourceId }], dataClasses: ['internal_engineering'], maxUses, expiresAt: this.security.now(HOUR) });
    return { connector: this.open(profile, grant, s), decisionId: decision.id };
  }
}

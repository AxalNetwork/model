/**
 * The connector's public interfaces. Nothing here names a project, a product or a client.
 * A field may be added in 4.x. Removing one, or changing what one means, needs version 5.
 * Operations and answers are the same as in version 2. The wiring of a host changed in 3 and 4: see docs/architecture.md.
 */
export const INTERFACE_VERSION = '4.0.0';

export const RESOURCE_KINDS = ['zone', 'worker', 'd1', 'r2', 'kv', 'queue', 'durable_object', 'vectorize', 'ai_gateway', 'workflow', 'container'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];
/** Where Cloudflare keeps the objects of an R2 bucket. Two buckets may have one name in different jurisdictions. */
export const JURISDICTIONS = ['default', 'eu', 'us', 'fedramp', 'fedramp-high'] as const;
export type Jurisdiction = (typeof JURISDICTIONS)[number];
export const ENVIRONMENTS = ['production', 'staging', 'preview', 'development'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

// ── Operations: plain data, so one digest covers everything an operation can do ──

/** A value of a provider answer that may leave the connector. What no field names is dropped. */
export type Field =
  | { type: 'string' | 'integer' | 'number' | 'boolean'; from: string; required?: boolean; max?: number }
  | { type: 'strings'; from: string; maxItems?: number }
  /** The name or id of another resource. A resource outside the project's scope is masked. */
  | { type: 'ref'; from: string; kind: ResourceKind; by: 'name' | 'id'; /** Read only where a sibling value says that `from` means this kind. */ when?: { from: string; equals: string }; /** Only for R2: where the answer names the jurisdiction of the bucket. */ jurisdictionFrom?: string; /** Only for R2: the answer writes `eu_name` for a bucket outside the default jurisdiction, as the metrics do. */ prefixed?: true }
  /** A value that the connector asked for. An answer that states another one under `from` is discarded. */
  | { type: 'param'; param: 'jurisdiction'; from: string }
  /** Any JSON up to a size. Only in host-only operations, because nothing in it is named or masked. */
  | { type: 'json'; from: string; maxBytes?: number }
  | { type: 'list'; from: string; maxItems?: number; fields: Record<string, Field> };

export type Param =
  /** A resource of the profile, given by its name. The scope check turns it into `{param}`. Where the profile says `*`, the caller gives the `as` value itself. */
  | { type: 'resource'; kind: ResourceKind; as: 'name' | 'id'; param: string; description: string; /** Only for R2: `{param}` becomes `eu_name` outside the default jurisdiction. */ prefixed?: true }
  | { type: 'pattern'; pattern: string; maxLength: number; param: string; description: string }
  | { type: 'enum'; values: readonly string[]; query: string; optional: true; description: string }
  /** One of a few fixed path segments. */
  | { type: 'choice'; values: readonly string[]; param: string; description: string }
  | { type: 'integer'; minimum: number; maximum: number; param: string; description: string }
  /** One of the jurisdictions that the profile allows. Without it, `default`. */
  | { type: 'jurisdiction'; param: 'jurisdiction'; optional: true; description: string };

/** A fixed JSON body. A string of the form `{param}` is replaced by the checked value, with its type. */
export type JsonTemplate = string | number | boolean | null | readonly JsonTemplate[] | { readonly [key: string]: JsonTemplate };

export type Pagination =
  /** The provider returns everything at once. */
  | { style: 'none' }
  /** `total` says how the end is known: from `result_info`, or only from an empty page. */
  | { style: 'page'; minPerPage: number; maxPerPage: number; defaultPerPage: number; total: 'result_info' | 'empty_page' }
  | { style: 'cursor'; minPerPage: number; maxPerPage: number; defaultPerPage: number; query: 'cursor' | 'page_token'; next: string };

export type Permission = {
  /** Cloudflare permission groups. One is enough. */
  anyOf: readonly string[];
  /** `sibling`: the OpenAPI document names none for this path, so the groups of the list endpoint are used. */
  basis: 'openapi' | 'sibling' | 'documentation';
};

export type Operation = {
  id: string; product: string; title: string; description: string;
  /** `host`: the records are for trusted code only. Such an operation cannot be in a registry that clients use. */
  exposure?: 'host';
  /** Reads records of the whole account, so only a target that owns the account may use it. */
  accountWide?: true;
  /** There are reads only. A registry refuses anything else. */
  effect: 'read';
  capability: string;
  approval: 'none' | 'exact';
  risk: 'metadata' | 'configuration' | 'schema' | 'telemetry' | 'security';
  idempotent: true;
  scope: 'account' | 'zone';
  request:
    | { protocol: 'rest'; method: 'GET'; path: string; query?: Record<string, string>; /** R2 selects a jurisdiction by this header. No other header can be set. */ headers?: { 'cf-r2-jurisdiction': '{jurisdiction}' }; operationId: string }
    /** Only for a read that the provider offers as POST, and only for the paths and bodies in `posts.ts`. */
    | { protocol: 'rest'; method: 'POST'; path: string; body: { readonly [key: string]: JsonTemplate }; operationId: string; readBecause: string }
    | { protocol: 'graphql'; document: string; variables: Record<string, string> };
  input: Record<string, Param>;
  /** Two `integer` inputs in milliseconds that span a time window. The end is after the start, and at most `maxMs` later. */
  window?: { from: string; to: string; maxMs: number };
  permission: Permission;
  entitlement: string;
  pagination: Pagination;
  result: {
    shape: 'list' | 'one';
    /** Path to the items, from the root of the answer. */
    at: string;
    fields: Record<string, Field>;
    /** Which profile resource each item is. Items outside the scope never leave the connector. */
    key?: { from: string; kind: ResourceKind; by: 'name' | 'id' };
    /** Path from an item to its account, which must be the account of the target. Anything else voids the whole answer. */
    account?: string;
  };
  notes?: string;
  docs: string;
};

// ── Who is asking, and for what ──

export type ScopeEntry = { name: string; id: string; /** Only for R2. Absent is `default`. */ jurisdiction?: Jurisdiction };
/** One account in one environment, under an alias. The alias is all that a model ever sees or sends. */
export type Target = {
  alias: string; accountId: string; environment: Environment; credentialRef: string;
  /** `*` is every resource of that kind in the account. Use it only for an account that one project owns. No entry means no access. */
  resources: Partial<Record<ResourceKind, '*' | ScopeEntry[]>>;
  /** The R2 jurisdictions that may be asked for. Absent is `default` only. */
  r2Jurisdictions?: Jurisdiction[];
  /** This project owns the whole account. Needed for host-only reads of records that name no resource, such as Access applications. */
  accountWide?: true;
};
export type ProjectProfile = { schemaVersion: '1.0.0'; kind: 'CloudflareProjectProfile'; project: string; revision: number; targets: Target[] };

/** One use of one operation, as the authorization port sees it. The caller's text appears only as a digest. */
export type Use = { operationId: string; operationDigest: string; capability: string; approval: 'none' | 'exact'; target: string; environment: Environment; resourceId: string; inputDigest: string };
export type Authorized = { allowed: true; receipt: string } | { allowed: false; code: string };
/** Binds a trusted principal, project, task and grant. Made by the host. No field of it comes from a model. */
export interface AuthorizationPort {
  readonly project: string;
  /** Changes with the principal or the grant. A cursor made for one binding is void in another. */
  readonly binding: string;
  authorize(use: Use): Authorized;
  /** Null when an earlier allow still holds. */
  recheck(receipt: string): string | null;
  /** Whether `authorize` could succeed now. It records nothing and uses nothing up. For discovery. */
  visible(use: Use): boolean;
  /** Writes one audit entry and returns its digest. A failure to write must throw. */
  record(entry: Record<string, unknown>): string;
}

export type CredentialClaims = {
  accountId: string; permissionGroups: string[]; expiresAt: string | null; active: boolean;
  /** The one project and environment that the credential serves. Absent means that the host does not limit them. */
  project?: string; environment?: Environment;
  /** Zone ids and jurisdictions that the credential covers. Absent means that the host does not limit them. */
  zones?: string[]; jurisdictions?: string[];
  /** Credentials with one rate group share Cloudflare's limit, such as all tokens of one user. It has to be the group of the rate policy that covers the account. */
  rateGroup?: string;
};
export interface CredentialProvider {
  /** The state in which this provider counts what it sends to Cloudflare itself. Absent means that it sends nothing. */
  readonly rateIdentity?: string;
  /** What the host knows about a credential. It never contains the credential. */
  describe(credentialRef: string): CredentialClaims | null;
  /** Verifies or renews the credential if that is due. Called for an allowed read, before the credential is described. */
  prepare?(credentialRef: string, signal: AbortSignal): Promise<void>;
  /** The provider did not accept the credential, so what the host knew about it no longer holds. */
  rejected?(credentialRef: string): void;
  /** Gives the credential to `use` and to nothing else. */
  withCredential<T>(credentialRef: string, use: (credential: string) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Takes over the audit entries. Without it they go to the authorization port. A failure to write must throw. */
export interface AuditPort { record(entry: Record<string, unknown>): string }
/** One request that is about to be sent. The host makes all of it; the caller's input is there only as a digest. */
export type Admission = {
  /** `read` belongs to a call. The other two check a credential, and `receipt` and `target` are null. */
  kind: 'read' | 'credential.verify' | 'credential.policy';
  project: string; accountId: string; environment: Environment;
  /** The binding of the authorization, so a budget holds for one grant. */
  binding: string;
  target: string | null; operationId: string; operationDigest: string; inputDigest: string; receipt: string | null;
  /** Page of the listing and attempt for that page, both from 1. */
  page: number; attempt: number;
};
export type Admitted = { ok: true; id: string } | { ok: false; code: string };
/** `answered`: the provider sent a response of any kind. `not_sent`: certainly nothing left this host. `unknown`: anything else. */
export type RequestOutcome = 'answered' | 'not_sent' | 'unknown';
/**
 * The hard limit on requests. It is asked before every single request: each page, each new attempt and
 * each check of a credential. There is no connector without one.
 */
export interface BudgetPort {
  /** Whether each request also has money reserved. `unknown` is not free: it means that nobody limits the cost. */
  readonly money: 'reserved' | 'unknown';
  /** Must be durable and atomic over all processes when it returns. A refusal or an exception means that nothing is sent. */
  admit(request: Admission): Admitted;
  /** Follows each admission. If it fails, or the process ends before it, the request stays counted. */
  settle(id: string, outcome: RequestOutcome): void;
}
/** A check of a credential, a read, or a GraphQL query, which Cloudflare also limits separately. */
export type RateKind = 'check' | 'rest' | 'graphql';
/**
 * The rate policy as it holds for one account and environment. No method takes a limit, so no caller can bring its own.
 * Each one throws when the policy or its state is not certain, and then nothing is sent.
 */
export interface RateScope {
  readonly rateGroup: string;
  readonly policyDigest: string;
  /** Takes the place of one request under every limit of the policy, or none. Returns 0, or how many milliseconds to wait. */
  reserve(kind: RateKind, operationId: string): number;
  waitMs(kind: RateKind, operationId: string): number;
  /** Stops the whole group, because the provider asked for it. */
  block(ms: number): void;
}
/** Counts requests under the policies of the host. The connector and whatever checks its credentials use one state. */
export interface RatePort {
  /** Names the state. Equal for every object that counts in the same place. */
  readonly identity: string;
  /** Throws where no policy covers the account and environment. */
  scope(accountId: string, environment: Environment): RateScope;
}
/** How a host shows untrusted data to a model. The connector never decides this itself. */
export interface Rendering {
  /** One sentence for the system prompt that explains the form of `render`. */
  readonly rule: string;
  /** Short codes for text that a reader should be warned about. */
  flags(value: unknown): string[];
  render(result: { toolId: string; digest: string; flags: string[]; data: Readonly<Record<string, unknown>> }, nonce?: string): string;
}

// ── Transport ──

export type RestRequest = { protocol: 'rest'; method: 'GET' | 'POST'; path: string; query: Record<string, string>; body: Record<string, unknown> | null; headers?: { 'cf-r2-jurisdiction': string } };
export type GraphqlRequest = { protocol: 'graphql'; document: string; variables: Record<string, string> };
export type TransportOptions = { credential: string; signal: AbortSignal; maxBytes: number };
/** Header names are lower case. `body` holds at most `maxBytes`. */
export type ProviderResponse = { status: number; headers: Record<string, string>; body: Uint8Array };
/** Sends one request. An implementation must not follow redirects, retry or log. */
export interface RestTransport { send(request: RestRequest, options: TransportOptions): Promise<ProviderResponse> }
export interface GraphqlTransport { query(request: GraphqlRequest, options: TransportOptions): Promise<ProviderResponse> }

// ── Answers ──

/** Every error a caller can see, with its fixed text. No provider text and no reason that would confirm a hidden resource. */
export const ERRORS = {
  OPERATION_UNKNOWN: 'There is no such operation for this project.',
  INPUT_INVALID: 'The input does not match the operation.',
  NOT_AVAILABLE: 'The target or resource is not available to this project.',
  APPROVAL_REQUIRED: 'A person must approve this exact read first.',
  AUTHORITY_ENDED: 'The authority for this work has expired, was used up or was withdrawn.',
  CREDENTIAL_UNAVAILABLE: 'No usable credential is configured for this target.',
  CREDENTIAL_SCOPE: 'The configured credential does not fit this operation.',
  CURSOR_INVALID: 'The cursor is not valid for this request.',
  PAGINATION_LIMIT: 'The listing is longer than the connector follows.',
  BUDGET_EXHAUSTED: 'The budget of this work does not allow another request.',
  RATE_LIMITED: 'The provider asked for a pause.',
  BUSY: 'Too many requests are running.',
  TIMEOUT: 'The provider did not answer in time.',
  CANCELLED: 'The request was cancelled.',
  TRANSPORT_FAILED: 'The provider could not be reached.',
  PROVIDER_AUTH: 'The provider refused the credential or its permission.',
  NOT_FOUND: 'The provider has no such resource.',
  PROVIDER_REFUSED: 'The provider refused the request.',
  PROVIDER_UNAVAILABLE: 'The provider reported a fault of its own.',
  NOT_ENTITLED: 'The plan of this account does not include this data, or the permission is missing.',
  RESPONSE_TOO_LARGE: 'The answer was larger than the limit.',
  RESPONSE_MALFORMED: 'The answer was not valid.',
  RESPONSE_DRIFT: 'The answer does not match the recorded contract.',
  RESPONSE_SCOPE: 'The answer belonged to another account and was discarded.',
  RESPONSE_UNSAFE: 'The answer contained a credential and was discarded.',
  INTERNAL: 'The connector failed. Nothing was returned.',
} as const;
export type ErrorCode = keyof typeof ERRORS;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type Item = Record<string, JsonValue>;
/** Data from a provider. It has no authority and may contain text that tries to give orders. */
export type OperationData = {
  trust: 'untrusted'; operation: string; target: string; environment: Environment;
  items: Item[];
  /** A listing of named resources comes in one answer without a cursor, so page counts reveal nothing about others. */
  page: { nextCursor: string | null; complete: boolean };
  /** `listed`: only the resources named in the profile. `account`: everything that the operation covers. */
  coverage: 'listed' | 'account';
  flags: string[]; observedAt: string;
};
export type Answer =
  | { ok: true; data: OperationData; receipt: string }
  | { ok: false; code: ErrorCode; message: string; retryable: boolean; retryAfterMs: number | null; providerCodes: number[]; receipt: string | null };

export type Discovered = { operation: Operation; targets: string[]; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> };
export type TargetView = { target: string; environment: Environment; resources: Partial<Record<ResourceKind, '*' | string[]>>; /** Bucket names by jurisdiction. Present when R2 is available. */ r2?: Partial<Record<Jurisdiction, '*' | string[]>> };
/** What every client uses: application code, the MCP server and local models. */
export interface Connector {
  readonly project: string;
  readonly registryDigest: string;
  /** Digest of the principal, the grant and the profile. For host code: it ties what a session keeps to them. */
  readonly binding?: string;
  /**
   * Checks credentials again whose lease has ended, where the grant still allows something. Without it a session that
   * was idle would show no tools and never get them back. It never throws, and discovery then says what works.
   */
  refresh?(signal?: AbortSignal): Promise<void>;
  /**
   * What this caller may use now. With `wanted`, only operations for which it says yes are looked at: checking all takes
   * about ten times as long as a read. It can only leave out, and a wrapper of a connector may ignore it.
   */
  discover(wanted?: (operationId: string) => boolean): Discovered[];
  targets(): TargetView[];
  invoke(operationId: string, input: unknown, options?: { signal?: AbortSignal }): Promise<Answer>;
}

/** What a posture check reads and what it says (#35). Values from Cloudflare stay inside this module. */

/** One part of a configuration, in the form of Cloudflare's own API answers. */
export type Section<T> =
  /** `complete` is false when pages are missing. Then nothing can be said about what is absent. */
  | { state: 'read'; complete: boolean; value: T }
  | { state: 'unknown'; reason: 'permission_denied' | 'not_on_plan' | 'rate_limited' | 'not_collected' | 'malformed' };

export type DnsRecord = { id: string; type: string; name: string; content: string; proxied: boolean };
/** `expression` is Cloudflare's rule language. It is matched here and never repeated in a finding. */
export type Rule = {
  id: string; ref: string; action: string; enabled: boolean; expression: string;
  action_parameters?: {
    id?: string; ruleset?: string; phases?: string[]; products?: string[]; ssl?: string;
    overrides?: { action?: string; enabled?: boolean; categories?: { category: string; action?: string; enabled?: boolean }[]; rules?: { id: string; action?: string; enabled?: boolean }[] };
  };
};
/** `root` rulesets belong to the account and are inherited by its zones. */
export type Ruleset = { kind: 'zone' | 'root'; phase: string; rules: Rule[] };
/** One selector, for example `{ "everyone": {} }`, `{ "email_domain": { "domain": "example.test" } }` or `{ "ip": { "ip": "192.0.2.0/24" } }`. */
export type Selector = Record<string, Record<string, unknown>>;
export type AccessPolicy = { id: string; decision: 'allow' | 'deny' | 'bypass' | 'non_identity'; precedence: number; include: Selector[]; exclude: Selector[]; require: Selector[] };
/** `domain` is a host with an optional path, for example `admin.example.test/reports`. A host may start with `*.`. */
export type AccessApp = { id: string; domain: string; session_duration: string; policies: AccessPolicy[] };
export type WorkerBinding = { type: string; name: string; id?: string; text?: string; script_name?: string; service?: string; bucket_name?: string; queue_name?: string };
export type WorkerConfig = { script: string; workers_dev: boolean; preview_urls: boolean; observability: boolean; bindings: WorkerBinding[] };
/** Metadata only. There is no field for the token itself. */
export type TokenInfo = {
  id: string; status: 'active' | 'disabled' | 'expired'; issued_on: string; expires_on: string | null; last_used_on: string | null;
  policies: { effect: 'allow' | 'deny'; resources: Record<string, unknown>; permission_groups: { name: string }[] }[];
  condition: { request_ip?: { in?: string[]; not_in?: string[] } } | null;
};
/** Counts by action. No address, path or user agent is collected. `count` is Cloudflare's estimate and is already scaled by the sample interval. */
export type EventCount = { action: string; source: string; count: number; sampleInterval: number };

export type Capture = {
  readAt: string;
  zone: string;
  /** Redacted connector binding. Offline fixture captures can omit it. */
  scope?: string;
  plan: Section<'free' | 'pro' | 'business' | 'enterprise'>;
  dns: Section<{ records: DnsRecord[]; dnssec: 'active' | 'disabled' | 'pending'; enforceDnsOnly: boolean }>;
  settings: Section<{ ssl: string; min_tls_version: string; always_use_https: 'on' | 'off'; hsts: { enabled: boolean; max_age: number; include_subdomains: boolean } }>;
  rulesets: Section<Ruleset[]>;
  access: Section<AccessApp[]>;
  apiShield: Section<{ operations: { method: string; host: string; endpoint: string }[]; schemas: { id: string; validation_enabled: boolean }[]; defaultAction: 'none' | 'log' | 'block' }>;
  workers: Section<WorkerConfig[]>;
  tokens: Section<TokenInfo[]>;
  events: Section<EventCount[]>;
};
export type SectionName = Exclude<keyof Capture, 'readAt' | 'zone' | 'scope'>;

/**
 * A person takes one finding out of the count until a date. Without `field` it covers every place of the
 * resource. That is too much for a Worker with one harmless variable, so name the field there.
 */
export type Exception = {
  control: string; resource: string; reason: string; approvedBy: string; expiresAt: string;
  /** Only this `evidence.field` of a finding. */
  field?: string;
  /** Only while the section still has this `evidence.digest`. */
  evidence?: string;
  /** `accepted_risk` is the default. `false_positive` says that the finding is wrong, needs `field` and `evidence`, and is possible for a speculative one only. */
  verdict?: 'accepted_risk' | 'false_positive';
};
/** Why an exception had no effect. The owner should remove or renew it. */
export type ExceptionProblem = 'NOT_A_PERSON' | 'EXPIRED' | 'CONTROL_UNKNOWN' | 'INCOMPLETE' | 'EVIDENCE_CHANGED' | 'NOT_SPECULATIVE' | 'NOTHING_TO_EXCEPT' | 'NOT_ANSWERED';

/** What the owner decided. A check compares with this and never with a general opinion. */
export type Baseline = {
  version: string;
  approvedBy: string;
  /** Hostname to the alias that findings may show. */
  hosts: Record<string, { alias: string; expose: 'proxied' | 'dns_only' }>;
  dnssec: boolean;
  tls: { mode: 'full' | 'strict'; minVersion: '1.0' | '1.1' | '1.2' | '1.3'; httpsOnly: boolean; hstsMinAge: number | null };
  waf: { managedRules: boolean; rateLimit: boolean; /** `ref` of skip rules the owner accepted. */ acceptedSkips: string[] };
  access: { protectedHosts: string[]; /** `host/path` that must be public. */ publicPaths: string[]; maxSessionHours: number };
  api: { hosts: string[]; /** Every operation the owner knows, as `GET host/path`. Without the list, new ones are not reported. */ operations?: string[] };
  workers: Record<string, { environment: 'production' | 'preview' | 'development'; publicUrl: boolean; bindings: string[]; /** What each binding may point at, as `type/resource`, or only `type`. Without an entry a changed target is not reported. */ targets?: Record<string, string> }>;
  tokens: { maxDays: number; unusedDays: number; requireIp: boolean; /** By token id, what the owner approved. Without the list, extra permissions are not reported. */ approved?: Record<string, { permissions: string[]; resources: string[] }> };
  events: { maxLoggedOnly: number };
  /** Digest per section at the time of approval, from `sectionDigest`. */
  approved: Partial<Record<SectionName, string>>;
  exceptions: Exception[];
};

export type Severity = 'critical' | 'high' | 'medium' | 'low';
/** `certain` for a fact in the configuration, `likely` for a judgement such as "this name looks like a secret". */
export type Confidence = 'certain' | 'likely';
/** `verified`: Cloudflare's own answer shows it. `speculative`: a name or a sampled count suggests it, and a person has to look first. */
export type Standing = 'verified' | 'speculative';
export const standingOf = (confidence: Confidence): Standing => (confidence === 'certain' ? 'verified' : 'speculative');

/** The reads behind each section, by the names of the host-only registry. */
export const SECTION_READS: Record<SectionName, readonly string[]> = {
  plan: ['posture.zone.get'], dns: ['posture.dns.records.list', 'posture.dnssec.get', 'posture.dns.settings.get'], settings: ['posture.zone.settings.get'], rulesets: ['posture.account.rules.get', 'posture.zone.rules.get'],
  access: ['posture.access.apps.list'], apiShield: ['posture.api.operations.list', 'posture.api.schemas.list', 'posture.api.settings.get'], workers: ['posture.worker.settings.get', 'posture.worker.subdomain.get'], tokens: ['posture.tokens.list'], events: ['posture.events.count'],
};

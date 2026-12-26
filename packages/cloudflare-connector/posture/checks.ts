import { SocketAddress } from 'node:net';
import { deriveId, parseUtc, scanText } from '#shared';
import { active, testsFlag, type Reach, type ZoneFacts } from './expressions.ts';
import type { AccessApp, AccessPolicy, Baseline, Capture, Confidence, DnsRecord, Rule, Section, SectionName, Selector, TokenInfo, WorkerBinding } from './contract.ts';

/** `key` is what an exception names. `resource` is what a finding shows, without a private identifier. */
export type Hit = { key: string; resource: string; section: SectionName; field: string; saw: string; confidence?: Confidence };
export type Outcome = { hits: Hit[]; undecided?: string };
export type Check = (c: Capture, b: Baseline) => Outcome;

const read = <T>(section: Section<T>): T | null => (section.state === 'read' ? section.value : null);
/** A check that looks for something bad: a section with missing pages can hide it. */
const seen = (section: Section<unknown>, hits: Hit[]): Outcome => (section.state === 'read' && section.complete ? { hits } : { hits, undecided: 'SECTION_INCOMPLETE' });
/** A check that misses something good: only a whole section shows that it is absent. */
const absent = (section: Section<unknown>, hits: Hit[]): Outcome => (hits.length === 0 || (section.state === 'read' && section.complete) ? { hits } : { hits: [], undecided: 'SECTION_INCOMPLETE' });
const none: Outcome = { hits: [] };
const zoneHit = (section: SectionName, field: string, saw: string): Hit => ({ key: 'zone', resource: 'zone', section, field, saw });
const host = (name: string): string => name.toLowerCase().replace(/\.$/, '');
const ADDRESS = new Set(['A', 'AAAA', 'CNAME']);
const DAY = 86_400_000;

// --- DNS ---
const addresses = (c: Capture): DnsRecord[] => (read(c.dns)?.records ?? []).filter((r) => ADDRESS.has(r.type));
const knownHost = (b: Baseline, name: string): Baseline['hosts'][string] | undefined => Object.entries(b.hosts).find(([h]) => host(h) === host(name))?.[1];
/** One spelling for each address: `2001:0db8::0010` and `2001:db8::10` are the same. */
const origin = (r: DnsRecord): string => { if (r.type !== 'AAAA') return host(r.content); try { return new SocketAddress({ address: r.content, family: 'ipv6' }).address; } catch { return r.content.toLowerCase(); } };
const dnsHit = (b: Baseline, r: DnsRecord, field: string, saw: string): Hit => { const alias = knownHost(b, r.name)?.alias; return { key: alias ?? host(r.name), resource: alias ?? deriveId('host', host(r.name)), section: 'dns', field, saw }; };

const dns: Record<string, Check> = {
  'dns.origin_exposed': (c, b) => seen(c.dns, addresses(c).filter((r) => !r.proxied && knownHost(b, r.name)?.expose === 'proxied').map((r) => dnsHit(b, r, `${r.type}.proxied`, 'false'))),
  'dns.origin_leaked': (c, b) => {
    // An alias of a name in this zone shows the answer for that name, which can itself be proxied.
    const own = new Set(addresses(c).map((r) => host(r.name)));
    const origins = addresses(c).filter((r) => r.type !== 'CNAME' || !own.has(host(r.content)));
    const hidden = new Set(origins.filter((r) => r.proxied).map(origin));
    return seen(c.dns, origins.filter((r) => !r.proxied && hidden.has(origin(r))).map((r) => dnsHit(b, r, `${r.type}.content`, 'same origin as a proxied record')));
  },
  'dns.unlisted_host': (c, b) => seen(c.dns, addresses(c).filter((r) => !knownHost(b, r.name)).map((r) => dnsHit(b, r, 'name', 'not in the baseline'))),
  'dns.proxy_disabled_for_account': (c) => (read(c.dns)?.enforceDnsOnly ? { hits: [zoneHit('dns', 'enforce_dns_only', 'true')] } : none),
  'dns.dnssec_off': (c, b) => (b.dnssec && read(c.dns)?.dnssec !== 'active' ? { hits: [zoneHit('dns', 'dnssec', String(read(c.dns)?.dnssec))] } : none),
};

// --- TLS ---
const MODES = ['off', 'flexible', 'full', 'strict', 'origin_pull'];
const VERSIONS = ['1.0', '1.1', '1.2', '1.3'];
const tls: Record<string, Check> = {
  'tls.origin_unencrypted': (c) => { const rank = MODES.indexOf(read(c.settings)?.ssl ?? ''); return rank < 0 ? { hits: [], undecided: 'VALUE_NOT_KNOWN' } : rank < 2 ? { hits: [zoneHit('settings', 'ssl', MODES[rank] ?? '')] } : none; },
  'tls.origin_not_verified': (c, b) => { const mode = read(c.settings)?.ssl ?? ''; return !MODES.includes(mode) ? { hits: [], undecided: 'VALUE_NOT_KNOWN' } : mode === 'full' && b.tls.mode === 'strict' ? { hits: [zoneHit('settings', 'ssl', 'full')] } : none; },
  'tls.mode_overridden': (c, b) => ruleCheck(c, 'http_config_settings', ({ rule }) => { const rank = MODES.indexOf(rule.action_parameters?.ssl ?? ''); return rule.action === 'set_config' && rank >= 0 && rank < MODES.indexOf(b.tls.mode) ? `ssl = ${MODES[rank]}` : null; }),
  'tls.old_version_allowed': (c, b) => { const rank = VERSIONS.indexOf(read(c.settings)?.min_tls_version ?? ''); return rank < 0 ? { hits: [], undecided: 'VALUE_NOT_KNOWN' } : rank < VERSIONS.indexOf(b.tls.minVersion) ? { hits: [zoneHit('settings', 'min_tls_version', VERSIONS[rank] ?? '')] } : none; },
  'tls.http_allowed': (c, b) => (b.tls.httpsOnly && read(c.settings)?.always_use_https !== 'on' ? { hits: [zoneHit('settings', 'always_use_https', 'off')] } : none),
  'tls.hsts_weak': (c, b) => { const hsts = read(c.settings)?.hsts; return b.tls.hstsMinAge !== null && (!hsts?.enabled || hsts.max_age < b.tls.hstsMinAge) ? { hits: [zoneHit('settings', 'hsts', hsts?.enabled ? `max_age = ${hsts.max_age}` : 'off')] } : none; },
};

// --- Rules ---
const facts = (c: Capture): ZoneFacts => ({ zone: c.zone, plan: read(c.plan) });
const ruleHit = (rule: Rule, saw: string): Hit => ({ key: rule.ref, resource: deriveId('rule', rule.ref), section: 'rulesets', field: 'rule', saw });
/** Looks for bad rules. A rule whose expression depends on an unknown plan leaves the answer open. */
function ruleCheck(c: Capture, phase: string | null, bad: (r: { rule: Rule; reach: Reach }) => string | null, /** Only a rule for every request is bad, so `most` leaves the answer open too. */ forAll = false): Outcome {
  const sure = (reach: Reach): boolean => reach !== 'undecided' && !(forAll && reach === 'most');
  const rulesets = read(c.rulesets) ?? [];
  const found = (phase === null ? [...new Set(rulesets.map((r) => r.phase))] : [phase]).flatMap((p) => active(rulesets, p, facts(c))).map((r) => ({ ...r, saw: bad(r) })).filter((r) => r.saw !== null);
  const out = seen(c.rulesets, found.filter((r) => sure(r.reach)).map((r) => ruleHit(r.rule, r.saw ?? '')));
  return out.undecided === undefined && found.some((r) => !sure(r.reach)) ? { ...out, undecided: 'REACH_NOT_KNOWN' } : out;
}
const managed = (c: Capture): { rule: Rule; reach: Reach }[] => active(read(c.rulesets) ?? [], 'http_request_firewall_managed', facts(c)).filter((r) => r.rule.action === 'execute');
const skipsRules = (rule: Rule): boolean => rule.action_parameters?.ruleset === 'current' || (rule.action_parameters?.phases ?? []).includes('http_request_firewall_managed') || (rule.action_parameters?.products ?? []).includes('waf') || !rule.action_parameters;
const custom = (c: Capture, flag: string, name: string): boolean => active(read(c.rulesets) ?? [], 'http_request_firewall_custom', facts(c)).some(({ rule, reach }) => reach !== 'undecided' && rule.action === 'block' && testsFlag(rule.expression, flag, name));
const hostHit = (b: Baseline, name: string, section: SectionName, field: string, saw: string): Hit => { const alias = knownHost(b, name)?.alias; return { key: alias ?? host(name), resource: alias ?? deriveId('host', host(name)), section, field, saw }; };

/** Method and host ignore case, a path does not. The names of path variables mean nothing. */
const operationKey = (text: string): string => { const [, method = '', name = '', path = ''] = /^(\S+) ([^/]*)(.*)$/.exec(text) ?? []; return `${method.toUpperCase()} ${host(name)}${path.replace(/\{[^}]*\}/g, '{}')}`; };
const waf: Record<string, Check> = {
  'waf.managed_rules_missing': (c, b) => {
    const rules = managed(c);
    if (!b.waf.managedRules || rules.some((r) => r.reach === 'all')) return none;
    return rules.some((r) => r.reach === 'undecided' || r.reach === 'most') ? { hits: [], undecided: 'REACH_NOT_KNOWN' } : absent(c.rulesets, [zoneHit('rulesets', 'http_request_firewall_managed', rules.length ? 'only for some requests' : 'no enabled managed ruleset')]);
  },
  'waf.managed_rules_not_blocking': (c, b) => (b.waf.managedRules ? ruleCheck(c, 'http_request_firewall_managed', ({ rule }) => { const o = rule.action_parameters?.overrides; return rule.action !== 'execute' ? null : o?.enabled === false ? 'ruleset turned off' : o?.action === 'log' ? 'ruleset only logs' : null; }) : none),
  'waf.skip_everything': (c) => ruleCheck(c, null, ({ rule, reach }) => (rule.action === 'skip' && (reach === 'all' || reach === 'most' || reach === 'undecided') && skipsRules(rule) ? 'skips for every request' : null), true),
  'waf.skip_not_accepted': (c, b) => ruleCheck(c, null, ({ rule, reach }) => (rule.action === 'skip' && !(reach === 'all' && skipsRules(rule)) && !b.waf.acceptedSkips.includes(rule.ref) ? 'not accepted by the owner' : null)),
  'waf.rate_limit_missing': (c, b) => {
    const rules = active(read(c.rulesets) ?? [], 'http_ratelimit', facts(c)).filter((r) => r.rule.action !== 'log' && r.rule.action !== 'skip');
    if (!b.waf.rateLimit || rules.some((r) => r.reach !== 'undecided')) return none;
    return rules.length ? { hits: [], undecided: 'REACH_NOT_KNOWN' } : absent(c.rulesets, [zoneHit('rulesets', 'http_ratelimit', 'no enabled rule')]);
  },
  'api.schema_missing': (c, b) => {
    const api = read(c.apiShield);
    return absent(c.apiShield, b.api.hosts.filter((h) => !api?.schemas.some((s) => s.validation_enabled) || !api.operations.some((o) => host(o.host) === host(h))).map((h) => hostHit(b, h, 'apiShield', 'schema', 'no active schema with operations')));
  },
  'api.schema_not_enforced': (c, b) => {
    const api = read(c.apiShield);
    if (api?.defaultAction === 'block') return none;
    if (api && c.apiShield.state === 'read' && c.apiShield.complete && !api.schemas.some((x) => x.validation_enabled)) return none; // then the schema itself is missing
    const open_ = b.api.hosts.filter((h) => !custom(c, 'cf.schema_validation.uploaded.violated', host(h)));
    if (open_.length === 0) return none;
    if (!api || !api.schemas.some((x) => x.validation_enabled)) return { hits: [], undecided: 'API_SHIELD_UNREAD' };
    return absent(c.rulesets, open_.map((h) => hostHit(b, h, 'rulesets', 'schema rule', 'nothing blocks a violation')));
  },
  'api.unlisted_operation': (c, b) => { const known = new Set((b.api.operations ?? []).map(operationKey)); return seen(c.apiShield, (read(c.apiShield)?.operations ?? []).filter((o) => b.api.hosts.some((h) => host(h) === host(o.host)) && !known.has(operationKey(`${o.method} ${o.host}${o.endpoint}`))).map((o) => ({ ...hostHit(b, o.host, 'apiShield', 'operation', `a ${/^[A-Z]{3,7}$/.test(o.method) ? o.method : 'request'} operation that is not in the baseline`), resource: `${knownHost(b, o.host)?.alias ?? deriveId('host', host(o.host))}/${deriveId('operation', operationKey(`${o.method} ${o.host}${o.endpoint}`))}` }))); },
  'api.unknown_endpoints_allowed': (c, b) => absent(c.rulesets, b.api.hosts.filter((h) => !custom(c, 'cf.api_gateway.fallthrough_detected', host(h))).map((h) => hostHit(b, h, 'rulesets', 'fallthrough rule', 'nothing blocks an unknown endpoint'))),
};

// --- Access ---
const splitDomain = (domain: string): { name: string; path: string } => { const at = domain.indexOf('/'); const path = at < 0 ? '' : domain.slice(at).replace(/\/?\*?$/, ''); return { name: host(at < 0 ? domain : domain.slice(0, at)), path }; };
const matches = (pattern: string, name: string): boolean => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.+')}$`).test(name);
/** The applications that decide about a host: the most specific ones for the whole host, and all for its paths. Two can have the same domain. */
function appsOf(c: Capture, name: string): { app: AccessApp; path: string }[] {
  const apps = (read(c.access) ?? []).map((app) => ({ app, ...splitDomain(app.domain) })).filter((a) => matches(a.name, host(name)));
  const whole = apps.filter((a) => a.path === '').sort((a, b) => Number(a.name.includes('*')) - Number(b.name.includes('*')) || b.name.length - a.name.length);
  return [...whole.filter((a) => a.name === whole[0]?.name), ...apps.filter((a) => a.path !== '')];
}
const isPublic = (b: Baseline, name: string, path: string): boolean => b.access.publicPaths.map(splitDomain).some((p) => p.name === host(name) && (p.path === '' || path === p.path || path.startsWith(`${p.path}/`)));
const everybody = (s: Selector): boolean => 'everyone' in s || /^(?:otp|one[-_ ]?time[-_ ]?pin)$/i.test(String(s['auth_method']?.['auth_method'] ?? s['login_method']?.['id'] ?? ''));
/** A one-time PIN only proves that somebody has some mailbox, so requiring it keeps nobody out. */
const open = (p: AccessPolicy): boolean => p.require.every(everybody);
const hours = (text: string): number | null => { const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text); return !m || text === '' ? null : Number(m[1] ?? 0) + Number(m[2] ?? 0) / 60 + Number(m[3] ?? 0) / 3_600; };
/** Checks every application of the protected hosts. Policies may be open on paths that are public on purpose. */
function policyCheck(c: Capture, b: Baseline, field: string, bad: (app: AccessApp) => string | null, publicToo = false): Outcome {
  return seen(c.access, b.access.protectedHosts.flatMap((name) => appsOf(c, name).filter((a) => publicToo || a.path === '' || !isPublic(b, name, a.path)).flatMap(({ app }) => { const saw = bad(app); return saw === null ? [] : [hostHit(b, name, 'access', field, saw)]; })));
}
/** Block and Allow run in order. An earlier block of everybody makes a later allow unreachable. */
const reachable = (app: AccessApp, p: AccessPolicy): boolean => !app.policies.some((q) => q.decision === 'deny' && q.precedence < p.precedence && q.include.some((s) => 'everyone' in s) && q.exclude.length === 0 && open(q));

const access: Record<string, Check> = {
  'access.app_missing': (c, b) => absent(c.access, b.access.protectedHosts.filter((name) => !appsOf(c, name).some((a) => a.path === '')).map((name) => hostHit(b, name, 'access', 'application', 'none for the whole host'))),
  'access.anyone_can_log_in': (c, b) => policyCheck(c, b, 'allow policy', (app) => (app.policies.some((p) => p.decision === 'allow' && p.include.some(everybody) && open(p) && reachable(app, p)) ? 'includes everybody' : null)),
  'access.bypassed': (c, b) => policyCheck(c, b, 'bypass policy', (app) => (app.policies.some((p) => p.decision === 'bypass') ? 'present' : null)),
  'access.any_service_token': (c, b) => policyCheck(c, b, 'service auth policy', (app) => (app.policies.some((p) => p.decision === 'non_identity' && p.include.some((s) => 'any_valid_service_token' in s || 'everyone' in s) && open(p)) ? 'accepts any token' : null)),
  'access.session_too_long': (c, b) => {
    const out = policyCheck(c, b, 'session_duration', (app) => { const n = hours(app.session_duration); return n !== null && n > b.access.maxSessionHours ? `${n} hours` : null; }, true);
    return b.access.protectedHosts.some((name) => appsOf(c, name).some(({ app }) => hours(app.session_duration) === null)) ? { ...out, undecided: 'VALUE_NOT_KNOWN' } : out;
  },
};

// --- Workers ---
const CREDENTIAL = new Set(['SECRET', 'SECRETS', 'PASSWORD', 'PASSWD', 'PASS', 'PASSPHRASE', 'TOKEN', 'KEY', 'APIKEY', 'CREDENTIAL', 'CREDENTIALS']);
const HARMLESS = new Set(['PUBLIC', 'PUBLISHABLE', 'SITE', 'SITEKEY', 'CACHE', 'SORT', 'PARTITION', 'PRIMARY', 'OBJECT', 'HEADER', 'FEATURE', 'MAX', 'MIN']);
const QUALIFIER = /^(?:PROD|PRODUCTION|DEV|PREVIEW|STAGING|LIVE|OLD|NEW|VALUE|CURRENT|NEXT|V?\d+)$/;
/** A name such as SIGNING_SECRET or apiToken, but not TOKEN_LIMIT, KEY_PREFIX or TURNSTILE_SITE_KEY. */
function namesCredential(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  while (words.length > 1 && QUALIFIER.test(words.at(-1) ?? '')) words.pop();
  return CREDENTIAL.has(words.at(-1) ?? '') && !words.some((w) => HARMLESS.has(w));
}
const couldBeCredential = (text: string): boolean => text.length >= 8 && !/^(?:true|false|none|null|disabled|enabled|\d+|https?:\/\/[^@\s]+)$/i.test(text);
/** A connection string that carries its own password, whatever the variable is called. */
const ASSIGNED = /(?:^|[;\s&?])(?:password|passwd|pwd|secret|accountkey|sharedaccesskey|access_token|api_?key)\s*=\s*[^;\s&]{6,}/i;
/** Settings are often one JSON text. Its keys are judged like the names of variables. */
function holdsCredential(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => (typeof v === 'string' ? (!Array.isArray(value) && namesCredential(k) && couldBeCredential(v)) || ASSIGNED.test(v) : holdsCredential(v)));
}
const fromJson = (text: string): unknown => { if (!/^\s*[[{]/.test(text)) return null; try { return JSON.parse(text); } catch { return null; } };
const plain = (b: WorkerBinding): string | null => (['plain_text', 'json', 'var'].includes(b.type) ? b.text ?? '' : null);
const PER_ACCOUNT = new Set(['ai', 'browser', 'browser_rendering', 'images', 'version_metadata', 'assets', 'plain_text', 'json', 'var', 'secret_text', 'secret_key', 'inherit']);
/** What a binding points at, or null for something that no environment can own. */
function target(b: WorkerBinding): string | null {
  if (PER_ACCOUNT.has(b.type)) return null;
  if (b.type === 'service') return b.service === undefined ? null : `script/${b.service}`;
  if (b.type === 'durable_object_namespace' && b.script_name !== undefined) return `script/${b.script_name}`;
  const name = b.id ?? b.bucket_name ?? b.queue_name;
  return name === undefined ? null : `${b.type}/${name}`;
}
/** What the baseline writes down for a binding: its type and its resource, or the type alone. */
const aim = (b: WorkerBinding): string => (PER_ACCOUNT.has(b.type) ? b.type : [b.type, b.id ?? b.bucket_name ?? b.queue_name ?? b.service ?? b.script_name].filter((x) => x !== undefined).join('/'));
const workerHit = (script: string, field: string, saw: string, confidence?: Confidence): Hit => ({ key: script, resource: `worker:${script}`, section: 'workers', field, saw, ...(confidence ? { confidence } : {}) });
const workers: Record<string, Check> = {
  'worker.public_url': (c, b) => seen(c.workers, (read(c.workers) ?? []).filter((w) => (w.workers_dev || w.preview_urls) && b.workers[w.script]?.publicUrl !== true).map((w) => workerHit(w.script, 'public address', w.workers_dev ? 'workers.dev' : 'preview'))),
  'worker.secret_in_plain_text': (c) => seen(c.workers, (read(c.workers) ?? []).flatMap((w) => w.bindings.flatMap((x) => {
    const text = plain(x);
    if (text === null) return [];
    if (scanText(text).length > 0 || ASSIGNED.test(text)) return [workerHit(w.script, `variable ${x.name}`, 'the value has the form of a credential', 'certain')];
    if (holdsCredential(fromJson(text))) return [workerHit(w.script, `variable ${x.name}`, 'a setting inside the value says credential', 'likely')];
    return namesCredential(x.name) && couldBeCredential(text) ? [workerHit(w.script, `variable ${x.name}`, 'the name says credential', 'likely')] : [];
  }))),
  'worker.unlisted_binding': (c, b) => seen(c.workers, (read(c.workers) ?? []).flatMap((w) => { const known = b.workers[w.script]; return known ? w.bindings.filter((x) => !known.bindings.includes(x.name)).map((x) => workerHit(w.script, `binding ${x.name}`, 'not in the baseline')) : [workerHit(w.script, 'worker', 'not in the baseline')]; })),
  'worker.binding_retargeted': (c, b) => seen(c.workers, (read(c.workers) ?? []).flatMap((w) => w.bindings.filter((x) => { const want = b.workers[w.script]?.targets?.[x.name]; return want !== undefined && want !== aim(x); }).map((x) => workerHit(w.script, `binding ${x.name}`, b.workers[w.script]?.targets?.[x.name]?.split('/')[0] === x.type ? 'another resource' : 'another type')))),
  'worker.shares_production_data': (c, b) => {
    const list = read(c.workers) ?? [];
    const isProduction = (script: string): boolean => b.workers[script]?.environment === 'production';
    const owned = new Set([...Object.keys(b.workers).filter(isProduction).map((s) => `script/${s}`), ...list.filter((w) => isProduction(w.script)).flatMap((w) => w.bindings.map(target))]);
    return seen(c.workers, list.filter((w) => !isProduction(w.script)).flatMap((w) => w.bindings.filter((x) => { const t = target(x); return t !== null && owned.has(t); }).map((x) => workerHit(w.script, `binding ${x.name}`, 'same resource as production'))));
  },
  'worker.no_logs': (c, b) => seen(c.workers, (read(c.workers) ?? []).filter((w) => b.workers[w.script]?.environment === 'production' && !w.observability).map((w) => workerHit(w.script, 'observability', 'off'))),
};

// --- Tokens ---
const live = (c: Capture): TokenInfo[] => (read(c.tokens) ?? []).filter((t) => t.status === 'active' && (t.expires_on === null || parseUtc(t.expires_on) > parseUtc(c.readAt)));
const grants = (t: TokenInfo): TokenInfo['policies'] => t.policies.filter((p) => p.effect === 'allow');
/** Resources of one policy, also those that are nested under an account. */
const resourcesOf = (p: TokenInfo['policies'][number]): string[] => [...Object.keys(p.resources), ...Object.values(p.resources).flatMap((v) => (v !== null && typeof v === 'object' ? Object.keys(v) : []))];
const EVERYTHING = new Set(['com.cloudflare.api.account.*', 'com.cloudflare.api.account.zone.*']);
const writes = (name: string): boolean => /\b(?:write|edit|admin|revoke|purge|run)\b/i.test(name);
const tokenCheck = (field: string, bad: (t: TokenInfo, b: Baseline, now: number) => string | null): Check => (c, b) => seen(c.tokens, live(c).flatMap((t) => { const saw = bad(t, b, parseUtc(c.readAt)); return saw === null ? [] : [{ key: t.id, resource: deriveId('token', t.id), section: 'tokens' as const, field, saw }]; }));
const tokens: Record<string, Check> = {
  'token.too_broad': tokenCheck('policies', (t) => (grants(t).some((p) => resourcesOf(p).some((r) => EVERYTHING.has(r)) && p.permission_groups.some((g) => writes(g.name))) ? 'write permission over everything' : null)),
  'token.more_than_approved': tokenCheck('policies', (t, b) => {
    const known = b.tokens.approved; if (!known) return null;
    const own = Object.hasOwn(known, t.id) ? known[t.id] : undefined; if (!own) return 'not in the baseline';
    if (grants(t).some((p) => p.permission_groups.some((g) => !own.permissions.includes(g.name)))) return 'a permission that was not approved';
    return grants(t).some((p) => resourcesOf(p).some((r) => !own.resources.includes(r))) ? 'a resource that was not approved' : null;
  }),
  'token.can_make_tokens': tokenCheck('policies', (t) => (grants(t).some((p) => p.permission_groups.some((g) => /\bAPI Tokens\b/i.test(g.name) && writes(g.name))) ? 'token write permission' : null)),
  'token.lives_too_long': tokenCheck('expires_on', (t, b) => (t.expires_on === null ? 'never' : parseUtc(t.expires_on) - parseUtc(t.issued_on) > b.tokens.maxDays * DAY ? `more than ${b.tokens.maxDays} days` : null)),
  'token.unused': tokenCheck('last_used_on', (t, b, now) => (now - parseUtc(t.last_used_on ?? t.issued_on) > b.tokens.unusedDays * DAY ? `more than ${b.tokens.unusedDays} days ago` : null)),
  'token.any_address': tokenCheck('condition', (t, b) => { const list = t.condition?.request_ip?.in ?? []; return b.tokens.requireIp && (list.length === 0 || list.some((x) => /\/0$/.test(x))) ? 'every address' : null; }),
};

const events: Record<string, Check> = {
  'events.logged_not_blocked': (c, b) => {
    const rows = (read(c.events) ?? []).filter((e) => e.action === 'log');
    const total = rows.reduce((n, e) => n + e.count, 0);
    return seen(c.events, total > b.events.maxLoggedOnly ? [{ ...zoneHit('events', 'action = log', `${total} events`), confidence: rows.some((e) => e.sampleInterval > 1) ? 'likely' : 'certain' }] : []);
  },
};
/** Whether the owner asks for a control at all. If not, an unread section changes nothing. */
export const WANTED: Record<string, (b: Baseline) => boolean> = {
  'dns.dnssec_off': (b) => b.dnssec, 'tls.origin_not_verified': (b) => b.tls.mode === 'strict', 'tls.http_allowed': (b) => b.tls.httpsOnly, 'tls.hsts_weak': (b) => b.tls.hstsMinAge !== null, 'waf.managed_rules_missing': (b) => b.waf.managedRules, 'waf.managed_rules_not_blocking': (b) => b.waf.managedRules, 'waf.rate_limit_missing': (b) => b.waf.rateLimit,
  ...Object.fromEntries(['access.app_missing', 'access.anyone_can_log_in', 'access.bypassed', 'access.any_service_token', 'access.session_too_long'].map((id) => [id, (b: Baseline) => b.access.protectedHosts.length > 0])),
  ...Object.fromEntries(['api.schema_missing', 'api.schema_not_enforced', 'api.unknown_endpoints_allowed'].map((id) => [id, (b: Baseline) => b.api.hosts.length > 0])),
  'token.any_address': (b) => b.tokens.requireIp, 'token.more_than_approved': (b) => b.tokens.approved !== undefined, 'api.unlisted_operation': (b) => b.api.hosts.length > 0 && b.api.operations !== undefined,
  'worker.binding_retargeted': (b) => Object.values(b.workers).some((w) => w.targets !== undefined),
};
/** Controls that can be answered although a section they name is unread. They say themselves when they cannot. */
export const SELF_GATED = new Set(['api.schema_not_enforced']);
export const CHECKS: Record<string, Check> = { ...dns, ...tls, ...waf, ...access, ...workers, ...tokens, ...events };

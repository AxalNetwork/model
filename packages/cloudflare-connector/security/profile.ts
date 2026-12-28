import { AxalError, deriveId, digestOf } from '../contracts.ts';
import type { Registry } from '../architecture/define.ts';
import { matcher } from '../architecture/schema.ts';
import { ENVIRONMENTS, JURISDICTIONS, RESOURCE_KINDS, type Jurisdiction, type Operation, type ProjectProfile, type ResourceKind, type ScopeEntry, type Target, type Use } from '../architecture/types.ts';

/** One path segment. It starts with a letter, digit, `@` or `_`, so `.` and `..` cannot occur. */
export const SAFE_NAME = /^[A-Za-z0-9_@][A-Za-z0-9_.@-]{0,252}$/;
/** What stands for a resource that the project may not see. */
export const OUTSIDE = '[outside this project]';

const text = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const entry = { type: 'object', additionalProperties: false, required: ['name', 'id'], properties: { name: { type: 'string', minLength: 1, maxLength: 512 }, id: text(SAFE_NAME.source, 253) } };
const bucket = { ...entry, properties: { ...entry.properties, jurisdiction: { enum: JURISDICTIONS } } };
const isProfile = matcher({
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'kind', 'project', 'revision', 'targets'],
  properties: {
    schemaVersion: { const: '1.0.0' }, kind: { const: 'CloudflareProjectProfile' }, project: text('^[a-z][a-z0-9-]{1,63}$', 64), revision: { type: 'integer', minimum: 1 },
    targets: {
      type: 'array', minItems: 1, maxItems: 20,
      items: {
        type: 'object', additionalProperties: false, required: ['alias', 'accountId', 'environment', 'credentialRef', 'resources'],
        properties: {
          alias: text('^[a-z][a-z0-9-]{0,39}$', 40), accountId: text('^[0-9a-f]{32}$', 32), environment: { enum: ENVIRONMENTS }, credentialRef: text('^[a-z][a-z0-9-]{1,63}$', 64),
          r2Jurisdictions: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: JURISDICTIONS } }, accountWide: { const: true },
          resources: { type: 'object', additionalProperties: false, properties: Object.fromEntries(RESOURCE_KINDS.map((k) => [k, k === 'zone' ? { type: 'array', maxItems: 200, items: entry } : { anyOf: [{ const: '*' }, { type: 'array', maxItems: 200, items: k === 'r2' ? bucket : entry }] }])) },
        },
      },
    },
  },
});
const bad = (message: string): never => { throw new AxalError('PROFILE_INVALID', message); };

export const jurisdictionOf = (e: ScopeEntry): Jurisdiction => e.jurisdiction ?? 'default';
export const jurisdictionsOf = (t: Pick<Target, 'r2Jurisdictions'>): readonly Jurisdiction[] => t.r2Jurisdictions ?? ['default'];

/** Checks the host's profile. A zone is always listed with its id, because a zone path does not contain the account. */
export function parseProfile(value: unknown): ProjectProfile {
  if (!isProfile(value)) return bad('the profile does not match its schema');
  const profile = structuredClone(value) as ProjectProfile;
  const aliases = new Set<string>();
  const credentials = new Map<string, Target>();
  for (const t of profile.targets) {
    if (aliases.has(t.alias)) bad(`the target ${t.alias} appears twice`);
    aliases.add(t.alias);
    const other = credentials.get(t.credentialRef) ?? t;
    if (other.accountId !== t.accountId) bad(`the credential of ${t.alias} is used for two accounts`);
    if (other.environment !== t.environment) bad(`the credential of ${t.alias} is used for two environments`);
    credentials.set(t.credentialRef, t);
    for (const [kind, entries] of Object.entries(t.resources)) {
      if (entries === '*') continue;
      if (new Set(entries.map((e) => `${jurisdictionOf(e)}/${e.name}`)).size !== entries.length || new Set(entries.map((e) => `${jurisdictionOf(e)}/${e.id}`)).size !== entries.length) bad(`${t.alias} names a ${kind} twice`);
      if (entries.some((e) => !jurisdictionsOf(t).includes(jurisdictionOf(e)))) bad(`${t.alias} names a bucket in a jurisdiction that it may not ask for`);
      if (kind === 'zone' && entries.some((e) => !/^[0-9a-f]{32}$/.test(e.id))) bad(`${t.alias} has a zone without a zone id`);
    }
  }
  return profile;
}

/** Refuses profiles of different projects that claim the same resource. Run it where all profiles are kept. */
export function assertSeparated(profiles: readonly ProjectProfile[]): void {
  const owners = new Map<string, string>();
  for (const p of profiles) for (const t of p.targets) if (profiles.some((o) => o.project !== p.project && o.targets.some((x) => x.credentialRef === t.credentialRef))) bad('two projects use the same credential');
  const claim = (key: string, project: string, what: string): void => {
    const owner = owners.get(key);
    if (owner !== undefined && owner !== project) bad(`two projects claim the same ${what}`);
    owners.set(key, project);
  };
  for (const { project, targets } of profiles) for (const t of targets) {
    if (t.accountWide && profiles.some((p) => p.project !== project && p.targets.some((o) => o.accountId === t.accountId))) bad('a project claims a whole account that another project uses');
  }
  for (const { project, targets } of profiles) for (const t of targets) for (const [kind, entries] of Object.entries(t.resources)) {
    if (entries !== '*') { for (const e of entries) claim(`${t.accountId}/${kind}/${jurisdictionOf(e)}/${e.id}`, project, kind); continue; }
    if (profiles.some((p) => p.project !== project && p.targets.some((o) => o.accountId === t.accountId && o.resources[kind as ResourceKind]?.length))) bad(`a project claims every ${kind} of an account that another project uses`);
  }
}

/** The resources of one kind. For R2, only those of one jurisdiction, and none of a jurisdiction that the target may not ask for. */
export function scopeOf(target: Target, kind: ResourceKind, jurisdiction: string = 'default'): '*' | readonly ScopeEntry[] {
  const scope = target.resources[kind] ?? [];
  if (kind !== 'r2') return scope;
  if (!(jurisdictionsOf(target) as readonly string[]).includes(jurisdiction)) return [];
  return scope === '*' ? scope : scope.filter((e) => jurisdictionOf(e) === jurisdiction);
}
export function inScope(target: Target, kind: ResourceKind, by: 'name' | 'id', value: string, jurisdiction?: string): boolean {
  const scope = scopeOf(target, kind, jurisdiction);
  return scope === '*' || scope.some((e) => e[by] === value);
}

export type Resolved = { target: Target; params: Record<string, string | number>; query: Record<string, string>; use: Use };

/** Turns checked input into a request for one target, or null when anything in it is outside the profile. */
export function resolve(registry: Registry, profile: ProjectProfile, op: Operation, input: Record<string, unknown>): Resolved | null {
  const target = profile.targets.find((t) => t.alias === input['target']);
  if (!target || (op.accountWide && target.accountWide !== true)) return null;
  const params: Record<string, string | number> = { account_id: target.accountId };
  const query: Record<string, string> = {};
  if (op.scope === 'zone') {
    const zone = (scopeOf(target, 'zone') as readonly ScopeEntry[]).find((e) => e.name === input['zone']);
    if (!zone) return null;
    params['zone_id'] = zone.id;
  }
  const selects = Object.values(op.input).some((p) => p.type === 'jurisdiction');
  const jurisdiction = selects ? String(input['jurisdiction'] ?? 'default') : 'default';
  if (selects) {
    if (!(jurisdictionsOf(target) as readonly string[]).includes(jurisdiction)) return null;
    params['jurisdiction'] = jurisdiction;
  }
  for (const [name, p] of Object.entries(op.input)) {
    const value = input[name];
    if (p.type === 'jurisdiction') continue;
    if (p.type === 'integer') { if (typeof value !== 'number') return null; params[p.param] = value; continue; }
    if (p.type === 'enum') { if (typeof value === 'string') query[p.query] = value; continue; }
    if (typeof value !== 'string') return null;
    if (p.type === 'pattern' || p.type === 'choice') { params[p.param] = value; continue; }
    const scope = scopeOf(target, p.kind, jurisdiction);
    const found = scope === '*' ? value : scope.find((e) => e.name === value)?.[p.as];
    if (found === undefined || !SAFE_NAME.test(found)) return null;
    // A bucket name has no underscore. Where the profile says `*`, `eu_name` would lead into another jurisdiction.
    if (p.kind === 'r2' && found.includes('_')) return null;
    params[p.param] = p.prefixed && jurisdiction !== 'default' ? `${jurisdiction}_${found}` : found;
  }
  // A listing of a kind that the target does not have cannot return anything.
  if (op.result.key && op.result.shape === 'list' && scopeOf(target, op.result.key.kind, jurisdiction).length === 0) return null;
  const { cursor: _cursor, ...rest } = input;
  const inputDigest = digestOf(rest);
  const operationDigest = registry.digestOf(op.id);
  // An exact approval is tied to the resolved account and resource, not only to the alias in front of them.
  const resourceId = op.approval === 'exact' ? deriveId('art', 'cloudflare-read', profile.project, target.alias, target.environment, operationDigest, params, inputDigest) : `cloudflare/${profile.project}/${op.id}:${target.alias}`;
  return { target, params, query, use: { operationId: op.id, operationDigest, capability: op.capability, approval: op.approval, target: target.alias, environment: target.environment, resourceId, inputDigest } };
}

/** What an approver signs for one exact read. The digest covers all of it. Null when the read is not available. */
export function describeRead(registry: Registry, profile: ProjectProfile, operationId: string, input: Record<string, unknown>) {
  const op = registry.get(operationId);
  const found = op && resolve(registry, profile, op, input);
  if (!op || !found) return null;
  const subject = { project: profile.project, operation: op.id, description: op.description, target: found.target.alias, environment: found.target.environment, input: { ...input }, resourceId: found.use.resourceId, operationDigest: found.use.operationDigest };
  return { use: found.use, subject, digest: digestOf(subject) };
}

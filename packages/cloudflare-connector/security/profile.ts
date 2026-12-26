import { AxalError, deriveId, digestOf } from '#shared';
import { matcher, type Registry } from '../architecture/define.ts';
import { RESOURCE_KINDS, type Operation, type ProjectProfile, type ResourceKind, type ScopeEntry, type Target, type Use } from '../architecture/types.ts';

/** One path segment. It starts with a letter, digit, `@` or `_`, so `.` and `..` cannot occur. */
export const SAFE_NAME = /^[A-Za-z0-9_@][A-Za-z0-9_.@-]{0,252}$/;
/** What stands for a resource that the project may not see. */
export const OUTSIDE = '[outside this project]';

const text = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const entry = { type: 'object', additionalProperties: false, required: ['name', 'id'], properties: { name: { type: 'string', minLength: 1, maxLength: 512 }, id: text(SAFE_NAME.source, 253) } };
const isProfile = matcher({
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'kind', 'project', 'revision', 'targets'],
  properties: {
    schemaVersion: { const: '1.0.0' }, kind: { const: 'CloudflareProjectProfile' }, project: text('^[a-z][a-z0-9-]{1,63}$', 64), revision: { type: 'integer', minimum: 1 },
    targets: {
      type: 'array', minItems: 1, maxItems: 20,
      items: {
        type: 'object', additionalProperties: false, required: ['alias', 'accountId', 'environment', 'credentialRef', 'resources'],
        properties: {
          alias: text('^[a-z][a-z0-9-]{0,39}$', 40), accountId: text('^[0-9a-f]{32}$', 32), environment: { enum: ['production', 'staging', 'preview', 'development'] }, credentialRef: text('^[a-z][a-z0-9-]{1,63}$', 64),
          resources: { type: 'object', additionalProperties: false, properties: Object.fromEntries(RESOURCE_KINDS.map((k) => [k, k === 'zone' ? { type: 'array', maxItems: 200, items: entry } : { anyOf: [{ const: '*' }, { type: 'array', maxItems: 200, items: entry }] }])) },
        },
      },
    },
  },
});
const bad = (message: string): never => { throw new AxalError('PROFILE_INVALID', message); };

/** Checks the host's profile. A zone is always listed with its id, because a zone path does not contain the account. */
export function parseProfile(value: unknown): ProjectProfile {
  if (!isProfile(value)) return bad('the profile does not match its schema');
  const profile = structuredClone(value) as ProjectProfile;
  const aliases = new Set<string>();
  const credentials = new Map<string, string>();
  for (const t of profile.targets) {
    if (aliases.has(t.alias)) bad(`the target ${t.alias} appears twice`);
    aliases.add(t.alias);
    if ((credentials.get(t.credentialRef) ?? t.accountId) !== t.accountId) bad(`the credential of ${t.alias} is used for two accounts`);
    credentials.set(t.credentialRef, t.accountId);
    for (const [kind, entries] of Object.entries(t.resources)) {
      if (entries === '*') continue;
      if (new Set(entries.map((e) => e.name)).size !== entries.length || new Set(entries.map((e) => e.id)).size !== entries.length) bad(`${t.alias} names a ${kind} twice`);
      if (kind === 'zone' && entries.some((e) => !/^[0-9a-f]{32}$/.test(e.id))) bad(`${t.alias} has a zone without a zone id`);
    }
  }
  return profile;
}

/** Refuses profiles of different projects that claim the same resource. Run it where all profiles are kept. */
export function assertSeparated(profiles: readonly ProjectProfile[]): void {
  const owners = new Map<string, string>();
  const claim = (key: string, project: string, what: string): void => {
    const owner = owners.get(key);
    if (owner !== undefined && owner !== project) bad(`two projects claim the same ${what}`);
    owners.set(key, project);
  };
  for (const { project, targets } of profiles) for (const t of targets) for (const [kind, entries] of Object.entries(t.resources)) {
    if (entries !== '*') { for (const e of entries) claim(`${t.accountId}/${kind}/${e.id}`, project, kind); continue; }
    if (profiles.some((p) => p.project !== project && p.targets.some((o) => o.accountId === t.accountId && o.resources[kind as ResourceKind]?.length))) bad(`a project claims every ${kind} of an account that another project uses`);
  }
}

export function scopeOf(target: Target, kind: ResourceKind): '*' | readonly ScopeEntry[] { return target.resources[kind] ?? []; }
export function inScope(target: Target, kind: ResourceKind, by: 'name' | 'id', value: string): boolean {
  const scope = scopeOf(target, kind);
  return scope === '*' || scope.some((e) => e[by] === value);
}

export type Resolved = { target: Target; params: Record<string, string>; query: Record<string, string>; use: Use };

/** Turns checked input into a request for one target, or null when anything in it is outside the profile. */
export function resolve(registry: Registry, profile: ProjectProfile, op: Operation, input: Record<string, unknown>): Resolved | null {
  const target = profile.targets.find((t) => t.alias === input['target']);
  if (!target) return null;
  const params: Record<string, string> = { account_id: target.accountId };
  const query: Record<string, string> = {};
  if (op.scope === 'zone') {
    const zone = (scopeOf(target, 'zone') as readonly ScopeEntry[]).find((e) => e.name === input['zone']);
    if (!zone) return null;
    params['zone_id'] = zone.id;
  }
  for (const [name, p] of Object.entries(op.input)) {
    const value = input[name];
    if (p.type === 'enum') { if (typeof value === 'string') query[p.query] = value; continue; }
    if (typeof value !== 'string') return null;
    if (p.type === 'pattern') { params[p.param] = value; continue; }
    const scope = scopeOf(target, p.kind);
    const found = scope === '*' ? value : scope.find((e) => e.name === value)?.[p.as];
    if (found === undefined || !SAFE_NAME.test(found)) return null;
    params[p.param] = found;
  }
  // A listing of a kind that the target does not have cannot return anything.
  if (op.result.key && op.result.shape === 'list' && scopeOf(target, op.result.key.kind).length === 0) return null;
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

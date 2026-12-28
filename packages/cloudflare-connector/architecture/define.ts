import { AxalError, digestOf } from '../contracts.ts';
import { postProblem } from './posts.ts';
import { matcher } from './schema.ts';
import { JURISDICTIONS, type Field, type JsonTemplate, type Operation, type Param } from './types.ts';

const RESERVED = new Set(['target', 'zone', 'cursor', 'pageSize']);
const HOST_PARAMS = new Set(['account_id', 'zone_id']);
const NAME = /^[a-z][A-Za-z0-9_]{0,39}$/;
const PATH = /^(?:\/(?:[a-z0-9_-]+|\{[a-z_]+\}))+$/;

const freeze = <T>(value: T): T => { if (value !== null && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const holes = (text: string): string[] => [...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => String(m[1]));
const textsOf = (value: JsonTemplate): string[] => (typeof value === 'string' ? [value] : value !== null && typeof value === 'object' ? Object.values(value).flatMap(textsOf) : []);
/** The placeholder that an input fills, or null for one that goes into the query. */
export const paramOf = (p: Param): string | null => (p.type === 'enum' ? null : p.param);
export const HOST_CAPABILITY = 'cloudflare.posture.read';

function fieldProblem(fields: Record<string, Field>, host: boolean, at: string, depth = 0): string | null {
  if (depth > 3) return `${at} is nested too deeply`;
  for (const [name, f] of Object.entries(fields)) {
    if (!NAME.test(name)) return `${at}/${name} is not a field name`;
    if (f.type === 'list') { const inner = fieldProblem(f.fields, host, `${at}/${name}`, depth + 1); if (inner) return inner; }
    if (f.type === 'json' && !host) return `${at}/${name} would pass on unnamed data, which only a host-only operation may`;
  }
  return null;
}

/** Why an operation may not be registered, or null. The rules keep a registry from becoming a general API client. */
export function operationProblem(op: Operation): string | null {
  if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,3}$/.test(op.id) || op.id.length > 60) return 'the id is not valid';
  if (op.effect !== 'read' || op.idempotent !== true) return 'only idempotent reads can be registered';
  if (!op.capability.startsWith('cloudflare.')) return 'the capability is not a Cloudflare capability';
  const host = op.exposure === 'host';
  if (host !== (op.capability === HOST_CAPABILITY) || host !== (op.risk === 'security')) return 'a host-only operation has the risk security and its own capability, and no other operation has them';
  if ((op.risk === 'schema') !== (op.approval === 'exact')) return 'reading a schema needs an exact approval, and nothing else does';
  if (!op.permission.anyOf.length || op.permission.anyOf.some((p) => !isReadGroup(p))) return 'the permission must name read groups only';
  for (const [name, p] of Object.entries(op.input)) {
    if (!NAME.test(name) || RESERVED.has(name)) return `the input ${name} is reserved or not valid`;
    if (/account|token|credential|secret|sql|url|path|method|header|graphql/i.test(name)) return `the input ${name} would hand authority or a general interface to the caller`;
    if (p.type === 'pattern' && (!p.pattern.startsWith('^') || !p.pattern.endsWith('$'))) return `the pattern of ${name} is not anchored`;
    if ((p.type === 'choice' || p.type === 'enum') && p.values.length === 0) return `${name} has no values`;
    if (p.type === 'integer' && !(Number.isSafeInteger(p.minimum) && Number.isSafeInteger(p.maximum) && p.minimum <= p.maximum)) return `the range of ${name} is not valid`;
    if (p.type === 'resource' && p.prefixed && !(p.kind === 'r2' && p.as === 'name' && op.input['jurisdiction']?.type === 'jurisdiction' && op.request.protocol === 'graphql')) return `${name} may have a prefix only as a bucket name in a query that selects a jurisdiction`;
    if (p.type === 'jurisdiction' && name !== 'jurisdiction') return 'the input for a jurisdiction is called jurisdiction';
    if (p.type !== 'enum' && HOST_PARAMS.has(p.param)) return `${name} would set ${p.param}, which only the profile can`;
  }
  const params = new Set([...HOST_PARAMS, ...Object.values(op.input).flatMap((p) => paramOf(p) ?? [])]);
  const r = op.request;
  const templates = r.protocol === 'graphql' ? Object.values(r.variables) : [r.path, ...(r.method === 'POST' ? textsOf(r.body) : [...Object.values(r.query ?? {}), ...Object.values(r.headers ?? {})])];
  const used = templates.flatMap(holes);
  for (const hole of used) if (!params.has(hole)) return `{${hole}} has no source`;
  const prefixed = Object.values(op.input).some((p) => p.type === 'resource' && p.prefixed);
  for (const param of params) if (!HOST_PARAMS.has(param) && !used.includes(param) && !(prefixed && param === 'jurisdiction')) return `{${param}} is never used`;
  if (op.window && [op.window.from, op.window.to].some((name) => op.input[name]?.type !== 'integer')) return 'a window needs two integer inputs';
  const root = op.scope === 'zone' ? 'zone_id' : 'account_id';
  if (r.protocol === 'graphql') {
    if (!/^\s*query\b/.test(r.document) || /\b(?:mutation|subscription)\b/.test(r.document)) return 'the document is not a query';
    if (!Object.values(r.variables).includes(`{${root}}`)) return `no variable is bound to {${root}}`;
  } else {
    if (!PATH.test(r.path)) return 'the path is not valid';
    // `/zones` is the one collection without an account in its path. Its query must name the account.
    if (!r.path.startsWith(`/${op.scope}s/{${root}}`) && !(r.method === 'GET' && r.path === '/zones' && r.query?.['account.id'] === '{account_id}')) return `the path is not under {${root}}`;
    if (r.method === 'POST' && r.readBecause.length < 20) return 'a POST must say why it is a read';
    if (r.method === 'GET' && r.headers && (Object.keys(r.headers).join() !== 'cf-r2-jurisdiction' || !/^\/accounts\/\{account_id\}\/r2\//.test(r.path))) return 'only an R2 read sets a header, and only the one for the jurisdiction';
    const post = postProblem(op);
    if (post) return post;
  }
  if (Object.values(op.result.fields).some((f) => f.type === 'ref' && f.prefixed) && !Object.values(op.input).some((p) => p.type === 'resource' && p.prefixed)) return 'a field has a prefix that the operation does not ask for';
  if (Object.values(op.result.fields).some((f) => f.type === 'param') && !params.has('jurisdiction')) return 'a field repeats a parameter that the operation does not have';
  return fieldProblem(op.result.fields, host, 'fields');
}

/** Whether a Cloudflare permission group can only read. Used for operations and for credentials. */
export const isReadGroup = (group: string): boolean => /(?: Read| Read-Only)$/.test(group);

export type Registry = { /** Who may use the operations. The connector refuses a host registry, and the host reader any other. */ readonly audience: 'client' | 'host'; readonly digest: string; readonly operations: readonly Operation[]; get(id: string): Operation | undefined; digestOf(id: string): string };

/** Checks, freezes and indexes operations. Extensions pass their own lists after the core list; an id is taken once. */
export const createRegistry = (...lists: readonly (readonly Operation[])[]): Registry => build('client', lists);
/** Host-only operations. No client interface accepts this registry. */
export const createHostRegistry = (...lists: readonly (readonly Operation[])[]): Registry => build('host', lists);

const built = new WeakSet<Registry>();
/** Only a registry that was built and checked here counts, so a copy with another `audience` is refused. */
export function assertAudience(registry: Registry, audience: Registry['audience']): void {
  if (!built.has(registry)) throw new AxalError('REGISTRY_INVALID', 'the registry was not made by createRegistry or createHostRegistry');
  if (registry.audience !== audience) throw new AxalError('REGISTRY_INVALID', audience === 'client' ? 'host-only operations cannot be offered to clients' : 'a host reader takes host-only operations');
}

function build(audience: Registry['audience'], lists: readonly (readonly Operation[])[]): Registry {
  const byId = new Map<string, Operation>();
  const digests = new Map<string, string>();
  for (const given of lists.flat()) {
    const op = freeze(structuredClone(given));
    const problem = operationProblem(op);
    if (problem) throw new AxalError('OPERATION_INVALID', `${op.id}: ${problem}`);
    if ((op.exposure ?? 'client') !== audience) throw new AxalError('OPERATION_INVALID', `${op.id}: a ${op.exposure ?? 'client'} operation cannot be in a ${audience} registry`);
    if (byId.has(op.id)) throw new AxalError('OPERATION_INVALID', `${op.id}: registered twice`);
    byId.set(op.id, op);
    digests.set(op.id, digestOf(op));
  }
  const operations = Object.freeze([...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
  const registry: Registry = Object.freeze({ audience, digest: digestOf(operations.map((o) => digests.get(o.id))), operations, get: (id: string) => byId.get(id), digestOf: (id: string) => digests.get(id) ?? '' });
  built.add(registry);
  return registry;
}

const closed = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });
export const MAX_TEXT = 1024;
export const MAX_LIST = 200;

/** The input schema. With `targets`, the caller sees only what is available to it now. */
export function inputSchemaOf(op: Operation, targets?: readonly string[]): Record<string, unknown> {
  const properties: Record<string, object> = {
    target: targets ? { type: 'string', enum: [...targets], description: 'Which configured target to read.' } : { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$', maxLength: 40, description: 'Which configured target to read.' },
  };
  if (op.scope === 'zone') properties['zone'] = { type: 'string', minLength: 1, maxLength: 253, description: 'A zone name of this target.' };
  for (const [name, p] of Object.entries(op.input)) {
    properties[name] = p.type === 'enum' || p.type === 'choice' ? { type: 'string', enum: [...p.values], description: p.description }
      : p.type === 'jurisdiction' ? { type: 'string', enum: [...JURISDICTIONS], description: p.description }
      : p.type === 'integer' ? { type: 'integer', minimum: p.minimum, maximum: p.maximum, description: p.description }
      : p.type === 'pattern' ? { type: 'string', pattern: p.pattern, maxLength: p.maxLength, description: p.description }
        : { type: 'string', minLength: 1, maxLength: 512, description: p.description };
  }
  const required = Object.entries(properties).filter(([name]) => { const p = op.input[name]; return !p || !('optional' in p); }).map(([name]) => name);
  if (op.pagination.style !== 'none') {
    properties['pageSize'] = { type: 'integer', minimum: op.pagination.minPerPage, maximum: op.pagination.maxPerPage, description: `Items to read per page. Default ${op.pagination.defaultPerPage}.` };
    properties['cursor'] = { type: 'string', minLength: 1, maxLength: 4096, description: 'nextCursor of the page before, with the same other inputs.' };
  }
  return closed(properties, required);
}

function schemaOfField(f: Field): Record<string, unknown> {
  switch (f.type) {
    case 'string': return { type: 'string', maxLength: f.max ?? MAX_TEXT };
    case 'param': return { type: 'string', enum: [...JURISDICTIONS] };
    case 'json': return {};
    case 'ref': return { type: 'string', maxLength: MAX_TEXT };
    case 'integer': case 'number': case 'boolean': return { type: f.type };
    case 'strings': return { type: 'array', maxItems: f.maxItems ?? MAX_LIST, items: { type: 'string', maxLength: MAX_TEXT } };
    case 'list': return { type: 'array', maxItems: f.maxItems ?? MAX_LIST, items: itemSchema(f.fields) };
  }
}
const itemSchema = (fields: Record<string, Field>): Record<string, unknown> =>
  closed(Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, ('required' in f && f.required) || f.type === 'param' ? schemaOfField(f) : nullable(schemaOfField(f))])));

/** The schema of `OperationData` for one operation. Every field is present; one that the provider left out is null. */
export const outputSchemaOf = (op: Operation): Record<string, unknown> => closed({
  trust: { const: 'untrusted' }, operation: { const: op.id }, target: { type: 'string', maxLength: 40 }, environment: { enum: ['production', 'staging', 'preview', 'development'] },
  items: { type: 'array', maxItems: 1000, items: itemSchema(op.result.fields) },
  page: closed({ nextCursor: nullable({ type: 'string', maxLength: 4096 }), complete: { type: 'boolean' } }),
  coverage: { enum: ['listed', 'account'] }, flags: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 60 } }, observedAt: { type: 'string', maxLength: 30 },
});

const compiled = new WeakMap<Operation, { input: (value: unknown) => boolean; output: (value: unknown) => boolean }>();
/** Compiling takes milliseconds, so each operation is compiled once. */
export function validatorsOf(op: Operation) {
  let known = compiled.get(op);
  if (!known) { known = { input: matcher(inputSchemaOf(op)), output: matcher(outputSchemaOf(op)) }; compiled.set(op, known); }
  return known;
}

import { AxalError, compileSchema, digestOf } from '#shared';
import type { Field, Operation } from './types.ts';

const RESERVED = new Set(['target', 'zone', 'cursor', 'pageSize']);
const HOST_PARAMS = new Set(['account_id', 'zone_id']);
const NAME = /^[a-z][A-Za-z0-9_]{0,39}$/;
const PATH = /^(?:\/(?:[a-z0-9_-]+|\{[a-z_]+\}))+$/;

const freeze = <T>(value: T): T => { if (value !== null && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const holes = (text: string): string[] => [...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => String(m[1]));

function fieldProblem(fields: Record<string, Field>, at: string, depth = 0): string | null {
  if (depth > 3) return `${at} is nested too deeply`;
  for (const [name, f] of Object.entries(fields)) {
    if (!NAME.test(name)) return `${at}/${name} is not a field name`;
    if (f.type === 'list') { const inner = fieldProblem(f.fields, `${at}/${name}`, depth + 1); if (inner) return inner; }
  }
  return null;
}

/** Why an operation may not be registered, or null. The rules keep a registry from becoming a general API client. */
export function operationProblem(op: Operation): string | null {
  if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,3}$/.test(op.id) || op.id.length > 60) return 'the id is not valid';
  if (op.effect !== 'read' || op.idempotent !== true) return 'only idempotent reads can be registered';
  if (!op.capability.startsWith('cloudflare.')) return 'the capability is not a Cloudflare capability';
  if ((op.risk === 'schema') !== (op.approval === 'exact')) return 'reading a schema needs an exact approval, and nothing else does';
  if (!op.permission.anyOf.length || op.permission.anyOf.some((p) => !isReadGroup(p))) return 'the permission must name read groups only';
  for (const [name, p] of Object.entries(op.input)) {
    if (!NAME.test(name) || RESERVED.has(name)) return `the input ${name} is reserved or not valid`;
    if (/account|token|credential|secret|sql|url|path|method|header|graphql/i.test(name)) return `the input ${name} would hand authority or a general interface to the caller`;
    if (p.type === 'pattern' && (!p.pattern.startsWith('^') || !p.pattern.endsWith('$'))) return `the pattern of ${name} is not anchored`;
    if (p.type !== 'enum' && HOST_PARAMS.has(p.param)) return `${name} would set ${p.param}, which only the profile can`;
  }
  const params = new Set([...HOST_PARAMS, ...Object.values(op.input).flatMap((p) => (p.type === 'enum' ? [] : [p.param]))]);
  const r = op.request;
  const templates = r.protocol === 'graphql' ? Object.values(r.variables) : [r.path, ...(r.method === 'POST' ? Object.values(r.body) : Object.values(r.query ?? {}))];
  const used = templates.flatMap(holes);
  for (const hole of used) if (!params.has(hole)) return `{${hole}} has no source`;
  for (const param of params) if (!HOST_PARAMS.has(param) && !used.includes(param)) return `{${param}} is never used`;
  const root = op.scope === 'zone' ? 'zone_id' : 'account_id';
  if (r.protocol === 'graphql') {
    if (!/^\s*query\b/.test(r.document) || /\b(?:mutation|subscription)\b/.test(r.document)) return 'the document is not a query';
    if (!Object.values(r.variables).includes(`{${root}}`)) return `no variable is bound to {${root}}`;
  } else {
    if (!PATH.test(r.path)) return 'the path is not valid';
    // `/zones` is the one collection without an account in its path. Its query must name the account.
    if (!r.path.startsWith(`/${op.scope}s/{${root}}`) && !(r.method === 'GET' && r.path === '/zones' && r.query?.['account.id'] === '{account_id}')) return `the path is not under {${root}}`;
    if (r.method === 'POST' && r.readBecause.length < 20) return 'a POST must say why it is a read';
  }
  return fieldProblem(op.result.fields, 'fields');
}

/** Whether a Cloudflare permission group can only read. Used for operations and for credentials. */
export const isReadGroup = (group: string): boolean => /(?: Read| Read-Only)$/.test(group);

export type Registry = { readonly digest: string; readonly operations: readonly Operation[]; get(id: string): Operation | undefined; digestOf(id: string): string };

/** Checks, freezes and indexes operations. Extensions pass their own lists after the core list; an id is taken once. */
export function createRegistry(...lists: readonly (readonly Operation[])[]): Registry {
  const byId = new Map<string, Operation>();
  const digests = new Map<string, string>();
  for (const given of lists.flat()) {
    const op = freeze(structuredClone(given));
    const problem = operationProblem(op);
    if (problem) throw new AxalError('OPERATION_INVALID', `${op.id}: ${problem}`);
    if (byId.has(op.id)) throw new AxalError('OPERATION_INVALID', `${op.id}: registered twice`);
    byId.set(op.id, op);
    digests.set(op.id, digestOf(op));
  }
  const operations = Object.freeze([...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
  return Object.freeze({ digest: digestOf(operations.map((o) => digests.get(o.id))), operations, get: (id: string) => byId.get(id), digestOf: (id: string) => digests.get(id) ?? '' });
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
    properties[name] = p.type === 'enum' ? { type: 'string', enum: [...p.values], description: p.description }
      : p.type === 'pattern' ? { type: 'string', pattern: p.pattern, maxLength: p.maxLength, description: p.description }
        : { type: 'string', minLength: 1, maxLength: 512, description: p.description };
  }
  const required = Object.entries(properties).filter(([name]) => op.input[name]?.type !== 'enum').map(([name]) => name);
  if (op.pagination.style !== 'none') {
    properties['pageSize'] = { type: 'integer', minimum: op.pagination.minPerPage, maximum: op.pagination.maxPerPage, description: `Items to read per page. Default ${op.pagination.defaultPerPage}.` };
    properties['cursor'] = { type: 'string', minLength: 1, maxLength: 4096, description: 'nextCursor of the page before, with the same other inputs.' };
  }
  return closed(properties, required);
}

function schemaOfField(f: Field): Record<string, unknown> {
  switch (f.type) {
    case 'string': return { type: 'string', maxLength: f.max ?? MAX_TEXT };
    case 'ref': return { type: 'string', maxLength: MAX_TEXT };
    case 'integer': case 'number': case 'boolean': return { type: f.type };
    case 'strings': return { type: 'array', maxItems: f.maxItems ?? MAX_LIST, items: { type: 'string', maxLength: MAX_TEXT } };
    case 'list': return { type: 'array', maxItems: f.maxItems ?? MAX_LIST, items: itemSchema(f.fields) };
  }
}
const itemSchema = (fields: Record<string, Field>): Record<string, unknown> =>
  closed(Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, 'required' in f && f.required ? schemaOfField(f) : nullable(schemaOfField(f))])));

/** The schema of `OperationData` for one operation. Every field is present; one that the provider left out is null. */
export const outputSchemaOf = (op: Operation): Record<string, unknown> => closed({
  trust: { const: 'untrusted' }, operation: { const: op.id }, target: { type: 'string', maxLength: 40 }, environment: { enum: ['production', 'staging', 'preview', 'development'] },
  items: { type: 'array', maxItems: 1000, items: itemSchema(op.result.fields) },
  page: closed({ nextCursor: nullable({ type: 'string', maxLength: 4096 }), complete: { type: 'boolean' } }),
  coverage: { enum: ['listed', 'account'] }, flags: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 60 } }, observedAt: { type: 'string', maxLength: 30 },
});

/** Whether a value matches a schema. `compileSchema` returns the list of problems, which is never false. */
export function matcher(schema: object): (value: unknown) => boolean {
  const problems = compileSchema(schema);
  return (value) => problems(value).length === 0;
}

const compiled = new WeakMap<Operation, { input: (value: unknown) => boolean; output: (value: unknown) => boolean }>();
/** Compiling takes milliseconds, so each operation is compiled once. */
export function validatorsOf(op: Operation) {
  let known = compiled.get(op);
  if (!known) { known = { input: matcher(inputSchemaOf(op)), output: matcher(outputSchemaOf(op)) }; compiled.set(op, known); }
  return known;
}

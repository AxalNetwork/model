import { scanValue } from '../contracts.ts';
import { MAX_LIST, MAX_TEXT } from '../architecture/define.ts';
import type { ErrorCode, Field, Item, JsonValue, Operation, Target } from '../architecture/types.ts';
import { inScope, OUTSIDE, type Resolved } from './profile.ts';

const MAX_JSON = 64 * 1024;

/** Ends a call with a code from the public list. It carries no provider text. */
export class Refusal extends Error {
  readonly code: ErrorCode;
  readonly retryAfterMs: number | null;
  readonly providerCodes: number[];
  constructor(code: ErrorCode, retryAfterMs: number | null = null, providerCodes: number[] = []) { super(code); this.code = code; this.retryAfterMs = retryAfterMs; this.providerCodes = providerCodes; }
}
const refuse = (code: ErrorCode): never => { throw new Refusal(code); };

export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function parseBody(body: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { return refuse('RESPONSE_MALFORMED'); }
  return isObject(value) ? value : refuse('RESPONSE_MALFORMED');
}

/** Follows a dotted path through own properties and array positions. */
export function at(value: unknown, path: string): unknown {
  let v = value;
  for (const part of path.split('.')) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, part)) return undefined;
    v = (v as Record<string, unknown>)[part];
  }
  return v;
}

/** Characters that a person does not see, or that move text around a terminal. */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu;
/** Cloudflare's own token formats, which the shared rules do not know. */
const CREDENTIAL = /\bcf(?:k|ut|at|ast)_[A-Za-z0-9]{40}/;

type Context = { target: Target; params: Resolved['params']; flags: Set<string> };

function clean(value: string, max: number, c: Context): string {
  const visible = value.replace(UNSEEN, '\ufffd');
  if (visible !== value) c.flags.add('HIDDEN_CHARACTERS');
  if (visible.length <= max) return visible;
  c.flags.add('TRUNCATED');
  // `toWellFormed` drops half of a surrogate pair at the cut.
  return visible.slice(0, max).toWellFormed();
}

function read(f: Field, item: unknown, c: Context): JsonValue {
  if (f.type === 'ref' && f.when && at(item, f.when.from) !== f.when.equals) return null;
  const v = at(item, f.from);
  if (f.type === 'param') {
    const asked = String(c.params[f.param]);
    return v === undefined || v === null || v === asked ? asked : refuse('RESPONSE_SCOPE');
  }
  if (v === undefined || v === null) return 'required' in f && f.required ? refuse('RESPONSE_DRIFT') : null;
  switch (f.type) {
    case 'string': return typeof v === 'string' ? clean(v, f.max ?? MAX_TEXT, c) : refuse('RESPONSE_DRIFT');
    case 'boolean': return typeof v === 'boolean' ? v : refuse('RESPONSE_DRIFT');
    case 'number': return typeof v === 'number' ? v : refuse('RESPONSE_DRIFT');
    case 'json': {
      const text = JSON.stringify(v);
      return text.length <= (f.maxBytes ?? MAX_JSON) ? JSON.parse(text) as JsonValue : refuse('RESPONSE_TOO_LARGE');
    }
    case 'integer': return Number.isSafeInteger(v) ? (v as number) : refuse('RESPONSE_DRIFT');
    case 'ref': {
      if (typeof v !== 'string') return refuse('RESPONSE_DRIFT');
      if (v === '') return null;
      if (f.prefixed) {
        const asked = String(c.params['jurisdiction'] ?? 'default'), prefix = asked === 'default' ? '' : `${asked}_`;
        // Another prefix is another bucket, perhaps with the same name.
        if (!v.startsWith(prefix) || v.slice(prefix.length).includes('_')) return refuse('RESPONSE_SCOPE');
        const name = v.slice(prefix.length);
        return inScope(c.target, f.kind, f.by, name, asked) ? clean(name, MAX_TEXT, c) : refuse('RESPONSE_SCOPE');
      }
      const place = f.jurisdictionFrom === undefined ? undefined : at(item, f.jurisdictionFrom) ?? 'default';
      if (inScope(c.target, f.kind, f.by, v, typeof place === 'string' ? place : undefined)) return clean(v, MAX_TEXT, c);
      c.flags.add('OUTSIDE_REFERENCE');
      return OUTSIDE;
    }
    case 'strings': case 'list': {
      if (!Array.isArray(v)) return refuse('RESPONSE_DRIFT');
      const max = f.maxItems ?? MAX_LIST;
      if (v.length > max) c.flags.add('TRUNCATED');
      return v.slice(0, max).map((x): JsonValue => (f.type === 'list' ? project(f.fields, x, c) : typeof x === 'string' ? clean(x, MAX_TEXT, c) : refuse('RESPONSE_DRIFT')));
    }
  }
}
const project = (fields: Record<string, Field>, item: unknown, c: Context): Item =>
  (isObject(item) ? Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, read(f, item, c)])) : refuse('RESPONSE_DRIFT'));

/**
 * The items of an answer that this target may see, with the named fields only. An item of another
 * account voids the answer, because then the provider did not answer the question that was asked.
 */
export function itemsOf(op: Operation, answer: Record<string, unknown>, { target, params }: Pick<Resolved, 'target' | 'params'>, wanted: string | null): { items: Item[]; seen: number; withheld: number; flags: Set<string> } {
  const found = at(answer, op.result.at);
  const raw = op.result.shape === 'one' ? [found] : found;
  if (!Array.isArray(raw)) return refuse('RESPONSE_DRIFT');
  const c: Context = { target, params, flags: new Set() };
  const items: Item[] = [];
  let withheld = 0;
  for (const item of raw) {
    if (!isObject(item)) return refuse('RESPONSE_DRIFT');
    if (op.result.account !== undefined && at(item, op.result.account) !== target.accountId) return refuse('RESPONSE_SCOPE');
    if (op.result.key) {
      const { from, kind, by } = op.result.key;
      const key = at(item, from);
      if (typeof key !== 'string') return refuse('RESPONSE_DRIFT');
      if (wanted !== null && key !== wanted) return refuse('RESPONSE_SCOPE');
      if (!inScope(target, kind, by, key, params['jurisdiction'] === undefined ? undefined : String(params['jurisdiction']))) { if (op.result.shape === 'one') return refuse('RESPONSE_SCOPE'); withheld += 1; continue; }
    }
    items.push(project(op.result.fields, item, c));
  }
  return { items, seen: raw.length, withheld, flags: c.flags };
}

/**
 * Refuses a credential in the data, and flags text that reads like an order. The flags are hints, not a
 * filter. Host-only records may hold a credential, since finding one there is what a check is for.
 */
export function checkContent(items: Item[], flags: Set<string>, warn: (value: unknown) => string[], host = false): string[] {
  if (scanValue(items).some((i) => i.code === 'SECRET_DETECTED') || CREDENTIAL.test(JSON.stringify(items))) { if (!host) return refuse('RESPONSE_UNSAFE'); flags.add('CREDENTIAL_IN_DATA'); }
  // A code of the host's own, so it is held to a form that cannot carry text.
  for (const flag of warn(items)) if (/^[A-Z][A-Z_]{0,39}$/.test(flag)) flags.add(flag);
  return [...flags].sort();
}

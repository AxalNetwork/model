import { createHash } from 'node:crypto';
import { AxalError } from './errors.ts';

export type Sha256Digest = `sha256:${string}`;

/** Far deeper than any record. It keeps a hostile value from exhausting the stack. */
const MAX_DEPTH = 100;

/**
 * RFC 8785 canonical JSON. Keys sort by UTF-16 code unit. Anything JSON cannot
 * represent exactly (undefined, NaN, bigint, class instances, lone surrogates) throws
 * instead of being dropped, so two different values cannot share a digest by omission.
 */
export function canonicalize(value: unknown): string {
  return write(value, '', new Set());
}

function refuse(path: string, what: string): never {
  throw new AxalError('NOT_CANONICAL', `${what} at ${path || '/'} has no canonical JSON form`);
}

function write(value: unknown, path: string, seen: Set<object>): string {
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return value.isWellFormed() ? JSON.stringify(value) : refuse(path, 'a lone surrogate');
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : refuse(path, 'a non-finite number');
  if (typeof value !== 'object') return refuse(path, `a ${typeof value}`);
  if (seen.has(value)) return refuse(path, 'a cycle');
  if (seen.size >= MAX_DEPTH) return refuse('', `nesting deeper than ${MAX_DEPTH} levels`);
  seen.add(value);
  let out: string;
  if (Array.isArray(value)) {
    // Array.from visits holes, so a sparse array is refused rather than serialised as null.
    out = `[${Array.from(value, (item, i) => write(item, `${path}/${i}`, seen)).join(',')}]`;
  } else {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return refuse(path, 'a class instance');
    const entries = value as Record<string, unknown>;
    out = `{${Object.keys(entries).sort().map((key) => {
      if (!key.isWellFormed()) return refuse(path, 'a lone surrogate key');
      return `${JSON.stringify(key)}:${write(entries[key], `${path}/${key}`, seen)}`;
    }).join(',')}}`;
  }
  seen.delete(value);
  return out;
}

export const sha256 = (data: string | Uint8Array): Sha256Digest => `sha256:${createHash('sha256').update(data).digest('hex')}`;

export const digestOf = (value: unknown): Sha256Digest => sha256(canonicalize(value));

/** Deterministic record id: the same parts always give the same id. */
export const deriveId = <P extends string>(prefix: P, ...parts: readonly unknown[]): `${P}_${string}` =>
  `${prefix}_${digestOf(parts).slice('sha256:'.length, 'sha256:'.length + 32)}`;

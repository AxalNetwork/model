/** Canonical JSON and digests. The only place in this module that hashes. */
import { createHash } from 'node:crypto';
import type { BlobId, Digest } from './contract.ts';

/** JSON with sorted keys and no whitespace. Rejects values JSON would silently drop or alter. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical_json_number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  throw new Error(`canonical_json_${typeof value}`);
}

export const sha256 = (data: string | Uint8Array): Digest => `sha256:${createHash('sha256').update(data).digest('hex')}`;
export const digestOf = (value: unknown): Digest => sha256(canonicalJson(value));

/** The id git gives a blob, recomputed so a corrupt or swapped object cannot enter a manifest. */
export function gitBlobId(content: Uint8Array): BlobId {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

const SHA = /^[0-9a-f]{40}$/;
export const isFullSha = (value: unknown): value is string => typeof value === 'string' && SHA.test(value);

/** Byte-wise order, so results do not depend on the host locale. */
export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

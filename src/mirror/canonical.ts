/** Git identities and ordering. Hashing and canonical JSON come from `#shared`. */
import { createHash } from 'node:crypto';
import type { BlobId } from './contract.ts';

/** The id git gives a blob, recomputed so a corrupt or swapped object cannot enter a manifest. */
export function gitBlobId(content: Uint8Array): BlobId {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

const SHA = /^[0-9a-f]{40}$/;
export const isFullSha = (value: unknown): value is string => typeof value === 'string' && SHA.test(value);

/** Byte-wise order, so results do not depend on the host locale. */
export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

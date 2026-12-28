import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto';
import { AxalError, canonicalize } from '../contracts.ts';

/** `seen` counts the entries of all pages so far. `last` is the digest of the page before, to notice one that repeats. */
export type PageState = { page: number; provider: string | null; seen: number; last: string | null; expiresAt: number };

/**
 * Cursors are encrypted, so they show nothing of what they continue, and bound to a context that the
 * caller gives. In any other place they do not open.
 */
export class SealedBox<T extends { expiresAt: number }> {
  readonly #enc: Buffer;
  readonly #iv: Buffer;
  constructor(key: Uint8Array, purpose = 'cursor') {
    if (key.byteLength < 32) throw new AxalError('CURSOR_KEY_INVALID', 'the cursor key needs at least 32 bytes');
    const derive = (label: string) => createHmac('sha256', key).update(`cloudflare-connector ${purpose} ${label}`).digest();
    this.#enc = derive('encryption'); this.#iv = derive('nonce');
  }
  seal(state: T, context: unknown): string {
    const aad = canonicalize(context);
    const plain = canonicalize(state);
    // The nonce comes from the content, so the same page always has the same cursor and no nonce is used for two texts.
    const iv = createHmac('sha256', this.#iv).update(aad).update('\0').update(plain).digest().subarray(0, 12);
    const cipher = createCipheriv('aes-256-gcm', this.#enc, iv).setAAD(Buffer.from(aad));
    return Buffer.concat([iv, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }
  /** Null for anything that this box did not seal for this context, or that has expired. */
  open(cursor: string, context: unknown, now: number): T | null {
    try {
      const raw = Buffer.from(cursor, 'base64url');
      if (raw.length < 29 || raw.toString('base64url') !== cursor) return null;
      const d = createDecipheriv('aes-256-gcm', this.#enc, raw.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(canonicalize(context))).setAuthTag(raw.subarray(-16));
      const state = JSON.parse(Buffer.concat([d.update(raw.subarray(12, -16)), d.final()]).toString('utf8')) as T;
      return state.expiresAt > now ? state : null;
    } catch { return null; }
  }
}

/** Cursors of provider lists, bound to one principal, grant, project, operation, target and input. */
export class CursorBox extends SealedBox<PageState> {}

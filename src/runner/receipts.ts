/** Signed, hash-chained receipts in a file that the writer of a patch has no path to. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { AxalError, canonicalize, digestOf, type Issue, type Sha256Digest } from '#shared';

export interface Signer { keyId: string; sign(digest: Sha256Digest): string }
/** Resolves a key id to its public key, or null when the key is unknown or revoked. Session 04 owns the real registry. */
export type KeyResolver = (keyId: string) => KeyObject | null;

export function newSigner(keyId: string): { signer: Signer; publicKey: KeyObject; exportPrivate(): string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { signer: signerFrom(keyId, privateKey), publicKey, exportPrivate: () => privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
export const signerFrom = (keyId: string, key: KeyObject | string): Signer => {
  const k = typeof key === 'string' ? createPrivateKey(key) : key;
  return { keyId, sign: (digest) => sign(null, Buffer.from(digest), k).toString('base64') };
};
export const publicKeyFrom = (pem: string): KeyObject => createPublicKey(pem);

export interface Signed<T> { body: T; digest: Sha256Digest; keyId: string; signature: string }
export function signBody<T>(body: T, signer: Signer): Signed<T> {
  const digest = digestOf(body);
  return { body, digest, keyId: signer.keyId, signature: signer.sign(digest) };
}
/** A digest shows that content did not change. Only the signature shows which runner wrote it. */
export function signatureIssue(signed: Signed<unknown>, keys: KeyResolver): Issue | null {
  const bad = (code: string, message: string): Issue => ({ code, message, path: '' });
  let actual: Sha256Digest;
  try { actual = digestOf(signed.body); } catch { return bad('RECEIPT_TAMPERED', 'the body has no canonical form'); }
  if (actual !== signed.digest) return bad('RECEIPT_TAMPERED', 'the body does not match its digest');
  const key = keys(signed.keyId);
  if (!key) return bad('RECEIPT_UNTRUSTED', 'the signing key is unknown or revoked');
  return verify(null, Buffer.from(signed.digest), key, Buffer.from(signed.signature, 'base64')) ? null : bad('RECEIPT_FORGED', 'the signature is not from the named runner');
}

interface Entry { sequence: number; previous: Sha256Digest | null; payload: unknown }
export interface LogHead { sequence: number; digest: Sha256Digest | null }

export class ReceiptLog {
  readonly path: string;
  readonly #signer: Signer;
  #head: LogHead = { sequence: 0, digest: null };
  constructor(path: string, signer: Signer, keys: KeyResolver) {
    this.path = path;
    this.#signer = signer;
    if (!existsSync(path)) { writeFileSync(path, '', { flag: 'wx', mode: 0o600 }); chmodSync(path, 0o600); }
    const { issues, head } = verifyLog(readFileSync(path, 'utf8'), keys);
    if (issues.length) throw new AxalError(issues[0]!.code, 'the receipt log is damaged; nothing is appended to it', { issues });
    this.#head = head;
  }
  append(payload: unknown): Signed<Entry> {
    const entry = signBody<Entry>({ sequence: this.#head.sequence + 1, previous: this.#head.digest, payload }, this.#signer);
    appendFileSync(this.path, `${canonicalize(entry)}\n`);
    this.#head = { sequence: entry.body.sequence, digest: entry.digest };
    return entry;
  }
  get head(): LogHead { return this.#head; }
}

/** Give the head you recorded elsewhere. Without it, removed final lines cannot be noticed. */
export function verifyLog(text: string, keys: KeyResolver, expected?: LogHead): { issues: Issue[]; head: LogHead } {
  const issues: Issue[] = [];
  let head: LogHead = { sequence: 0, digest: null };
  const lines = text.split('\n');
  if (lines.pop() !== '') issues.push({ code: 'LOG_TRUNCATED', message: 'the last line is incomplete', path: '' });
  for (const [i, line] of lines.entries()) {
    const path = `/${i + 1}`;
    let e: Signed<Entry>;
    try { e = JSON.parse(line) as Signed<Entry>; } catch { issues.push({ code: 'RECEIPT_TAMPERED', message: 'not JSON', path }); break; }
    const bad = signatureIssue(e, keys);
    if (bad) issues.push({ ...bad, path });
    if (e.body.sequence !== head.sequence + 1 || e.body.previous !== head.digest) issues.push({ code: 'CHAIN_BROKEN', message: 'an entry was removed, added or moved', path });
    head = { sequence: e.body.sequence, digest: e.digest };
  }
  if (expected && (expected.sequence !== head.sequence || expected.digest !== head.digest)) issues.push({ code: 'LOG_TRUNCATED', message: 'the log does not end at the recorded head', path: '' });
  return { issues, head };
}

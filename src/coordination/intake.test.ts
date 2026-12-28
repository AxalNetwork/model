import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { AxalError, digestOf, ManualClock, openDatabase, scanValue, sha256, toUtc } from '#shared';
import { PROJECT, T0, T2 } from '#test-support/records';
import { sealIntake, sealMessage, signIntake, verifyIntake, type IntakeKey, type SignedIntake } from './index.ts';

const rejects = (code: string) => (e: unknown): boolean => e instanceof AxalError && e.code === code;
/** A synthetic Ed25519 key from a fixed seed, so that every signature here is the same in every run. */
const keyOf = (seed: number): KeyObject => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
const [sender, stranger] = [keyOf(7), keyOf(8)];
const BODY = '{"synthetic":true}';
// With these nonces the signature of `sender` over `fields()` contains `sk-` in a place where the scan sees a key.
const LOOKS_LIKE_A_KEY = [402_421, 990_862, 996_704, 1_155_254];
// Split, so that the scan of this repository does not find it.
const fakeKey = `s${'k'}-ant-${'Synthetic0'.repeat(9)}`.slice(0, 86);

const fields = (nonce: number, over: Partial<SignedIntake> = {}) => ({ project: PROJECT, keyId: 'engineer-1', nonce: String(nonce).padStart(32, '0'), issuedAt: T0, bodyDigest: sha256(BODY), ...over });
/** What somebody can send who does not use `sealIntake`: any signature, and a correct digest. */
const raw = (nonce: number, signature: string, over: Partial<SignedIntake> = {}): object => {
  const draft = { schemaVersion: '1.0.0', kind: 'SignedIntake', ...fields(nonce, over), signature };
  return { ...draft, digest: digestOf(draft) };
};
function receiver() {
  const clock = new ManualClock(T0);
  const db = openDatabase(':memory:', { clock });
  const entry = (over: Partial<IntakeKey> = {}): IntakeKey => ({ project: PROJECT, publicKey: createPublicKey(sender), revokedAt: null, ...over });
  const keys: Record<string, IntakeKey> = { 'engineer-1': entry(), 'engineer-2': entry({ project: 'other-project' }), 'engineer-3': entry({ revokedAt: T0 }) };
  return { clock, keys, check: (header: unknown, body = BODY): SignedIntake => verifyIntake(header, body, { db, clock, project: PROJECT, key: (id) => keys[id] }) };
}

test('a real signature that looks like a key by chance is accepted once', () => {
  const r = receiver();
  for (const nonce of LOOKS_LIKE_A_KEY) {
    const header = sealIntake(fields(nonce), sender);
    assert.deepEqual(scanValue(header).map((i) => [i.code, i.path]), [['SECRET_DETECTED', '/signature']], 'the case is still the one that failed');
    assert.equal(r.check(header).digest, header.digest);
    assert.throws(() => r.check(header), rejects('NONCE_REUSED'));
  }
});

test('such a signature is refused when nobody proves it', () => {
  const nonce = LOOKS_LIKE_A_KEY[0]!;
  const unsigned = { schemaVersion: '1.0.0', kind: 'SignedIntake' as const, ...fields(nonce) };
  const signature = signIntake(unsigned, sender);
  assert.throws(() => sealMessage('SignedIntake', { ...fields(nonce), signature }), rejects('SECRET_DETECTED'));
  const r = receiver();
  const unproven: [string, object][] = [
    ['another nonce', raw(nonce + 1, signature)],
    ['an unknown key', raw(nonce, signature, { keyId: 'engineer-9' })],
    ['another body digest', raw(nonce, signature, { bodyDigest: sha256('other') })],
  ];
  for (const [name, header] of unproven) assert.throws(() => r.check(header), rejects('SECRET_DETECTED'), name);
  r.keys['engineer-1'] = { ...r.keys['engineer-1']!, publicKey: createPublicKey(stranger) };
  assert.throws(() => r.check(raw(nonce, signature)), rejects('SECRET_DETECTED'), 'the key of somebody else');
});

test('a credential is refused in the signature and in every other field', () => {
  const r = receiver();
  assert.equal(fakeKey.length, 86);
  assert.throws(() => r.check(raw(1, fakeKey)), rejects('SECRET_DETECTED'));
  assert.throws(() => sealMessage('SignedIntake', { ...fields(1), signature: fakeKey }), rejects('SECRET_DETECTED'));
  // A signature over the other fields is real here. That excuses the signature only.
  const keyId = `s${'k'}-ant-${'synthetic0'.repeat(3)}`;
  r.keys[keyId] = r.keys['engineer-1']!;
  assert.throws(() => sealIntake(fields(1, { keyId }), sender), rejects('SECRET_DETECTED'));
  const body = { schemaVersion: '1.0.0', kind: 'SignedIntake' as const, ...fields(1, { keyId }) };
  assert.throws(() => r.check(raw(1, signIntake(body, sender), { keyId })), rejects('SECRET_DETECTED'));
});

test('a second spelling of the same signature is refused', () => {
  const r = receiver();
  const { signature } = sealIntake(fields(1), sender);
  const last = signature.at(-1)!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = signature.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1]!;
  assert.deepEqual(Buffer.from(twin, 'base64url'), Buffer.from(signature, 'base64url'), 'the same 64 bytes');
  assert.throws(() => r.check(raw(1, twin)), rejects('SIGNATURE_INVALID'));
  assert.equal(r.check(raw(1, signature)).nonce, fields(1).nonce);
});

test('a signature that looks like a key opens no other check', () => {
  const [first, second, third, fourth] = LOOKS_LIKE_A_KEY as [number, number, number, number];
  const r = receiver();
  const header = sealIntake(fields(first), sender);
  assert.throws(() => r.check(header, `${BODY} `), rejects('DIGEST_MISMATCH'));
  r.keys['engineer-1']!.revokedAt = T0;
  assert.throws(() => r.check(sealIntake(fields(second), sender)), rejects('KEY_UNKNOWN'), 'a revoked key');
  r.keys['engineer-1'] = { ...r.keys['engineer-1']!, revokedAt: null, project: 'other-project' };
  assert.throws(() => r.check(sealIntake(fields(third), sender)), rejects('NAMESPACE_DENIED'), 'the key of another project');
  r.keys['engineer-1'] = { ...r.keys['engineer-1']!, project: PROJECT };
  assert.throws(() => verifyIntake(header, BODY, { db: openDatabase(':memory:', { clock: r.clock }), clock: r.clock, project: 'other-project', key: (id) => r.keys[id] }), rejects('PROJECT_MISMATCH'));
  r.clock.advance(5 * 60_000 + 1);
  assert.throws(() => r.check(sealIntake(fields(fourth), sender)), rejects('EXPIRED'));
});

test('ordinary headers: unknown, revoked and foreign keys, a forged signature, and the time limits', () => {
  const r = receiver();
  const send = (nonce: number, over: Partial<SignedIntake> = {}, key = sender): unknown => r.check(sealIntake(fields(nonce, over), key));
  assert.throws(() => send(1, { keyId: 'engineer-9' }), rejects('KEY_UNKNOWN'));
  assert.throws(() => send(2, { keyId: 'engineer-3' }), rejects('KEY_UNKNOWN'));
  assert.throws(() => send(3, { keyId: 'engineer-2' }), rejects('NAMESPACE_DENIED'));
  assert.throws(() => send(4, {}, stranger), rejects('SIGNATURE_INVALID'));
  assert.throws(() => r.check({ ...sealIntake(fields(5), sender), issuedAt: T2 }), rejects('DIGEST_MISMATCH'));
  assert.throws(() => send(6, { issuedAt: T2 }), rejects('EXPIRED'), 'from the future');
  const early = sealIntake(fields(7), sender);
  r.check(early);
  r.clock.advance(5 * 60_000);
  assert.throws(() => r.check(early), rejects('NONCE_REUSED'), 'the last moment that it is fresh');
  r.clock.advance(1);
  assert.throws(() => r.check(early), rejects('EXPIRED'));
  send(8, { issuedAt: toUtc(r.clock.nowMs()) });
});

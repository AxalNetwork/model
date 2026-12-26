import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, test } from 'node:test';
import { contentExclusion } from '../admission.ts';
import { classifier } from '../classify.ts';
import { buildManifest } from '../manifest.ts';
import { GenerationStore } from '../generations.ts';
import { ManualClock, digestOf } from '#shared';
import { Upstream } from './helpers.ts';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const ups: Upstream[] = [];
after(() => ups.forEach((u) => u.remove()));
const armour = (label: string, body: string): string => `-----BEGIN ${label}-----\n${body.match(/.{1,70}/g)!.join('\n')}\n-----END ${label}-----\n`;

test('M1a an unencrypted OpenSSH private key is withheld', () => {
  // The fixed header of every unencrypted OpenSSH key (cipher none, kdf none), then arbitrary key bytes.
  const str = (s: string | Buffer): Buffer => { const b = Buffer.from(s); const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
  const secret = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 73 + 41) % 251));
  const head = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), Buffer.from([0, 0, 0, 1])]);
  const key = armour('OPENSSH PRIVATE KEY', Buffer.concat([head, str(secret.subarray(0, 51)), str(secret)]).toString('base64'));
  assert.equal(contentExclusion(Buffer.from(`# notes\n${key}`))?.code, 'secret-content');
});
test('M1b an Ed25519 PKCS#8 private key is withheld', () => {
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  assert.equal(contentExclusion(Buffer.from(pem))?.code, 'secret-content');
});
test('M1c a private key inside JSON is withheld', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  assert.equal(contentExclusion(Buffer.from(JSON.stringify({ private_key: pem })))?.code, 'secret-content');
});
test('M1 control: an RSA PEM is withheld', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  assert.equal(contentExclusion(Buffer.from(pem))?.code, 'secret-content');
});
test('M2 a file named like an Object.prototype member is not admitted', async () => {
  const up = new Upstream({ 'src/constructor': 'text\n', 'a.ts': 'export {};\n' }); ups.push(up);
  const git = up.mirror(); git.init(); const commit = git.fetchBranch(up.dir, 'main', null);
  const { manifest } = await buildManifest({ git, policy: up.policy(), commit });
  assert.equal(manifest.entries.find((e) => e.path === 'src/constructor')?.exclusion?.code, 'not-allowlisted');
});
test('M3 a subtree holding a path the manifest refused is refused', async () => {
  const up = new Upstream({ 'src/a.ts': 'export {};\n', 'src/customers.docx': 'x', 'src/dump.sqlite3': 'x' }); ups.push(up);
  const git = up.mirror(); git.init(); const commit = git.fetchBranch(up.dir, 'main', null);
  const { manifest } = await buildManifest({ git, policy: up.policy(), commit });
  const c = classifier(manifest);
  assert.equal(c({ type: 'path', id: 'src/customers.docx' }), null);
  assert.equal(c({ type: 'path', id: 'src/' }), null);
});
test('M4 every artifact is synced before CURRENT moves', async () => {
  const up = new Upstream(); ups.push(up);
  const store = new GenerationStore(`${up.root}/gen`, new ManualClock('2026-01-01T00:00:00.000Z'));
  const synced: string[] = []; const real = fs.fsyncSync;
  fs.fsyncSync = (fd) => { synced.push(fs.readlinkSync(`/proc/self/fd/${fd}`).split('/').at(-1)!); real(fd); }; syncBuiltinESMExports();
  try { await store.publish('fixture/repo', 'a'.repeat(40), async (dir) => { fs.writeFileSync(`${dir}/graph.db`, 'x'); return [{ name: 'graph.db', commit: 'a'.repeat(40), contentDigest: digestOf('x') }]; }); }
  finally { fs.fsyncSync = real; syncBuiltinESMExports(); }
  assert.ok(synced.includes('graph.db'), `synced only ${synced.join(', ')}`);
});
test('M1d a mention of a key marker is not a key, and hostile input stays fast', () => {
  const marker = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  assert.equal(contentExclusion(Buffer.from(`const pem = '${marker}' + body;\n`)), null);
  const started = process.hrtime.bigint();
  for (const text of [`${marker}${'abc: '.repeat(100_000)}`, marker.repeat(20_000)]) assert.equal(contentExclusion(Buffer.from(text)), null);
  assert.ok(Number(process.hrtime.bigint() - started) < 5e9);
});

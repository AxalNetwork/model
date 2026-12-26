import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import net from 'node:net';
import { test } from 'node:test';
import { scanText } from '#shared';

test('tests cannot reach the network from this process', async () => {
  await assert.rejects(fetch('https://example.com'), /NETWORK_DISABLED/);
  assert.throws(() => net.connect(443, '127.0.0.1'), /NETWORK_DISABLED/);
  assert.throws(() => net.createServer().listen(0), /NETWORK_DISABLED/);
  assert.throws(() => dns.lookup('example.com'), /NETWORK_DISABLED/);
});

test('the public-data scan finds secrets and private links, and passes ordinary text', () => {
  const samples = [`xoxb-${'1'.repeat(12)}`, `https://docs.google.com/document/d/${'a'.repeat(30)}/edit`, `postgres:${'//'}u:pppp@host/db`, `/Users/${'someone'}/file`, `-----BEGIN ${'PRIVATE KEY'}-----`];
  for (const sample of samples) assert.equal(scanText(sample).length, 1, sample.slice(0, 12));
  for (const fine of ['See https://github.com/AxalNetwork/StudioOS', 'sha256:' + 'a'.repeat(64), 'Titles only: Axal VC — StudioOS', '/home/user/model', 'Bearer tokens stay out']) assert.deepEqual(scanText(fine), [], fine);
});

test('no pattern becomes slow on hostile text of the largest size', () => {
  const size = 256 * 1024;
  // Each part starts a pattern again and again without ever completing it.
  for (const part of ['a.', 'a-', 'eyJ-', `eyJ${'a'.repeat(10)}.`, 'docs.google.com/', `docs.google.com/${'a'.repeat(19)}.`, 'Bearer ', 'ghp_', 'sk-', '-----BEGIN ', '://a:', 'a://a', '/home/user/']) {
    const text = part.repeat(size / part.length);
    const at = performance.now();
    scanText(text);
    const ms = performance.now() - at;
    assert.ok(ms < 2000, `${part}: ${Math.round(ms)} ms`);
  }
});

test('a secret is found inside longer text', () => {
  const jwt = ['eyJ' + 'a'.repeat(20), 'eyJ' + 'b'.repeat(20), 'c'.repeat(20)].join('.');
  const url = ['postgresql+a-very-long-driver-name-for-one-scheme:', '', 'user:pass@db.example'].join('/');
  for (const sample of [`token-${jwt}`, url, `x${url}`]) assert.equal(scanText(sample).length, 1, sample.slice(0, 12));
});

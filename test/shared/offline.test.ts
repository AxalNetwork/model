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

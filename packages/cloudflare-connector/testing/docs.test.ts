import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { attest } from '../../../security/index.ts';
import { PROJECT, REPOSITORY, signerOf } from '../../../security/testing.ts';
import { openProject } from '../examples/host.ts';
import { unsupported } from '../index.ts';
import { render, REFERENCE } from '../tools/docs.ts';
import { EXTRACT, type Extract } from '../tools/openapi.ts';
import { json } from './mock-cloudflare.ts';
import { ConnectorWorld, targetOf, profileOf } from './world.ts';

const base = new URL('../', import.meta.url);

test('the operation reference is current', () => {
  const text = render(JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract);
  assert.equal(readFileSync(REFERENCE, 'utf8'), text, 'run node packages/cloudflare-connector/tools/docs.ts');
  assert.ok(unsupported.every((u) => text.includes(u.what)));
});

test('links between the pages lead somewhere', () => {
  for (const page of ['README.md', ...readdirSync(new URL('docs/', base)).map((f) => `docs/${f}`)]) {
    const text = readFileSync(new URL(page, base), 'utf8');
    for (const [, link = ''] of text.matchAll(/\]\(((?!https?:)[^)]+)\)/g)) {
      const [file = '', anchor] = link.split('#');
      const url = file === '' ? new URL(page, base) : new URL(file, new URL(page, base));
      assert.ok(existsSync(url), `${page}: ${link}`);
      if (anchor) assert.ok([...readFileSync(url, 'utf8').matchAll(/^#+ (.+)$/gm)].some((m) => String(m[1]).toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-') === anchor), `${page}: ${link}`);
    }
  }
});

test('the example host reads through the HTTP transport, here with a fake fetch', async () => {
  const w = new ConnectorWorld();
  const { grant, profile } = w.connect();
  const urls: string[] = [];
  const host = {
    engine: w.security.engine, grant, repository: REPOSITORY, runId: 'example', sign: (digest: string) => attest(signerOf(grant.granteeId), { purpose: 'request', project: PROJECT, digest }, w.clock),
    profiles: [profile], project: 'project-a', credentials: w.credentials, cursorKey: new Uint8Array(32), clock: w.clock,
    fetch: async (url: string) => { urls.push(url); const r = json({ success: true, errors: [], result: [{ name: 'api', config: { dimensions: 3, metric: 'cosine' } }] }); return new Response(Buffer.from(r.body)); },
  };
  const a = await openProject(host).invoke('vectorize.list', { target: 'main' });
  assert.ok(a.ok && a.data.items[0]?.['name'] === 'api');
  assert.deepEqual(urls, [`https://api.cloudflare.com/client/v4/accounts/${w.alpha.id}/vectorize/v2/indexes`]);
  assert.throws(() => openProject({ ...host, profiles: [profile, profileOf('project-b', [targetOf(w.alpha, 'x', 'alpha-read', ['api'])])] }), { code: 'PROFILE_INVALID' });
});

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { attest } from '../../../security/index.ts';
import { PROJECT, REPOSITORY, signerOf } from '../../../security/testing.ts';
import { openProject } from '../examples/host.ts';
import { INTERFACE_VERSION, unsupported } from '../index.ts';
import { CHECKLIST, checklist, MATRIX, matrix, render, REFERENCE, RESULTS, type Results } from '../tools/docs.ts';
import { EXTRACT, type Extract } from '../tools/openapi.ts';
import { json } from './mock-cloudflare.ts';
import { ownerKeys, signedManifest } from './credentials.ts';
import { ConnectorWorld, hostRegistry, registry, targetOf, profileOf } from './world.ts';

const base = new URL('../', import.meta.url);

test('the operation reference is current', () => {
  const text = render(JSON.parse(readFileSync(EXTRACT, 'utf8')) as Extract);
  assert.equal(readFileSync(REFERENCE, 'utf8'), text, 'run node packages/cloudflare-connector/tools/docs.ts');
  assert.ok(unsupported.every((u) => text.includes(u.what)));
});

test('the checklist is current, has every operation, and counts only a result for the same operation', () => {
  const recorded = JSON.parse(readFileSync(RESULTS, 'utf8')) as Results;
  assert.deepEqual(recorded.results, [], 'no live read has been approved so far');
  assert.equal(readFileSync(CHECKLIST, 'utf8'), checklist(recorded), 'run node packages/cloudflare-connector/tools/docs.ts');
  for (const o of [...registry.operations, ...hostRegistry.operations]) assert.ok(checklist(recorded).includes(`\n## ${o.id}\n`), o.id);
  const result = { operation: 'workers.list', operationDigest: registry.digestOf('workers.list'), observedOn: '2026-12-26', connectorCommit: 'x', outcome: 'passed' as const, evidence: 'synthetic', approval: 'synthetic', operator: 'operator-1', validator: 'operator-2' };
  assert.match(checklist({ ...recorded, results: [result] }), /\*\*1 of \d+ operations are qualified/);
  assert.match(checklist({ ...recorded, results: [{ ...result, operationDigest: 'sha256:0' }] }), /\*\*0 of [^]*outdated: the operation has changed/);
  // A pass that one person alone reports, or that nobody approved, is no pass.
  for (const change of [{ validator: null }, { validator: 'operator-1' }, { approval: '' }]) assert.match(checklist({ ...recorded, results: [{ ...result, ...change }] }), /\*\*0 of [^]*no independent validation/);
  assert.throws(() => checklist({ ...recorded, results: [{ ...result, operation: 'workers.write' }] }));
});

test('the matrix has all 56 operations with the permission, resource and approval that is missing', () => {
  const recorded = JSON.parse(readFileSync(RESULTS, 'utf8')) as Results, text = matrix(recorded);
  assert.equal(readFileSync(MATRIX, 'utf8'), text, 'run node packages/cloudflare-connector/tools/docs.ts');
  assert.match(text, /56 operations, 41 for clients and 15 for trusted host code/);
  assert.match(text, /\*\*0 passed, 0 failed, 56 not qualified\.\*\*/);
  for (const o of [...registry.operations, ...hostRegistry.operations]) {
    const row = text.split('\n').filter((l) => l.startsWith(`| [${o.id}](`));
    assert.equal(row.length, 1, o.id);
    assert.ok(o.permission.anyOf.every((g) => row[0]?.includes(`"${g}"`)) && row[0]?.includes(o.capability) && row[0].includes('| not qualified |'), o.id);
    assert.equal(row[0]?.includes('signed approval'), o.approval === 'exact', o.id);
  }
});

test('the operator guide belongs to this version', () => {
  const guide = readFileSync(new URL('docs/operator-guide.md', base), 'utf8');
  assert.ok(guide.includes(`Version ${INTERFACE_VERSION}`), 'review the guide for the new version');
  for (const page of ['docs/packaging.md', 'docs/architecture.md']) assert.ok(readFileSync(new URL(page, base), 'utf8').includes(INTERFACE_VERSION), page);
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

test('the example host verifies its credential and reads through the HTTP transport, here with a fake fetch', async () => {
  const w = new ConnectorWorld();
  const { grant, profile } = w.connect();
  const urls: string[] = [], dir = mkdtempSync(join(tmpdir(), 'connector-'));
  const signed = signedManifest(w, 'alpha-read');
  const host = {
    engine: w.security.engine, grant, repository: REPOSITORY, runId: 'example', sign: (digest: string) => attest(signerOf(grant.granteeId), { purpose: 'request', project: PROJECT, digest }, w.clock),
    profiles: [profile], project: 'project-a', manifests: [signed], owners: ownerKeys, store: { read: async () => 'synthetic-secret-value-0001' }, statePath: join(dir, 'state.db'), quotaPath: join(dir, 'quota.db'), maxRequests: 100, maxChecks: 20, money: null, cursorKey: new Uint8Array(32), clock: w.clock,
    fetch: async (url: string) => { urls.push(url); const r = json({ success: true, errors: [], result: url.endsWith('/verify') ? { id: signed.manifest.tokenId, status: 'active' } : [{ name: 'api', config: { dimensions: 3, metric: 'cosine' } }] }); return new Response(Buffer.from(r.body)); },
  };
  try {
    const { connector, credentials, quota, close } = await openProject(host);
    const a = await connector.invoke('vectorize.list', { target: 'main' });
    assert.ok(a.ok && a.data.items[0]?.['name'] === 'api');
    const account = `https://api.cloudflare.com/client/v4/accounts/${w.alpha.id}`;
    assert.deepEqual(urls, [`${account}/tokens/verify`, `${account}/vectorize/v2/indexes`]);
    assert.deepEqual(quota.report().map((q) => [q.answered, q.remaining]).sort(), [[1, 19], [1, 99]], 'the check and the read each count, under separate limits');
    credentials.revoke('alpha-read');
    const b = await connector.invoke('vectorize.list', { target: 'main' });
    assert.deepEqual([b.ok || b.code, urls.length], ['CREDENTIAL_UNAVAILABLE', 2]);
    close();
    // Another process of the same host knows about the revocation.
    await assert.rejects(openProject(host), { code: 'MANIFEST_INVALID' });
    await assert.rejects(openProject({ ...host, profiles: [profile, profileOf('project-b', [targetOf(w.alpha, 'x', 'alpha-read', ['api'])])] }), { code: 'PROFILE_INVALID' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

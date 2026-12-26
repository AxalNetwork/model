import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DriveAccessError, GoogleReader, walkApproved, type DriveFile, type FetchLike } from '../drive.ts';
import { diffInventory, takeInventory } from '../inventory.ts';
import { classify, scoreReliability } from '../classify.ts';
import { AS_OF, EXCLUDED, observe, ROOT } from './synthetic.ts';

const FOLDER = 'application/vnd.google-apps.folder';
const file = (id: string, over: Partial<DriveFile> = {}): DriveFile => ({ id, name: 'n', mimeType: 'text/markdown', headRevisionId: 'h1', ...over });
const tree = (t: Record<string, DriveFile[]>) => { const opened: string[] = []; return { opened, listFolder: async (id: string) => { opened.push(id); return t[id] ?? []; }, ancestors: async () => [] as string[] }; };
const scope = { approvedFolders: [ROOT], excludedFolders: [EXCLUDED] };

test('the walk stays inside approved folders, survives a loop and never follows a shortcut', async () => {
  const r = tree({
    [ROOT]: [file('SYNTHETIC-doc-a'), file('SYNTHETIC-sub', { mimeType: FOLDER }), file(EXCLUDED, { mimeType: FOLDER }), file('SYNTHETIC-link', { mimeType: 'application/vnd.google-apps.shortcut' })],
    'SYNTHETIC-sub': [file('SYNTHETIC-doc-b'), file(ROOT, { mimeType: FOLDER })], [EXCLUDED]: [file('SYNTHETIC-payroll')],
  });
  const seen = await walkApproved(r, scope, AS_OF);
  assert.deepEqual(r.opened, [ROOT, 'SYNTHETIC-sub']);
  assert.deepEqual(seen.map((o) => o.locator).sort(), ['drive:SYNTHETIC-doc-a', 'drive:SYNTHETIC-doc-b', 'drive:SYNTHETIC-link']);
  assert.equal(seen.find((o) => o.locator.endsWith('link'))!.isShortcut, true);
  assert.deepEqual(seen.find((o) => o.locator.endsWith('doc-b'))!.parents, ['SYNTHETIC-sub', ROOT]);
});

test('an approved folder inside an excluded one stops the walk before anything is listed', async () => {
  const above: Record<string, string[]> = { [ROOT]: ['SYNTHETIC-middle'], 'SYNTHETIC-middle': [EXCLUDED, ROOT] };
  const g = new GoogleReader(() => 't', async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify({ parents: above[/files\/([\w-]+)\?/.exec(url)?.[1] ?? ''] }), arrayBuffer: async () => new ArrayBuffer(0) }));
  await assert.rejects(walkApproved(g, scope, AS_OF), /inside an excluded folder/);
});

const respond = (status: number, body: unknown): FetchLike => async () => ({ ok: status < 300, status, text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) });

test('a refused read is reported, and partial listings are not accepted', async () => {
  await assert.rejects(new GoogleReader(() => 't', respond(403, {})).listFolder(ROOT), DriveAccessError);
  await assert.rejects(new GoogleReader(() => 't', respond(200, { files: [], incompleteSearch: true })).listFolder(ROOT), /incomplete/);
  await assert.rejects(new GoogleReader(() => 't', respond(200, { files: [], nextPageToken: 'x' })).listFolder(ROOT), /repeated/);
  await assert.rejects(new GoogleReader(() => 't', respond(200, {})).listFolder("x' or '1'='1"), /bad folder id/);
});

test('requests are GET, refuse redirects and go to allowed hosts only', async () => {
  const calls: { url: string; init: { method: string; redirect: string } }[] = [];
  const r = new GoogleReader(() => 't', async (url, init) => { calls.push({ url, init }); return respond(200, { files: [] })(url, init); });
  await r.listFolder(ROOT);
  assert.deepEqual([calls[0]!.init.method, calls[0]!.init.redirect, new URL(calls[0]!.url).hostname], ['GET', 'error', 'www.googleapis.com']);
  await assert.rejects(r.json(new URL('https://example.com/')), /allowlist/);
  await assert.rejects(r.json(new URL('http://www.googleapis.com/')), /allowlist/);
});

test('inventory diffs name added, edited, moved and removed files, and refuse a tampered capture', () => {
  const a = takeInventory([observe(1), observe(2), observe(3), observe(4)], AS_OF);
  const b = takeInventory([observe(1), observe(2, { contentDigest: 'sha256:changed' }), observe(3, { parents: [ROOT] }), observe(5)], AS_OF);
  assert.deepEqual(diffInventory(a, b).map((c) => `${c.locator.at(-6)}${c.change}`), ['2edited', '3moved', '4removed', '5added']);
  assert.deepEqual(diffInventory(a, a), []);
  assert.throws(() => diffInventory(a, { ...b, files: b.files.slice(1) }), /digest/);
  assert.throws(() => takeInventory([observe(1), observe(1)], AS_OF), /twice/);
});

test('class comes from the locator, and unverified or failed provenance caps the score', () => {
  assert.equal(classify('https://developers.cloudflare.com/d1'), 'official_docs');
  assert.equal(classify('https://developers.cloudflare.com.example.net/d1'), 'unknown');
  const base = { sourceClass: 'standard' as const, asOf: AS_OF, observedAt: AS_OF };
  assert.equal(scoreReliability({ ...base, provenance: 'verified' }).score, 90);
  assert.equal(scoreReliability({ ...base, provenance: 'unverified' }).score, 40);
  assert.equal(scoreReliability({ ...base, provenance: 'failed' }).score, 0);
});

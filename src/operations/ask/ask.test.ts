import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ManualClock, sha256 } from '#shared';
import type { RightsDecision } from '../../intake/index.ts';
import { EvidenceStore, type Reader } from '../../retrieval/index.ts';
import { askStudio, fromForm } from './ask.ts';
import { createExample } from './example.ts';
import { Host, readConfig } from './host.ts';

const clock = new ManualClock('2026-12-27T12:00:00.000Z'), HIDDEN = 'documentation/private-notes.md', SEEN = 'documentation/upload-limits.md';
let root = '', path = '', host: Host;
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'axal-ask-unit-'));
  path = await createExample(join(root, 'example'), { clock });
  // The host may also see a second project, and holds research whose id looks like the path of the hidden file.
  const access = join(root, 'example', 'access.json'), a = JSON.parse(readFileSync(access, 'utf8')) as { reader: Reader; decisions: RightsDecision[] };
  a.reader.scopes.push('second-project');
  writeFileSync(access, JSON.stringify(a));
  const store = new EvidenceStore(join(root, 'example', 'index.sqlite')), text = 'The cinnamon telescope budget is forty units per quarter.';
  const chunk = (id: string) => ({ id: sha256(id), ord: 0, text, digest: sha256(text), heading: [], locator: { kind: 'lines' as const, start: 1, end: 1 } });
  const extra = a.decisions.map((d) => ({ ...d, id: `extra-${d.use}`, sourceKey: 'extra', revision: 'r1' }));
  store.putDecisions(extra);
  const source = (sourceId: string, scope: string) => ({ rightsKey: 'extra', sourceId, lane: 'research' as const, scope, revision: 'r1', contentDigest: sha256(text), title: sourceId, reliability: 90, observedAt: '2026-12-27T11:00:00.000Z', chunks: [chunk(sourceId)] });
  store.putSources([source(HIDDEN, 'example-engineering')], { purpose: a.reader.purpose, now: '2026-12-27T12:00:00.000Z', ledger: [] });
  store.putSources([source('second-notes', 'second-project')], { purpose: a.reader.purpose, now: '2026-12-27T12:00:00.000Z', ledger: [] });
  store.close();
  host = new Host(readConfig(path), clock);
});
after(() => { host.close(); rmSync(root, { recursive: true, force: true }); });

test('research with the id of a hidden file does not make the file visible', () => {
  const f = host.filter();
  assert.equal(host.store.usableRevision(HIDDEN, f), 'r1');
  assert.deepEqual([host.visible(HIDDEN, f), host.visible(SEEN, f), host.visible('documentation/never.md', f)], [false, true, false]);
});

test('a reader of two projects gets only the project of the configuration', async () => {
  assert.deepEqual(host.filter().reader.scopes, ['example-engineering']);
  const a = await askStudio('What is the cinnamon telescope budget?', readConfig(path), { clock });
  assert.equal(a.claims.length, 1);
  assert.equal(JSON.stringify(a).includes('second-notes'), false);
});

test('an open point that names a hidden file is left out, and a claim without a place is not one', () => {
  const place = { kind: 'source' as const, path: SEEN, startLine: 1, endLine: 1, commit: host.config.commit, blob: host.entry(SEEN)!.blob };
  const claim = (text: string, places = [place]) => ({ text, kind: 'source_fact' as const, evidenceState: 'observed' as const, places });
  const made = (claims: ReturnType<typeof claim>[]) => fromForm(host, 'x', { claims, unresolved: [{ what: `(${HIDDEN}) was not followed`, count: 1 }, { what: `${SEEN} was not followed`, count: 1 }], limitations: [], reasons: [], observedAt: null }, host.filter(), false).body;
  const body = made([claim('kept'), claim(`names ${HIDDEN}:3`), claim('without a place', [])]);
  assert.deepEqual([body.claims.map((c) => c.text), body.unresolved.map((u) => u.what)], [['kept'], [`${SEEN} was not followed`]]);
  assert.throws(() => made([claim('other bytes', [{ ...place, blob: 'e'.repeat(40) }])]), /SNAPSHOT_MISMATCH/);
});

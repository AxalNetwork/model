import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { schemaImpact } from '../../graph/index.ts';
import { Workbench, clock, manifestOf } from '../../graph/test/helpers.ts';
import { blobsOf, conventions } from './test/helpers.ts';
import { buildCapabilities, compareCapabilities, type CapabilitySelector, type Persona } from './capabilities.ts';
import { readCapability, type EvidenceQuery } from './capability-adapter.ts';

const selection = { id: 'founder-evidence', persona: 'founder', task: 'Validate recorded evidence', method: 'GET', path: '/api/projects/a/evidence', intent: 'read', evidence: 'goal-snapshot' } as const;
const tree = {
  'cloudflare-worker/src/index.ts': `
import { Hono } from 'hono';
import { findEvidence } from './services/evidence.ts';
export const app = new Hono();
app.get('/api/projects/:uid/evidence', async c => {
  const user = c.get('user');
  if (!user) return c.json({ code: 'sign_in' }, 401);
  const project = c.req.param('uid');
  const membership = await c.env.DB.prepare('SELECT * FROM project_members WHERE project_id = ? AND user_id = ?').bind(project, user.id).first();
  if (!membership || membership.user_id !== user.id) return c.json({ code: 'denied' }, 403);
  const row = await findEvidence(c.env.DB, membership.project_id);
  return c.json({ row }, 200);
});
`,
  'cloudflare-worker/src/services/evidence.ts': `
export async function findEvidence(db, project) {
  return db.prepare('SELECT project_id, state FROM evidence WHERE project_id = ?').bind(project).first();
}
`,
  'cloudflare-worker/sql/migrations/001_initial.sql': `
CREATE TABLE project_members (project_id TEXT, user_id TEXT, PRIMARY KEY(project_id, user_id));
CREATE TABLE evidence (project_id TEXT PRIMARY KEY, state TEXT);
`,
  'frontend/src/api.ts': `export const getEvidence = () => fetch('/api/projects/a/evidence');`,
  'frontend/src/Validate.jsx': `import { getEvidence } from './api'; export function Validate() { return <button onClick={getEvidence}>Read</button>; }`,
  'cloudflare-worker/test/evidence.test.ts': `
import { app } from '../src/index';
test('the evidence shape', async () => {
  const result = await app.request('/api/projects/a/evidence', { method: 'GET' });
  assert.equal(result.status, 200);
});
test('refuses another member', async () => {
  const result = await app.request('/api/projects/a/evidence', { method: 'GET' });
  assert.equal(result.status, 403);
});
`,
  'wrangler.toml': `name = "studio-fixture"\nmain = "cloudflare-worker/src/index.ts"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "studio"\ndatabase_id = "synthetic"\n`,
};
const databases = [{ database: 'studio', bindings: [{ config: 'wrangler.toml', name: 'DB', sources: 'cloudflare-worker/src/' }], migrations: 'cloudflare-worker/sql/migrations', baseline: null, statedIn: 'wrangler.toml' }];

async function snapshot(bench: Workbench, source = tree, spec: CapabilitySelector = selection) {
  const { graph } = await bench.build(source, { conventions });
  return buildCapabilities([spec], { graph, source: blobsOf(source), clock, databases });
}

test('replays the existing graph chain and records source-backed layers without granting access', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const a = await snapshot(bench);
  const b = await snapshot(bench);
  assert.deepEqual(a, b);
  const one = a.capabilities[0]!;
  assert.equal(one.route?.path, '/api/projects/:uid/evidence');
  assert.ok(one.links.some(link => link.step === 'action' && link.ref.path.endsWith('Validate.jsx')));
  assert.ok(one.links.some(link => link.step === 'statement' && link.ref.path.endsWith('services/evidence.ts')));
  assert.ok(one.links.some(link => link.step === 'guard'));
  assert.ok(one.links.some(link => link.step === 'test' && link.sends === 'refusal'));
  assert.ok(one.links.every(link => link.ref.commit === a.commit && /^[a-f0-9]{40}$/.test(link.ref.blob)));
  assert.equal(a.coverage.founder.selected, 1);
});

test('route, guard, D1 and write drift produce deterministic review-only proposals', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const first = await snapshot(bench);
  const changes = [
    ['route', { ...tree, 'cloudflare-worker/src/index.ts': tree['cloudflare-worker/src/index.ts'].replace('/:uid/evidence', '/:uid/renamed') }],
    ['authorization', { ...tree, 'cloudflare-worker/src/index.ts': tree['cloudflare-worker/src/index.ts'].replace(' || membership.user_id !== user.id', '') }],
    ['schema', { ...tree, 'cloudflare-worker/sql/migrations/002_rename.sql': 'ALTER TABLE evidence RENAME COLUMN state TO observed_state;' }],
    ['data', { ...tree, 'cloudflare-worker/src/services/evidence.ts': tree['cloudflare-worker/src/services/evidence.ts'].replace('FROM evidence ', 'FROM archive_evidence ') }],
    ['effects', { ...tree, 'cloudflare-worker/src/services/evidence.ts': tree['cloudflare-worker/src/services/evidence.ts'].replace('SELECT project_id, state FROM evidence', "UPDATE evidence SET state = 'seen'") }],
  ] as const;
  for (const [layer, changed] of changes) {
    const next = await snapshot(bench, changed);
    const diff = compareCapabilities(first, next);
    assert.deepEqual(diff, compareCapabilities(first, next));
    assert.equal(diff.proposal?.state, 'draft');
    assert.ok(diff.changes[0]?.layers.includes(layer), layer);
    if (layer === 'effects') {
      assert.equal(next.capabilities[0]?.readiness, 'blocked');
      assert.ok(next.capabilities[0]?.blockers.includes('side-effect'));
    }
  }
});

test('missing route and persona boundaries are visible and never call an adapter', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const missing = await snapshot(bench, { ...tree, 'cloudflare-worker/src/index.ts': 'export const app = new Hono();' });
  assert.equal(missing.capabilities[0]?.readiness, 'blocked');
  assert.equal(missing.coverage.founder.routed, 0);
  let reads = 0;
  const host = { permitted: async () => true, read: async () => { reads++; return {}; } };
  const query = { version: 'axal.venture-evidence/1', snapshot: missing.digest, id: selection.id, actor: 'syn-founder', role: 'founder', tenant: 'syn-a', project: 'syn-project', grant: 'syn-grant' };
  assert.deepEqual(await readCapability(missing, query, host), { state: 'unknown', reason: 'incomplete-chain' });
  for (const role of ['administrator', 'engineering', 'advisor']) {
    assert.deepEqual(await readCapability(missing, { ...query, role }, host), { state: 'denied' });
  }
  assert.equal(reads, 0);
});

test('synthetic adapter responses are exact, caller-bound, read-only and revocable for every persona', async (t) => {
  const cases: { persona: Persona; kind: CapabilitySelector['evidence']; state: string; observations?: object[] }[] = JSON.parse(
    readFileSync(new URL('../../../fixtures/workflows/venture/evidence-responses.json', import.meta.url), 'utf8'));
  const bench = new Workbench();
  t.after(() => bench.remove());
  for (const { persona, kind, state, observations } of cases) {
    const report = await snapshot(bench, tree, { ...selection, persona, evidence: kind });
    const capability = report.capabilities[0]!;
    assert.equal(capability.readiness, 'synthetic-read', JSON.stringify([capability.blockers, capability.unresolved]));
    const statement = capability.links.find(one => one.step === 'statement' && one.ref.path.endsWith('services/evidence.ts'))!;
    const query: EvidenceQuery = { version: 'axal.venture-evidence/1', snapshot: report.digest, id: selection.id,
      actor: 'syn-owner', role: persona, tenant: 'syn-tenant', project: 'syn-project', grant: 'syn-grant' };
    const envelope = { version: query.version, request: digestOf(query) };
    const payload = observations?.map(one => ({ ...one, source: statement.id }));
    const response = { ...envelope, state, ...(payload ? { kind, observations: payload } : {}) };
    let allowed = true, reads = 0;
    const host = { permitted: async (q: Readonly<EvidenceQuery>) => allowed && q.tenant === query.tenant && q.project === query.project &&
      q.actor === query.actor && q.grant === query.grant,
    read: async () => { reads++; return response; } };
    const actual = await readCapability(report, query, host);
    assert.deepEqual(actual, state === 'present' ? { state, kind, observations: payload, snapshot: report.digest } :
      state === 'unknown' ? { state, reason: 'source-unavailable' } : { state });
    assert.deepEqual(await readCapability(report, { ...query, snapshot: digestOf('older') }, host), { state: 'unknown', reason: 'stale-snapshot' });
    assert.deepEqual(await readCapability(report, { ...query, tenant: 'syn-other' }, host), { state: 'denied' });
    assert.deepEqual(await readCapability(report, { ...query, project: 'syn-other' }, host), { state: 'denied' });
    assert.deepEqual(await readCapability(report, { ...query, version: 'axal.venture-evidence/2' }, host), { state: 'denied' });
    assert.equal(reads, 1);
    assert.deepEqual(await readCapability(report, query, { ...host, read: async () => ({ ...response, privateText: 'synthetic' }) }), { state: 'error' });
    assert.deepEqual(await readCapability(report, query, { ...host, read: async () => ({ ...envelope, state: 'error' }) }), { state: 'error' });
    assert.deepEqual(await readCapability(report, query, { ...host, read: async () => ({ ...response, request: digestOf({ ...query, actor: 'syn-other' }) }) }), { state: 'denied' });
    if (payload) assert.deepEqual(await readCapability(report, query, { ...host,
      read: async () => ({ ...response, observations: [{ ...payload[0], source: 'invented' }] }) }), { state: 'error' });
    assert.deepEqual(await readCapability(report, query, { ...host, read: async () => { allowed = false; return response; } }), { state: 'denied' });
  }
});

test('a configured database requires a cited binding, even when it is the only rule', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const withoutBinding = { ...tree, 'wrangler.toml': tree['wrangler.toml'].replace('binding = "DB"', 'binding = "UNUSED"') };
  const report = await snapshot(bench, withoutBinding);
  assert.notEqual(report.capabilities[0]?.answers.database, 'shown');
  assert.equal(report.capabilities[0]?.readiness, 'blocked');
  assert.ok(report.capabilities[0]?.unresolved.some(gap => gap.stage === 'database'));
});

test('joins a real schema impact report by exact pin and route, retaining both source citations', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const changed = { ...tree, 'cloudflare-worker/sql/migrations/002_rename.sql': 'ALTER TABLE evidence RENAME COLUMN state TO observed_state;' };
  const makeSide = async (input: typeof tree) => ({
    graph: (await bench.build(input, { conventions })).graph, source: blobsOf(input), manifest: manifestOf(input),
  });
  const a = await makeSide(tree), b = await makeSide(changed);
  const [before, after, impact] = await Promise.all([
    buildCapabilities([selection], { ...a, clock, databases }),
    buildCapabilities([selection], { ...b, clock, databases }),
    schemaImpact(a, b, { rules: databases }),
  ]);
  assert.throws(() => compareCapabilities(after, before, impact), { code: 'CAPABILITY_SOURCE_MIXED' });
  const report = compareCapabilities(before, after, impact);
  assert.ok(report.schemaReview?.links.some(one => one.class === 'definite' && one.database === 'studio' &&
    one.consumer.path.endsWith('services/evidence.ts') && one.definition?.path.endsWith('002_rename.sql') &&
    one.definition.commit === after.commit && one.capability === selection.id));
  assert.deepEqual(report.proposal?.capabilities, [selection.id]);
});

test('keeps an indexed route visible when its source is missing, without synthesizing claims', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const { graph } = await bench.build(tree, { conventions });
  const { 'cloudflare-worker/src/index.ts': _missing, ...rest } = tree;
  const report = await buildCapabilities([selection], { graph, clock, databases, source: blobsOf(rest) });
  const capability = report.capabilities[0]!;
  assert.ok(capability.route);
  assert.equal(capability.trace, null);
  assert.equal(capability.readiness, 'blocked');
  assert.equal(capability.answers.authorization, 'not-shown');
  assert.ok(capability.unresolved.some(one => one.reason.includes('missing')));
});

test('same-name tables on other bindings do not cause a schema drift claim', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const other = 'cloudflare-worker/sql/archive';
  const base = { ...tree, 'wrangler.toml': tree['wrangler.toml'] + '\n[[d1_databases]]\nbinding = "ARCHIVE"\n',
    [`${other}/001.sql`]: 'CREATE TABLE evidence (project_id TEXT PRIMARY KEY, private_state TEXT);' };
  const changed = { ...base, [`${other}/002.sql`]: 'ALTER TABLE evidence RENAME COLUMN private_state TO other_state;' };
  const scoped = [...databases, { ...databases[0]!, database: 'archive', migrations: other,
    bindings: [{ ...databases[0]!.bindings[0]!, name: 'ARCHIVE' }] }];
  const inventory = async (input: typeof base) => {
    const { graph } = await bench.build(input, { conventions: { ...conventions, migrations: [...conventions.migrations, other] } });
    return buildCapabilities([selection], { graph, source: blobsOf(input), clock, databases: scoped });
  };
  const before = await inventory(base), after = await inventory(changed);
  const hits = after.capabilities[0]!.schemas;
  assert.ok(hits.some(one => one.database === 'studio' && one.table === 'evidence'));
  assert.ok(hits.every(one => one.definitions.every(ref => !ref.path.startsWith(other))));
  assert.ok(!compareCapabilities(before, after).changes.some(one => one.layers.includes('schema')));
});

test('a read with only candidate test evidence never reaches the adapter', async (t) => {
  const bench = new Workbench();
  t.after(() => bench.remove());
  const withoutRefusal = { ...tree, 'cloudflare-worker/test/evidence.test.ts': tree['cloudflare-worker/test/evidence.test.ts'].replace('result.status, 403', 'result.status, 200') };
  const report = await snapshot(bench, withoutRefusal);
  assert.deepEqual(report.capabilities[0]?.blockers, ['incomplete-chain']);
  let reads = 0;
  const host = { permitted: async () => true, read: async () => { reads++; return {}; } };
  const query = { version: 'axal.venture-evidence/1', snapshot: report.digest, id: selection.id,
    actor: 'syn-founder', role: 'founder', tenant: 'syn-a', project: 'syn-project', grant: 'syn-grant' };
  assert.deepEqual(await readCapability(report, query, host), { state: 'unknown', reason: 'incomplete-chain' });
  assert.equal(reads, 0);
});

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Graph, renderSchemaImpact, schemaImpact, type DatabaseRule, type SchemaImpact } from '../../../graph/index.ts';
import { manifestOf, Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { boundaryReader } from '../index.ts';
import { blobsOf, conventions, readTree, startWorker, STUDIO } from './helpers.ts';

const bench = new Workbench();
after(() => bench.remove());

const STUDIO_TREE = readTree(STUDIO);
const RULE: DatabaseRule = { database: 'studio', migrations: 'cloudflare-worker/sql/migrations', baseline: null, statedIn: 'fixture', bindings: [{ config: 'wrangler.toml', name: 'DB', sources: 'cloudflare-worker/src/' }] };
const RENAME = 'ALTER TABLE agents RENAME COLUMN sponsor_user_id TO sponsor_member_id;';
const PATH = 'cloudflare-worker/sql/migrations/004_sponsor.sql';
const SERVICE = 'cloudflare-worker/src/services/agents.ts';
const base = await bench.build(STUDIO_TREE, { cache: 'studio', conventions });

async function impact(change: Tree, reader = true): Promise<SchemaImpact> {
  const tree = { ...STUDIO_TREE, ...change };
  const { graph } = await bench.build(tree, { cache: 'studio', previous: base.path, conventions });
  return schemaImpact({ graph: base.graph, manifest: manifestOf(STUDIO_TREE), source: blobsOf(STUDIO_TREE) }, { graph, manifest: manifestOf(tree), source: blobsOf(tree) }, { rules: [RULE], ...(reader ? { boundaries: boundaryReader(graph as Graph, blobsOf(tree)) } : {}) });
}

test('a renamed sponsor column is a definite break of the query, and the report names the sponsor check that rests on it', async () => {
  const report = await impact({ [PATH]: `${RENAME}\n` });
  const query = report.findings.find((item) => item.class === 'definite' && item.consumer.symbol === `${SERVICE}#proposalByUid`)!;
  assert.ok(query, JSON.stringify(report.findings.map((item) => item.what)));
  assert.equal(query.definition!.path, PATH);
  assert.equal(STUDIO_TREE[SERVICE]!.slice(query.consumer.ref.startByte, query.consumer.ref.endByte), 'sponsor_user_id');
  assert.deepEqual(query.routes.map((route) => `${route.method} ${route.path}`), ['POST /api/agents/queue/:proposal/decide']);
  assert.ok(query.routes[0]!.frontend.length > 0, 'the page that asks for it is named');
  assert.ok(query.decides.some((item) => /403/.test(item.guard) && item.basis.includes('sponsor')), JSON.stringify(query.decides));
  assert.ok(report.advice.some((item) => item.kind === 'tenant-scope' && item.findings.includes(query.id)));
  assert.match(renderSchemaImpact(report), /It decides who is let in/);
  assert.equal(report.combinations.find((item) => item.worker === 'candidate' && item.schema === 'candidate')!.verdict, 'breaks');
});

test('the Worker does what the report says: it works on the old schema and fails on the new one', async () => {
  const worker = await startWorker();
  const send = (session: string) => worker.send('/api/agents/queue/proposal-1/decide', { decision: 'approve', kind: 'approve' }, session);
  assert.equal((await send('stranger')).status, 403, 'the sponsor check refuses another person');
  const before = worker.rows();
  worker.db.run(RENAME);
  await assert.rejects(async () => { const answer = await send('founder'); if (answer.status >= 500) throw new Error(`no such column (${answer.status})`); }, /sponsor_user_id|no such column/);
  assert.equal(worker.rows(), before, 'nothing was written');
});

test('the same rename with the query changed is no definite break of the new Worker, and both still have to be released in steps', async () => {
  const report = await impact({ [PATH]: `${RENAME}\n`, [SERVICE]: STUDIO_TREE[SERVICE]!.replace('a.sponsor_user_id', 'a.sponsor_member_id AS sponsor_user_id') });
  const verdict = Object.fromEntries(report.combinations.map((item) => [`${item.worker}/${item.schema}`, item.definite]));
  assert.deepEqual([verdict['candidate/candidate'], verdict['base/candidate']! > 0, verdict['candidate/base']! > 0], [0, true, true]);
  assert.match(report.sequence[0]!, /Both mixed Worker and schema combinations break/);
  assert.match(report.sequence[0]!, /restore on a disposable copy before scheduling a release/);
});

test('a column added beside the old one breaks nothing, and without a guard reader the report says so', async () => {
  const report = await impact({ [PATH]: 'ALTER TABLE agents ADD COLUMN sponsor_member_id INTEGER;\n' }, false);
  assert.equal(report.counts.definite + report.counts.probable, 0);
  assert.ok(report.gaps.some((gap) => gap.code === 'guards-not-read'));
});

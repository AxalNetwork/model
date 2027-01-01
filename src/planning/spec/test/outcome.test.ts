import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { gitBlobId } from '../../../mirror/index.ts';
import { buildCapabilities, type CapabilitySelector } from '../../../workflows/map/index.ts';
import { planOutcome, type OutcomeOptions, type Reproduction, type RoleOutcome } from '../index.ts';
import { AS_OF, backlogOf, openWorld, readTree } from '../replay.ts';

const PERSONAS = ['founder', 'investor', 'advisor', 'operating-partner'] as const;
const SURFACES = ['funding', 'deck', 'mandate', 'diligence', 'advice', 'operations'];
const ROUTER = 'cloudflare-worker/src/routes/goals.ts';
const SERVICE = 'cloudflare-worker/src/services/goal-data.ts';
const testPath = (surface: string) => `cloudflare-worker/test/goal-${surface}.test.ts`;
const INDEX = 'cloudflare-worker/src/index.ts';
const tree = readTree();
tree[INDEX] += "\nimport goals from './routes/goals'; app.route('/api/goals', goals);";
tree[ROUTER] = [
  "import { Hono } from 'hono'; import { load } from '../services/goal-data'; import { requireAuth } from '../auth';",
  'const r = new Hono();',
  ...SURFACES.map((name) => `r.get('/${name}', async (c) => { await requireAuth(c); return c.json(await load(c.env.DB)); });`),
  'export default r;',
].join('\n');
tree[SERVICE] = "export async function load(db) { return db.prepare('SELECT id FROM deals').first(); }";
for (const name of SURFACES) tree[testPath(name)] = [
  "import app from '../src/index';",
  `test('${name}', async () => { const r = await app.request('/api/goals/${name}', { method: 'GET' }); assert.equal(r.status, 200); });`,
].join('\n');
const world = await openWorld(tree);
after(() => world.close());
const content = new Map(Object.values(tree).map((text) => [gitBlobId(Buffer.from(text)), Buffer.from(text)]));
const selection = SURFACES.flatMap((name): CapabilitySelector[] => PERSONAS.map((persona) => ({
  id: `${persona}-${name}`, persona, task: `Review ${name}`, method: 'GET', path: `/api/goals/${name}`, intent: 'read', evidence: 'decision-packet',
})));
const capabilities = await buildCapabilities(selection, { graph: world.graph, clock: new ManualClock(AS_OF),
  source: { async readBlobs(ids, receive) { for (const id of ids) receive(id, content.get(id)!); } } });
const testRef = (capability: string) => {
  const path = testPath(capability.split('-').at(-1)!);
  return { ...world.facts.file(path)!.ref, endLine: tree[path]!.split('\n').length, endByte: Buffer.byteLength(tree[path]!) };
};
const cases: { expected: ReturnType<typeof planOutcome>['cause']; items: [RoleOutcome['observations'][number]['probe'], string][]; verified?: true }[] = [
  { expected: 'missing-data', items: [['inputs', 'missing']] },
  { expected: 'retrieval-failure', items: [['retrieval', 'stale']] },
  { expected: 'model-error', items: [['model', 'unavailable']] },
  { expected: 'policy-refusal', items: [['policy', 'expected-refusal']] },
  { expected: 'verified-product-defect', items: [['product', 'contract-failed']], verified: true },
  { expected: 'ux-deficiency', items: [['experience', 'blocked-after-valid-response'], ['product', 'contract-passed'], ['policy', 'allowed']] },
  { expected: 'unknown', items: [['inputs', 'missing'], ['retrieval', 'unsupported']] },
  { expected: 'unknown', items: [['product', 'contract-failed']] },
  { expected: 'model-error', items: [['model', 'deadline']] },
  { expected: 'policy-uncertain', items: [['policy', 'unexplained-refusal']] },
];
const observations = (group: typeof cases[number], testId: number) => group.items.map(([probe, result]) => ({
  probe, result, evidence: digestOf([testId, probe, result]),
})) as RoleOutcome['observations'];
const observed = (index: number, group: typeof cases[number]): RoleOutcome => {
  const selector = selection[index % selection.length]!;
  return { commit: world.facts.commit, capability: selector.id, persona: selector.persona,
    corpus: index % 2 ? 'aggregate' : 'synthetic', observations: observations(group, index) };
};
const opts: OutcomeOptions = { ...world, capabilities, asOf: AS_OF, backlog: backlogOf({ issues: [], pulls: [], claims: [] }) };

function signedFixture(outcome: RoleOutcome): Reproduction {
  return { commit: outcome.commit, capability: outcome.capability, routeId: capabilities.capabilities.find((one) => one.selector.id === outcome.capability)!.route!.id,
    test: testRef(outcome.capability), evidence: outcome.observations[0]!.evidence, fixture: 'synthetic', expectedCase: 'failed', negativeControl: 'passed' };
}

test('30 synthetic role outcomes score every class and keep effects disabled', () => {
  const measured: { expected: string; actual: string; naiveBug: boolean; pathAtFive: boolean; testAtFive: boolean; ms: number }[] = [];
  for (let index = 0; index < 30; index++) {
    const group = cases[index % cases.length]!;
    const outcome = observed(index, group);
    const start = performance.now();
    const result = planOutcome(outcome, { ...opts, reproduction: () => group.verified ? signedFixture(outcome) : null });
    assert.equal(result.cause, group.expected);
    assert.ok(result.components.every(({ ref }) => ref.commit === world.facts.commit));
    assert.ok(result.issue === null || (result.issue.proposal.remoteMutation === 'disabled' && result.issue.proposal.requiresHumanReview));
    if (group.verified) assert.equal(result.tests[0]?.basis, 'synthetic-reproduction');
    else assert.ok(!result.tests.some((one) => one.basis === 'synthetic-reproduction'));
    if (group.expected === 'policy-refusal' || group.expected === 'unknown') assert.equal(result.issue, null);
    measured.push({ expected: group.expected, actual: result.cause, naiveBug: outcome.observations.some((one) => one.result === 'contract-failed'),
      pathAtFive: result.components.slice(0, 5).some((one) => one.ref.path === ROUTER),
      testAtFive: result.tests.slice(0, 5).some((one) => one.ref.path === testRef(outcome.capability).path), ms: performance.now() - start });
  }
  assert.equal(measured.filter((row) => row.expected !== 'verified-product-defect' && row.actual === 'verified-product-defect').length, 0);
  assert.equal(measured.filter((row) => row.expected !== 'verified-product-defect' && row.naiveBug).length, 3);
  assert.equal(measured.filter((row) => row.pathAtFive).length, 30);
  const p95 = measured.map((one) => one.ms).sort((a, b) => a - b)[28]!;
  console.log(`# outcome corpus: 30/30 exact classes, paths@5 ${measured.filter((row) => row.pathAtFive).length}/30, tests@5 ${measured.filter((row) => row.testAtFive).length}/30, p95 ${p95.toFixed(1)} ms`);
});

test('wrong pins, roles, evidence envelopes and reproduction receipts cannot authorize a defect', () => {
  const outcome = observed(4, cases[4]!);
  const receipt = signedFixture(outcome);
  assert.equal(planOutcome(outcome, { ...opts, reproduction: () => ({ ...receipt, routeId: 'another route' }) }).cause, 'unknown');
  assert.equal(planOutcome(outcome, { ...opts, reproduction: () => ({ ...receipt, test: { ...receipt.test, blob: 'b'.repeat(40) } }) }).cause, 'unknown');
  assert.throws(() => planOutcome({ ...outcome, commit: 'a'.repeat(40) }, opts), { code: 'OUTCOME_PIN' });
  assert.throws(() => planOutcome({ ...outcome, persona: 'administrator' }, opts), { code: 'OUTCOME_INPUT' });
  assert.throws(() => planOutcome({ ...outcome, persona: PERSONAS.find((one) => one !== outcome.persona) }, opts), { code: 'OUTCOME_CAPABILITY' });
  assert.throws(() => planOutcome({ ...outcome, payload: 'untrusted text' }, opts), { code: 'OUTCOME_INPUT' });
  assert.equal(planOutcome({ ...outcome, observations: [...outcome.observations, { probe: 'policy', result: 'expected-refusal', evidence: digestOf('denied') }] },
    { ...opts, reproduction: () => receipt }).issue, null);
});

test('a repeated outcome reuses its issue, and an active claim blocks even an exact match', () => {
  const outcome = observed(4, cases[4]!);
  const proof = () => signedFixture(outcome);
  const first = planOutcome(outcome, { ...opts, reproduction: proof });
  assert.ok(first.issue);
  assert.equal(first.issue.proposal.operation, 'create');
  const title = first.issue.proposal.diff.find((entry) => entry.field === 'title')!.to;
  const backlog = backlogOf({ issues: [{ title, number: 44, labels: ['slot:S03'], facts: { plan: { key: first.issue.proposal.idempotencyKey, body: 'previous proposal' } } }],
    pulls: [], claims: [{ issue: 44, state: 'held', slot: 'S03', expired: false, at: AS_OF, ttlHours: 2 }] });
  const result = planOutcome(outcome, { ...opts, backlog, reproduction: proof });
  assert.equal(result.issue?.proposal.target, 44);
  assert.equal(result.issue?.proposal.operation, 'defer');
  assert.ok(result.issue?.proposal.blockers.some((one) => one.code === 'lease-held'));
  assert.equal(result.issue?.specification.ownership.slot, 'S03');
  assert.ok(result.issue?.specification.acceptance.length);
});

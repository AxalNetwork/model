/** The gateway and the ledger with the real policy engine of #4. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '#shared';
import { PolicyEngine, loadPolicy, parseDirectory, type CapabilityGrant, type SignedRequest } from '../../../security/index.ts';
import { classify, directoryDocument, signerOf, TASK_ID, World } from '../../../security/testing.ts';
import { budgetPort, type BudgetPort } from '../../ledger/index.ts';
import { policyAuthorizer, type Authorizer } from '../index.ts';
import { entry, gateway } from './support.ts';

const CODER = { type: 'model', id: 'coder', dataClass: 'internal_engineering' } as const;
function setup() {
  const world = new World();
  const ports: { authorizer?: Authorizer; budget?: BudgetPort } = {};
  const g = gateway({ models: [{ entry: entry('coder') }], taskId: TASK_ID, authorizer: { authorize: (use, signed) => ports.authorizer!.authorize(use, signed) } });
  const engine = new PolicyEngine({
    db: openDatabase(':memory:', { clock: world.clock }), clock: world.clock, policy: loadPolicy(), directory: parseDirectory(directoryDocument()), signer: signerOf('policy:kernel'), classify: (r) => (r.type === 'model' ? 'internal_engineering' : classify(r)), fence: world.fence, budget: budgetPort(g.ledger),
  });
  ports.authorizer = policyAuthorizer({ engine, rightsValid: () => true });
  const grant: CapabilityGrant = world.grant('agent:writer-1', { capabilities: ['inference.local'], resources: [{ type: 'model', id: 'coder' }], dataClasses: ['internal_engineering'] });
  assert.ok(engine.admitGrant(world.bundle(grant)).ok);
  const micros = g.gw.quote('coder', { inputTokensMax: 2000, maxOutputTokens: 100, wallMs: 5000 })!;
  const signed = (): SignedRequest => world.signed(grant, 'inference.local', CODER, { cost: { currency: 'USD', micros } });
  const run = (authorization: unknown) => g.gw.run(g.request({ authorization }));
  const revoke = (): void => { const r = world.revocation({ type: 'grant', id: grant.id }); assert.ok(engine.revoke(r.revocation, r.attestation).ok); };
  return { ...g, signed, run, revoke, held: () => g.ledger.account(g.task.id).reserved.costMicros };
}

test('a signed request runs once, and its hold becomes the reservation of the call', async () => {
  const s = setup();
  const authorization = s.signed();
  const r = await s.run(authorization);
  assert.equal(r.status, 'completed', JSON.stringify(r));
  assert.deepEqual(s.ledger.attempts([s.task.id]).map((a) => a.state), ['released', 'settled']);
  assert.equal((await s.run(authorization)).status, 'refused');
  assert.deepEqual([s.model('coder').calls, s.held()], [1, 0]);
});

test('a request that changed after it was signed is refused', async () => {
  const s = setup();
  const signed = s.signed();
  const r = await s.run({ ...signed, request: { ...signed.request, cost: { currency: 'USD', micros: signed.request.cost!.micros + 1 } } });
  assert.equal(r.status === 'refused' && r.code, 'NOT_AUTHORIZED');
  assert.deepEqual([s.model('coder').calls, s.held()], [0, 0]);
});

test('a grant that is revoked while the runtime starts stops the call before the model runs', async () => {
  const s = setup();
  const model = s.model('coder');
  const describe = model.describe.bind(model);
  let started = 0;
  model.describe = () => { started += 1; s.revoke(); return describe(); };
  const r = await s.run(s.signed());
  assert.equal(r.status !== 'completed' && r.code, 'NOT_AUTHORIZED');
  assert.deepEqual([started, model.calls, s.held()], [1, 0, 0]);
});

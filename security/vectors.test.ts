/** Runs fixtures/policy/v1/vectors.json. Each denial must come before any effect and before any reservation. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf } from '#shared';
import { DENIALS, type AuthorizationRequest, type CapabilityGrant, type Resource, type RevocationTarget } from './index.ts';
import { keyIdOf, TASK_ID, World } from './testing.ts';

type Op = { op: string; ms?: number; type?: RevocationTarget['type'] | 'approval'; id?: string; by?: string; fence?: number | null; micros?: number; subject?: string; expiresInMs?: number; admit?: boolean; actions?: string[] };
type Vector = { name: string; principal: string; capability: string; resource: AuthorizationRequest['resource']; grant: Partial<CapabilityGrant>; request: Partial<AuthorizationRequest>; signedBy: string; before: Op[]; expect: string };
const { vectors } = JSON.parse(readFileSync(new URL('../fixtures/policy/v1/vectors.json', import.meta.url), 'utf8')) as { vectors: Vector[] };
const PACKET = 'art_00000000000000aa';

function run(v: Vector): { code: string; effects: number; reserved: number; receipt: string } {
  const w = new World();
  const resource = { ...v.resource, id: v.resource.id === '$packet' ? PACKET : v.resource.id };
  // The grant is always one that policy permits. What the request then asks for can differ.
  const own = w.policy.capability(v.capability);
  const holds = own && own.roles.some((r) => w.engine.directory.get(v.principal)?.roles.includes(r)) && own.principals.includes(v.principal.split(':')[0] as never);
  const base: Pick<CapabilityGrant, 'capabilities' | 'dataClasses' | 'resources'> = holds ? { capabilities: [v.capability], dataClasses: own.dataClasses, resources: [{ type: resource.type, id: resource.type === 'path' ? 'cloudflare-worker/src/' : resource.id }] as Resource[] }
    : { capabilities: [v.principal === 'system:publisher-1' ? 'handoff.publish_mock' : v.principal.startsWith('agent:coordinator') ? 'handoff.prepare' : 'source.read'], dataClasses: [v.principal.startsWith('agent:coordinator') ? 'task_state' : 'public_source'] as CapabilityGrant['dataClasses'], resources: [{ type: 'path', id: 'cloudflare-worker/src/' }] as Resource[] };
  const grantOver: typeof base & Partial<CapabilityGrant> = { ...base, ...v.grant };
  if (v.name === 'capability not in the grant') grantOver.dataClasses = ['public_source'];
  const { grant, decision } = w.issue(v.principal, grantOver);
  let subjectDigest = digestOf('packet');
  let approval: AuthorizationRequest['approval'] = null;
  let approvalId = '';
  let skew = 0;
  const make = () => w.signRequest(w.request(grant, v.capability, resource, { approval, ...v.request }), v.signedBy);
  const prepared: { signed?: ReturnType<typeof make> } = {};
  for (const op of v.before) {
    switch (op.op) {
      case 'advance': w.clock.advance(op.ms ?? 0); break;
      case 'advance-after-signing': skew = op.ms ?? 0; break;
      case 'revoke': {
        const id = op.id?.startsWith('$key:') ? keyIdOf(op.id.slice(5)) : op.id ?? ({ grant: grant.id, decision: decision.id, approval: approvalId, task: TASK_ID, project: w.engine.project } as Record<string, string>)[op.type ?? ''] ?? '';
        const done = w.revoke({ type: op.type === 'approval' ? 'decision' : op.type as RevocationTarget['type'], id }, op.by);
        assert.ok(done.ok, `revocation refused: ${done.ok ? '' : done.code}`);
        break;
      }
      case 'use': prepared.signed = make(); assert.ok(w.engine.authorize(prepared.signed).allowed); break;
      case 'use-another': assert.ok(w.engine.authorize(make()).allowed); break;
      // Triggers stop an ordinary edit. An attacker with the database file can drop them, so the use-time check must hold alone.
      case 'tamper-grant': w.db.run('DROP TRIGGER security_grants_no_update'); w.db.run(`UPDATE security_grants SET bundle = replace(bundle, '"maxUses":100', '"maxUses":9999')`); break;
      case 'tamper-signature': w.db.run('DROP TRIGGER security_grants_no_update'); w.db.run(`UPDATE security_grants SET bundle = json_set(bundle, '$.attestation.signature', ?)`, ['A'.repeat(86)]); break;
      case 'fence': w.fence.current = op.fence ? { taskId: TASK_ID, actorId: 'agent:writer-2', fence: op.fence } : null; break;
      case 'budget': w.budget.remainingMicros = op.micros ?? 0; break;
      case 'budget-down': w.budget.broken = true; break;
      case 'approve': {
        const made = w.decide({ kind: 'Artifact', id: op.subject ?? PACKET, digest: subjectDigest }, { decisionType: 'publication', actions: op.actions ?? ['handoff.publish_mock'], expiresAt: w.now(op.expiresInMs ?? 3_600_000) });
        if (op.admit !== false) assert.ok(w.engine.admitDecision(made.decision, made.attestation).ok);
        approvalId = made.decision.id;
        approval = { decisionId: approvalId, subjectId: PACKET, subjectDigest };
        break;
      }
      case 'change-subject': subjectDigest = digestOf('packet, edited'); if (approval) approval = { ...(approval as NonNullable<AuthorizationRequest['approval']>), subjectDigest }; break;
      default: assert.fail(`unknown step ${op.op}`);
    }
  }
  const signed = prepared.signed ?? make();
  w.clock.advance(skew);
  const reservedBefore = w.budget.reserved.size;
  let effects = 0;
  const verdict = w.engine.authorize(signed);
  if (verdict.allowed) effects += 1;
  assert.deepEqual(w.engine.audit.problems(w.engine.directory), []);
  return { code: verdict.allowed ? 'allow' : verdict.code, effects, reserved: w.budget.reserved.size - reservedBefore, receipt: verdict.receipt.entry.digest };
}

for (const v of vectors) {
  test(`policy vector: ${v.name}`, () => {
    const result = run(v);
    assert.equal(result.code, v.expect);
    if (v.expect !== 'allow') assert.deepEqual([result.effects, result.reserved], [0, 0]);
    assert.equal(run(v).receipt, result.receipt, 'the same input gives the same receipt');
  });
}

test('vectors have unique names and use known codes', () => {
  assert.equal(new Set(vectors.map((v) => v.name)).size, vectors.length);
  for (const v of vectors) assert.ok(v.expect === 'allow' || (DENIALS as readonly string[]).includes(v.expect), v.expect);
});

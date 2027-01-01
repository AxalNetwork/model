import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import type { Artifact, Entitlement, Request } from '../../security/venture/index.ts';
import { isWorkerRequest, isWorkerResult, workerSnapshot, WORKER_VERSION, WorkerShadow,
  type AdmissionInput, type AdmissionReceipt, type MeteredDraft, type WorkerAuthorization, type WorkerHost, type WorkerRequest, type WorkerScript,
} from '../../security/venture/worker/index.ts';

const fixture = JSON.parse(readFileSync(new URL('../../fixtures/policy/venture/v1/examples.json', import.meta.url), 'utf8')) as
  { request: Request; entitlement: Entitlement; artifact: Artifact };
const REFUSED = { version: WORKER_VERSION, state: 'refused' };
const UNKNOWN = { version: WORKER_VERSION, state: 'unknown' };

/** Fake Worker/D1 port. The production-style ledger methods own admission and acknowledge the exact intent. */
function world() {
  const { request: venture, entitlement, artifact } = structuredClone(fixture);
  const clock = new ManualClock(new Date(entitlement.observedAt).toISOString());
  const request: WorkerRequest = { version: WORKER_VERSION, goalId: 'syn-goal-a', consentRevision: 'syn-consent-a',
    snapshot: { revision: 'syn-snapshot-a', digest: '' }, termsVersion: 'syn-terms-a', gateVersion: 'syn-gate-a',
    model: { id: 'syn-model-a', version: 'syn-build-a', artifactDigest: digestOf('script'), qualificationDigest: digestOf('fixture qualification') },
    budget: { maxMicros: 50, rateRevision: 'syn-rates-a' }, venture,
  };
  const authorization: WorkerAuthorization = { intentDigest: '', consent: 'current', qualification: 'current', shadow: 'enabled', killSwitch: 'clear',
    expiresAt: entitlement.expiresAt, evidence: [],
  };
  function bind(input = request) {
    authorization.evidence = [{ id: artifact.id, digest: digestOf(artifact) }];
    input.snapshot = { ...input.snapshot, digest: workerSnapshot(input.venture, input.snapshot.revision, authorization.evidence) };
    authorization.intentDigest = digestOf(input);
  }
  bind();
  const events: string[] = [], ledger = new Map<string, AdmissionReceipt>();
  function receipt(input: AdmissionInput, status: AdmissionReceipt['status'], units: number, replayed = false): AdmissionReceipt {
    return { operationId: input.operationId, digest: input.digest, status, units, replayed };
  }
  const host: WorkerHost = {
    authorization: async () => authorization,
    entitlement: async () => entitlement,
    readEvidence: async (scope, evidenceId) => {
      events.push('read');
      assert.deepEqual(scope, { tenant: entitlement.tenant, project: entitlement.project });
      assert.equal(evidenceId, artifact.id);
      return artifact;
    },
    hold: async input => {
      events.push('hold');
      assert.deepEqual([input.tenant, input.workload, input.rateRevision], [entitlement.tenant, 'venture-shadow', request.budget.rateRevision]);
      const old = ledger.get(input.operationId);
      if (old) return old.digest === input.digest ? { ...old, replayed: true } : receipt(input, 'refused', 0);
      const held = receipt(input, 'held', input.units);
      ledger.set(input.operationId, held);
      return held;
    },
    move: async (input, status, units) => {
      events.push(status);
      const old = ledger.get(input.operationId);
      const expected = status === 'attempted' ? ['held'] : status === 'released' ? ['held', 'attempted'] : ['attempted'];
      assert.ok(old && old.digest === input.digest && expected.includes(old.status));
      const row = receipt(input, status, units);
      ledger.set(input.operationId, row);
      return row;
    },
  };
  const reply = (shown: Parameters<WorkerScript['draft']>[0]): MeteredDraft => ({ intentDigest: shown.intentDigest, model: shown.model,
    usedMicros: 25, draft: { schemaVersion: '1.0.0', kind: shown.purpose, evidenceIds: [artifact.id], usedTokens: 10 } });
  const script: WorkerScript = { kind: 'scripted', draft: async shown => {
    events.push('script');
    assert.ok(Object.isFrozen(shown) && Object.isFrozen(shown.evidence) && Object.isFrozen(shown.model));
    assert.deepEqual(shown.evidence, [artifact]);
    assert.equal('tools' in shown || 'host' in shown, false, 'the script has neither app handles nor tools');
    return reply(shown);
  } };
  const start = () => new WorkerShadow({ clock, host, script });
  return { request, bind, entitlement, artifact, authorization, clock, host, script, start, events, ledger, receipt, reply };
}

test('fake Worker gets a closed, shadow-review proposal and a reproducible receipt', async () => {
  const w = world();
  assert.ok(isWorkerRequest(w.request));
  const result = await w.start().submit(w.request);
  assert.ok(isWorkerResult(result));
  assert.equal(result.state, 'proposed');
  if (result.state !== 'proposed') return assert.fail('expected a proposal');
  assert.equal(result.visibility, 'shadow-review');
  assert.equal(result.requiresHumanReview, true);
  assert.equal(result.provenance.intentDigest, digestOf(w.request));
  assert.deepEqual(result.provenance.evidenceIds, w.request.venture.evidenceIds);
  assert.doesNotMatch(JSON.stringify(result), /synthetic project|syn-person|syn-tenant|syn-grant|syn-model|usedMicros/);
  assert.deepEqual(w.events, ['read', 'hold', 'attempted', 'script', 'settled']);
  assert.equal(w.ledger.values().next().value?.units, 25);
  const replay = world();
  assert.deepEqual(await replay.start().submit(replay.request), result);
});

test('only each role’s own purpose and artifact reach the scripted Worker proposal', async () => {
  for (const [role, purpose, basis, kind] of [
    ['founder', 'founder-draft', 'project-membership', 'project-brief'],
    ['investor', 'investment-draft', 'explicit-share', 'shared-brief'],
    ['advisor', 'advisory-draft', 'active-engagement', 'engagement-note'],
    ['operating-partner', 'operations-draft', 'company-assignment', 'delivery-brief'],
    ['administrator', 'sensitive-review-draft', 'review-assignment', 'review-excerpt'],
  ] as const) {
    const w = world();
    Object.assign(w.request.venture, { role, purpose });
    Object.assign(w.entitlement, { role, purpose, basis });
    if (role === 'operating-partner') Object.assign(w.entitlement, { actorCompany: 'syn-company', assignedCompany: 'syn-company' });
    w.artifact.kind = w.entitlement.evidence[0]!.kind = kind;
    w.bind();
    assert.equal((await w.start().submit(w.request)).state, 'proposed', role);
    const otherKind = kind === 'project-brief' ? 'shared-brief' : 'project-brief';
    w.artifact.kind = w.entitlement.evidence[0]!.kind = otherKind;
    w.bind();
    w.events.length = 0;
    assert.deepEqual(await w.start().submit(w.request), REFUSED, role);
    assert.deepEqual(w.events, [], role);
  }
});

test('consent, killswitch, exact revisions, tenant and accepted evidence fail closed before product effects', async () => {
  const cases: Array<[string, (w: ReturnType<typeof world>) => void]> = [
    ['forged role', w => { w.request.venture.role = 'administrator'; w.bind(); }],
    ['confused deputy', w => { w.request.venture.tenant = 'syn-foreign'; w.bind(); }],
    ['operator identity', w => { w.request.venture.actor = 'system:operator'; w.bind(); }],
    ['engineering authority', w => { Object.assign(w.request.venture, { audience: 'engineering' }); w.bind(); }],
    ['unapproved tool', w => { Object.assign(w.request.venture, { tools: ['evidence.write'] }); w.bind(); }],
    ['invalid grant', w => { w.entitlement.revision = 'syn-wrong'; }],
    ['expired grant', w => { w.entitlement.expiresAt = w.clock.nowMs(); }],
    ['stale observation', w => { w.entitlement.observedAt -= 30_001; w.entitlement.notBefore = w.entitlement.observedAt; }],
    ['withdrawn consent', w => { Object.assign(w.authorization, { consent: 'withdrawn' }); }],
    ['revoked qualification', w => { Object.assign(w.authorization, { qualification: 'revoked' }); }],
    ['unreadable kill switch', w => { Object.assign(w.authorization, { killSwitch: 'unknown' }); }],
    ['disabled shadow', w => { Object.assign(w.authorization, { shadow: 'disabled' }); }],
    ['policy rollback', w => { w.request.gateVersion = 'syn-old'; }],
    ['changed terms', w => { w.request.termsVersion = 'syn-old'; }],
    ['changed model identity', w => { w.request.model.artifactDigest = digestOf('other'); }],
    ['raised cost cap', w => { w.request.budget.maxMicros++; }],
    ['raised token cap', w => { w.request.venture.budget.maxTokens = 513; w.bind(); }],
    ['unknown entitlement', w => { w.host.entitlement = async () => null; }],
  ];
  for (const [label, change] of cases) {
    const w = world();
    change(w);
    assert.deepEqual(await w.start().submit(w.request), REFUSED, label);
    assert.deepEqual(w.events, [], label);
  }
  const changed = world();
  changed.artifact.text += ' unexpectedly changed';
  assert.deepEqual(await changed.start().submit(changed.request), REFUSED);
  assert.deepEqual(changed.events, ['read']);
});

test('a concurrent duplicate, changed intent and replay after restart never start another draft', async () => {
  const w = world();
  const handoff = w.start();
  const results = await Promise.all([handoff.submit(w.request), handoff.submit(w.request)]);
  assert.deepEqual(results.map(value => value.state).sort(), ['proposed', 'refused']);
  assert.deepEqual(await w.start().submit(w.request), REFUSED);
  const changed = structuredClone(w.request);
  changed.goalId = 'syn-different-goal';
  w.bind(changed);
  assert.deepEqual(await w.start().submit(changed), REFUSED);
  assert.equal(w.events.filter(event => event === 'script').length, 1);
  assert.equal(w.ledger.size, 1);

  w.entitlement.tenant = w.request.venture.tenant = w.artifact.tenant = 'syn-tenant-b';
  w.bind();
  assert.equal((await handoff.submit(w.request)).state, 'proposed');
  assert.equal(w.ledger.size, 2, 'the same actor and request ID have independent operations in two tenants');
});

test('an attempted receipt is required and a grant withdrawn during admission stops the script', async () => {
  const missing = world();
  const move = missing.host.move;
  missing.host.move = async (input, status, units) => status === 'attempted' ? null : move(input, status, units);
  assert.deepEqual(await missing.start().submit(missing.request), UNKNOWN);
  assert.deepEqual(missing.events, ['read', 'hold']);

  const revoked = world();
  const held = revoked.host.hold;
  revoked.host.hold = async intent => {
    const receipt = await held(intent);
    revoked.entitlement.active = false;
    return receipt;
  };
  assert.deepEqual(await revoked.start().submit(revoked.request), REFUSED);
  assert.deepEqual(revoked.events, ['read', 'hold', 'released']);

  const late = world();
  const lateMove = late.host.move;
  late.host.move = async (input, status, units) => {
    const receipt = await lateMove(input, status, units);
    if (status === 'attempted') late.entitlement.active = false;
    return receipt;
  };
  assert.deepEqual(await late.start().submit(late.request), REFUSED);
  assert.deepEqual(late.events, ['read', 'hold', 'attempted', 'released']);
});

test('a budget refusal or capacity deferral makes no attempted transition and runs no script', async () => {
  for (const [status, result] of [['deferred', UNKNOWN], ['refused', REFUSED]] as const) {
    const w = world();
    w.host.hold = async intent => { w.events.push('hold'); return w.receipt(intent, status, 0); };
    const handoff = w.start();
    assert.deepEqual(await handoff.submit(w.request), result);
    assert.deepEqual(w.events, ['read', 'hold']);
    assert.deepEqual(await handoff.submit(w.request), REFUSED);
    assert.equal(w.ledger.size, 0);
  }
});

test('mid-flight expiry, consent withdrawal and over-budget usage are withheld and metered at actual cost', async () => {
  for (const scenario of ['expired', 'withdrawn', 'over budget', 'token overage', 'unapproved reference'] as const) {
    const w = world();
    w.entitlement.expiresAt = w.clock.nowMs() + 100;
    const script = w.script.draft;
    w.script.draft = async shown => {
      const result = await script(shown) as MeteredDraft;
      if (scenario === 'expired') w.clock.advance(100);
      if (scenario === 'withdrawn') Object.assign(w.authorization, { consent: 'withdrawn' });
      if (scenario === 'over budget') result.usedMicros = 75;
      if (scenario === 'token overage') Object.assign(result.draft as object, { usedTokens: 300 });
      if (scenario === 'unapproved reference') Object.assign(result.draft as object, { evidenceIds: ['syn-other'] });
      return result;
    };
    assert.deepEqual(await w.start().submit(w.request), REFUSED, scenario);
    assert.deepEqual(w.events, ['read', 'hold', 'attempted', 'script', 'settled']);
    assert.equal(w.ledger.values().next().value?.units, scenario === 'over budget' ? 75 : 25);
  }
});

test('outage, incomplete metering and model mismatch enter reconciliation without publishing or retry', async () => {
  for (const scenario of ['outage', 'partial', 'wrong model', 'wrong operation'] as const) {
    const w = world();
    w.script.draft = async shown => {
      w.events.push('script');
      if (scenario === 'outage') throw new Error('private upstream error');
      if (scenario === 'partial') return { draft: {} };
      if (scenario === 'wrong operation') return { ...w.reply(shown), intentDigest: digestOf('other') };
      return { ...w.reply(shown), model: { ...shown.model, version: 'syn-other' } };
    };
    const handoff = w.start();
    assert.deepEqual(await handoff.submit(w.request), UNKNOWN, scenario);
    assert.deepEqual(await handoff.submit(w.request), REFUSED);
    assert.deepEqual(w.events, ['read', 'hold', 'attempted', 'script', 'reconcile']);
    assert.equal(w.ledger.values().next().value?.status, 'reconcile');
  }
});

test('unacknowledged settlement cannot produce a proposal', async () => {
  const w = world();
  const move = w.host.move;
  w.host.move = async (input, status, units) => {
    const row = await move(input, status, units);
    return status === 'settled' ? { ...row as AdmissionReceipt, digest: digestOf('other intent') } : row;
  };
  assert.deepEqual(await w.start().submit(w.request), UNKNOWN);
  assert.deepEqual(w.events, ['read', 'hold', 'attempted', 'script', 'settled']);
});

test('cancellation and elapsed deadline stop a pending script without releasing an uncertain charge', async () => {
  const before = world();
  assert.deepEqual(await before.start().submit(before.request, AbortSignal.abort()), REFUSED);
  assert.deepEqual(before.events, []);
  const waiting = world();
  const authorityCancellation = new AbortController();
  waiting.host.authorization = async () => {
    authorityCancellation.abort();
    return new Promise(() => {});
  };
  assert.deepEqual(await waiting.start().submit(waiting.request, authorityCancellation.signal), REFUSED);
  assert.deepEqual(waiting.events, []);

  const unconfirmed = world();
  const ledgerCancellation = new AbortController();
  unconfirmed.host.hold = async () => {
    unconfirmed.events.push('hold');
    ledgerCancellation.abort();
    return new Promise(() => {});
  };
  assert.deepEqual(await unconfirmed.start().submit(unconfirmed.request, ledgerCancellation.signal), UNKNOWN);
  assert.deepEqual(unconfirmed.events, ['read', 'hold']);

  const pending = world();
  const cancellation = new AbortController();
  pending.script.draft = async shown => {
    pending.events.push('script');
    cancellation.abort();
    assert.equal(shown.signal?.aborted, true);
    return new Promise(() => {});
  };
  assert.deepEqual(await pending.start().submit(pending.request, cancellation.signal), UNKNOWN);
  assert.deepEqual(pending.events, ['read', 'hold', 'attempted', 'script', 'reconcile']);

  const late = world();
  late.script.draft = async shown => {
    late.clock.advance(late.request.venture.budget.maxDurationMs);
    return late.reply(shown);
  };
  assert.deepEqual(await late.start().submit(late.request), REFUSED);
  assert.equal(late.ledger.values().next().value?.status, 'settled');
});

test('the mock bounds end-to-end concurrency at four operations', async (t) => {
  const w = world();
  const requests = Array.from({ length: 12 }, (_, slot) => ({ ...w.request, venture: { ...w.request.venture, requestId: `syn-burst-${slot}` } }));
  const permits = new Map(requests.map(request => {
    w.bind(request);
    return [w.authorization.intentDigest, structuredClone(w.authorization)];
  }));
  const gate = Promise.withResolvers<void>();
  const fourStarted = Promise.withResolvers<void>();
  let running = 0, peak = 0;
  const handoff = new WorkerShadow({ clock: w.clock, host: {
    ...w.host, authorization: async (_scope, intent) => permits.get(intent.digest),
  }, script: { kind: 'scripted', draft: async shown => {
    running++;
    peak = Math.max(peak, running);
    if (running === 4) fourStarted.resolve();
    try { await gate.promise; return await w.script.draft(shown); }
    finally { running--; }
  } } });
  const attempts = requests.map(request => handoff.submit(request));
  await fourStarted.promise;
  gate.resolve();
  const results = await Promise.all(attempts);
  const proposed = results.filter(result => result.state === 'proposed').length;
  assert.equal(proposed, 4);
  assert.equal(peak, 4);
  assert.equal(w.ledger.size, 4);
  t.diagnostic(JSON.stringify({ submitted: results.length, proposed, peak, refusedBeforeLedger: 8 }));
});

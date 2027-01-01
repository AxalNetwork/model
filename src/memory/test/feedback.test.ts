import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf, ManualClock, nowUtc, type Review, type Sha256Digest } from '#shared';
import { actor, POLICY, PROJECT, review as makeReview } from '#test-support/records';
import { checkTrainingSet } from '../../../eval/dataset/index.ts';
import { appendRevocation, ledgerHead, type LedgerEntry } from '../../intake/index.ts';
import { EMPTY_FEEDBACK, FEEDBACK_VERSION, feedbackLink, feedbackSubject, FeedbackStore, HoldoutGuard, holdoutFile,
  type CandidateMaterial, type FeedbackEvent, type FeedbackHead, type FeedbackOptions, type Proposal } from '../index.ts';

const TIME = '2026-12-24T15:00:00.000Z', START = '2026-12-24T15:01:00.000Z', END = '2026-12-24T15:03:00.000Z', LATE = '2026-12-24T15:04:00.000Z';
const REVIEWER = 'human:curator-a', SECOND = 'human:curator-b', WRITER = 'agent:producer';
const source = { sourceKey: 'src_fixture', revision: 'r1', contentDigest: digestOf('synthetic source') };
const observed = { sourceKey: 'src_observation', revision: 'r2', contentDigest: digestOf('synthetic observation') };
const material = (s: string): CandidateMaterial => ({
  messages: [{ role: 'user', content: 'Synthetic operator exercise ' + s }, { role: 'assistant', content: s, calls: [] }], refuses: false,
});
const draft = (s: string, exposureAt = TIME, overrides: Partial<Proposal> = {}): Proposal => ({
  task: digestOf(['task', s]), goal: digestOf(['goal', s]), decisionPacket: digestOf(['packet', s]), output: digestOf(material(s)),
  cohort: digestOf('synthetic cohort'), family: digestOf(['family', s]), work: 'venture_research',
  model: digestOf('model/1'), prompt: digestOf('prompt/1'), tools: digestOf('tool/1'), policy: digestOf('policy/1'), permission: digestOf('allow'), consent: digestOf('consent'),
  featureVersion: digestOf('features/1'), featureDigest: digestOf(['features', s]), featureAt: exposureAt, exposureAt,
  selection: 'all-eligible', exposure: 'shown', position: 1, window: { startsAt: START, endsAt: END }, sources: [source], ...overrides,
});
type Common = 'version' | 'scope' | 'origin' | 'seq' | 'previous' | 'recordedAt' | 'actor' | 'reviewController';
type Input = { [K in FeedbackEvent['kind']]: Omit<Extract<FeedbackEvent, { kind: K }>, Common> }[FeedbackEvent['kind']];
const quality = (attempt: Sha256Digest, status: 'accepted' | 'rejected' | 'edited' = 'accepted'): Input => ({
  attempt, kind: 'quality', status, reason: 'review', basis: digestOf(['review evidence', status]), sources: [source], replaces: null,
});
const outcome = (attempt: Sha256Digest, status: 'beneficial' | 'adverse' | 'censored', observedAt = LATE): Input => ({
  attempt, kind: 'outcome', status, reason: status === 'censored' ? 'follow-up-ended' : 'observation',
  basis: digestOf(['observed evidence', status]), sources: [observed], observedAt, replaces: null,
});

function world(initial = ':memory:', tenant = 'tenant-a') {
  const clock = new ManualClock(TIME), scope = digestOf(tenant), proofs = new Map<Sha256Digest, Review>(), denied = new Set<Sha256Digest>();
  const controllers = new Map([[WRITER, 'product'], [REVIEWER, 'independent-a'], [SECOND, 'independent-b']]);
  let checkpoint: FeedbackHead = EMPTY_FEEDBACK, ledger: LedgerEntry[] = [], presented: LedgerEntry[] | undefined;
  let consent = true, candidates = true;
  const options: FeedbackOptions = { clock, scope, trust: {
    project: PROJECT, policyVersion: POLICY, mayUse: () => true,
    independent: (actor, writers) => !!controllers.get(actor) && writers.every((w) => !!controllers.get(w) && controllers.get(w) !== controllers.get(actor)),
    isAuthentic: (r) => proofs.has(r.digest as Sha256Digest) && !denied.has(r.digest as Sha256Digest),
  }, checkpoint: () => checkpoint, review: (d) => proofs.get(d) ?? null,
  controller: (id) => controllers.has(id) ? digestOf(controllers.get(id)!) : null,
  withdrawal: () => ({ ledger: presented ?? ledger, head: ledgerHead(ledger) }),
  permits: (s, _p, action) => s === scope && (action === 'withdraw' || consent && (action !== 'candidate' || candidates)) };
  let store = new FeedbackStore(initial, options);
  return {
    clock, options, controllers, denied, proofs, get store() { return store; },
    remote: (value: FeedbackHead) => { checkpoint = value; }, state: () => checkpoint,
    consent: (yes: boolean) => { consent = yes; }, candidate: (yes: boolean) => { candidates = yes; },
    ledger: () => ledger, present: (copy?: LedgerEntry[]) => { presented = copy; },
    reopen: (path: string, beforeOpen?: () => void) => { store.close(); beforeOpen?.(); store = new FeedbackStore(path, options); },
    revoke: (file = source.contentDigest, use: 'retrieval' | 'training' = 'retrieval') => {
      ledger = appendRevocation(ledger, { sourceKey: 'src_same_bytes', contentDigest: file, uses: [use], actor: 'operator', at: nowUtc(clock), reason: 'synthetic withdrawal' });
    },
    append(input: Input, reviewer = REVIEWER, overrides: Partial<FeedbackEvent> = {}) {
      const old = checkpoint, event = { ...input, version: FEEDBACK_VERSION, scope, origin: digestOf(['receipt', checkpoint.seq + 1]),
        seq: checkpoint.seq + 1, previous: checkpoint.digest, recordedAt: nowUtc(clock), actor: WRITER, reviewController: options.controller(reviewer), ...overrides } as FeedbackEvent;
      const r = makeReview({ authorId: event.actor, actor: actor('human', reviewer.split(':')[1]!), createdAt: nowUtc(clock),
        subject: { rel: 'subject', kind: 'Artifact', ...feedbackSubject(event) } });
      const proof = r.digest as Sha256Digest;
      proofs.set(proof, r);
      checkpoint = feedbackLink(event, proof);
      try { store.append(event, proof); } catch (error) { checkpoint = old; throw error; }
      return { event, proof };
    },
  };
}

test('quality acceptance, delayed observation, contradiction and correction remain separate at every cutoff', (t) => {
  const w = world(), id = digestOf('attempt-1');
  t.after(() => w.store.close());
  w.append({ attempt: id, kind: 'proposal', proposal: draft('operator reviewed provisional grid evidence') });
  const a = w.append(quality(id));
  assert.deepEqual(w.store.append(a.event, a.proof), w.state());
  assert.throws(() => w.append(quality(id)), /observation already exists/);
  assert.throws(() => w.append({ ...quality(id), reason: 'correction', replaces: feedbackSubject(a.event).digest } as Input), /independent/);
  w.controllers.set(SECOND, 'independent-a');
  assert.throws(() => w.append({ ...quality(id, 'rejected'), reason: 'correction', replaces: feedbackSubject(a.event).digest } as Input, SECOND), /independent/);
  w.controllers.set(SECOND, 'independent-b');
  assert.equal(w.store.lookup(id, TIME)?.quality, 'accepted');
  assert.equal(w.store.lookup(id, TIME)?.outcome, 'pending');

  w.clock.advance(Date.parse(END) - w.clock.nowMs());
  assert.equal(w.store.lookup(id, END)?.outcome, 'unknown');
  assert.throws(() => w.append(outcome(id, 'beneficial')), /observation evidence/);
  w.clock.advance(Date.parse(LATE) - w.clock.nowMs());
  const successful = w.append(outcome(id, 'beneficial'));
  assert.equal(w.store.lookup(id, END)?.outcome, 'unknown');
  assert.deepEqual([w.store.lookup(id, LATE)?.quality, w.store.lookup(id, LATE)?.outcome, w.store.lookup(id, LATE)?.delayed], ['accepted', 'beneficial', true]);
  w.controllers.set(SECOND, 'independent-a');
  assert.throws(() => w.append(outcome(id, 'adverse'), SECOND), /independent/);
  w.controllers.set(SECOND, 'independent-b');
  const disputed = w.append(outcome(id, 'adverse'), SECOND);
  assert.equal(w.store.lookup(id, LATE)?.outcome, 'disputed');
  w.clock.advance(500);
  w.append({ ...outcome(id, 'beneficial'), reason: 'correction', replaces: feedbackSubject(disputed.event).digest } as Input, REVIEWER);
  assert.equal(w.store.lookup(id, LATE)?.outcome, 'disputed');
  assert.equal(w.store.lookup(id, nowUtc(w.clock))?.outcome, 'beneficial');
  w.denied.add(successful.proof);
  assert.equal(w.store.lookup(id, LATE)?.outcome, 'adverse');
  w.revoke(observed.contentDigest);
  assert.equal(w.store.lookup(id, nowUtc(w.clock))?.outcome, 'unknown');
  assert.equal(w.store.lookup(id, nowUtc(w.clock))?.quality, 'accepted');
  assert.equal(w.store.metrics(nowUtc(w.clock)).summary, null);
  assert.throws(() => w.store.metrics(nowUtc(w.clock), 1), /cohort floor/);
});

test('missing approval, cross-scope access, revoked consent and earlier-revision labels fail closed', (t) => {
  const w = world(), other = world(':memory:', 'tenant-b'), a = digestOf('old revision'), b = digestOf('new revision');
  t.after(() => { w.store.close(); other.store.close(); });
  assert.throws(() => w.append(quality(a)), /no unique proposal/);
  const record = w.append({ attempt: a, kind: 'proposal', proposal: draft('separate revision one') });
  assert.throws(() => other.store.append(record.event, record.proof), /scope/);
  assert.throws(() => w.append({ attempt: a, kind: 'proposal', proposal: draft('separate revision two') }), /unique proposal/);
  w.append({ attempt: b, kind: 'proposal', proposal: draft('separate revision two') });
  w.append(quality(a));
  assert.equal(w.store.lookup(a, TIME)?.quality, 'accepted');
  assert.equal(w.store.lookup(b, TIME)?.quality, 'unknown');
  w.consent(false);
  assert.equal(w.store.lookup(a, TIME), null);
  assert.throws(() => w.append(quality(b)), /rights or consent/);
  w.consent(true);
  w.revoke();
  w.present([]);
  assert.throws(() => w.store.lookup(a, TIME), /behind its checkpoint/);
  w.present();
  assert.equal(w.store.lookup(a, TIME), null);
  assert.equal(w.store.lookup(b, TIME), null);
});

test('an older backup is held until withdrawn feedback is replayed, including for historical reads', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'feedback-')), live = join(dir, 'live.db'), backup = join(dir, 'backup.db');
  const w = world(live), id = digestOf('withdrawal fixture'), text = 'Synthetic transcript kept in its separate fixture';
  t.after(() => { w.store.close(); rmSync(dir, { recursive: true, force: true }); });
  w.append({ attempt: id, kind: 'proposal', proposal: draft(text) });
  w.append(quality(id));
  // Close the connection before making a standalone image.
  w.reopen(live, () => copyFileSync(live, backup));
  assert.ok(w.store.lookup(id, TIME));
  w.clock.advance(1000);
  const shut = w.append({ attempt: id, kind: 'withdrawal', reason: 'withdrawn-consent' }, SECOND);
  assert.equal(w.store.lookup(id, TIME), null);
  assert.throws(() => w.append(quality(id, 'edited')), /withdrawn/);
  w.reopen(backup);
  assert.throws(() => w.store.lookup(id, TIME), /behind its checkpoint/);
  w.store.append(shut.event, shut.proof);
  assert.equal(w.store.lookup(id, TIME), null);
  assert.ok(!readFileSync(backup).includes(text));
});

test('candidate manifests enforce temporal and family holdout and feed the existing training checker', (t) => {
  const w = world(), inventory = new Map<Sha256Digest, CandidateMaterial>();
  t.after(() => w.store.close());
  const insert = (label: string, exposure: string, over: Partial<Proposal> = {}, grade = true) => {
    const id = digestOf(['attempt', label]), plan = draft(label, exposure, over);
    inventory.set(plan.output, material(label));
    w.append({ attempt: id, kind: 'proposal', proposal: plan });
    if (grade) w.append(quality(id));
    return id;
  };
  const shared = digestOf('cross-cut family');
  insert('Review alpine payment reconciliation using blue ledger approvals', TIME);
  insert('Duplicate family early sample', TIME, { family: shared });
  const delayedGrade = insert('Accepted after the training cutoff', TIME, {}, false);
  for (let i = 0; i < 5; i++) insert(`Selected-only reimbursement evidence ${i}`, TIME, { selection: 'selected-only' }, false);
  w.clock.advance(Date.parse(START) - w.clock.nowMs());
  w.append(quality(delayedGrade));
  insert('Duplicate family later sample', START, { family: shared });
  const validation = insert('Verify coral buoy sightings from evening observer logs', START);
  for (let i = 0; i < 5; i++) insert(`Instrument comparison synthetic ${i}`, START, { featureVersion: digestOf('features/2'), featureDigest: null }, false);
  w.clock.advance(Date.parse(LATE) - w.clock.nowMs());
  w.append(outcome(validation, 'censored'));
  const envelope = w.store.candidates(LATE, START);
  assert.equal(envelope.grants, 'nothing');
  assert.deepEqual(envelope.blocked, { quality: 10, missingFeatures: 0, temporal: 1, lineage: 0, overlapping: 2 });
  assert.deepEqual(envelope.candidates.map((c) => c.split).sort(), ['training', 'validation']);
  const data = w.store.exportSet(envelope, (d) => inventory.get(d)!);
  assert.ok(data.examples.every((x) => x.author.type === 'model'));
  const result = checkTrainingSet(data, { clock: w.clock, decisions: [], revocations: [], programs: new Set(), tools: [], observed: new Set(),
    guards: [new HoldoutGuard(holdoutFile([{ id: 'hidden', keys: [], texts: ['A sealed unrelated puppet theatre inventory'] }], 'synthetic-salt'))], readable: { share: () => 0 } });
  assert.equal(result.grants, 'nothing');
  assert.ok(result.findings.some((f) => f.code === 'TRAINING_RIGHTS_MISSING'));
  assert.ok(result.findings.some((f) => f.code === 'TEACHER_RIGHTS_MISSING'));
  const observed = w.store.metrics(LATE, 5, START);
  assert.deepEqual([observed.summary?.selectedOnly, observed.summary?.observed, observed.summary?.censored, observed.featureShift?.later.missingFeatures], [5, 0, 1, 5]);
  assert.throws(() => w.store.exportSet(envelope, () => material('different approval')), /reviewed output digest/);
  w.candidate(false);
  assert.throws(() => w.store.exportSet(envelope, (d) => inventory.get(d)!), /no longer current/);
  w.candidate(true);
  w.revoke(source.contentDigest, 'training');
  assert.ok(w.store.lookup(validation, LATE));
  assert.equal(w.store.candidates(LATE, START).candidates.length, 0);
});

test('a full attempt still accepts its withdrawal and refuses additional labels', (t) => {
  const w = world(), id = digestOf('attempt at capacity');
  t.after(() => w.store.close());
  w.append({ attempt: id, kind: 'proposal', proposal: draft('A capped stream of synthetic reviews') });
  let prior = w.append(quality(id)).event;
  for (let i = 0; i < 98; i++) {
    prior = w.append({ ...quality(id), reason: 'correction', replaces: feedbackSubject(prior).digest } as Input, i % 2 === 0 ? SECOND : REVIEWER).event;
  }
  assert.throws(() => w.append(quality(id, 'rejected')), /retention limit/);
  w.append({ attempt: id, kind: 'withdrawal', reason: 'invalid-provenance' }, SECOND);
  assert.equal(w.store.lookup(id, TIME), null);
});

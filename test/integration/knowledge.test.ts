/** The code graph, memory, the policy engine and the GitHub reader together. Before, each was tested against a stand-in. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { deriveId, ManualClock, nowUtc, type Review, type SourceRef } from '#shared';
import { parsePolicy } from '../../security/index.ts';
import { keyIdOf, World } from '../../security/testing.ts';
import { diagnose, type DiagnosisInput } from '../../src/diagnosis/index.ts';
import { checkStatus, syncChecks, syncRules, syncRuns, type CheckRecord, type JobRecord, type RequiredRulesRecord, type RunRecord } from '../../src/github/read/index.ts';
import { FakeGitHub, rawCheck, rawJob, rawRun, REPO as GITHUB_REPO, rule, sha } from '../../src/github/read/test/fake.ts';
import { Workbench } from '../../src/graph/test/helpers.ts';
import { appendRevocation, type LedgerEntry, type RightsDecision } from '../../src/intake/index.ts';
import { ADMIT, ExperienceStore, lessonSubject, ReviewProofs, signedTrust, symbolDigests, type HoldoutGuard } from '../../src/memory/index.ts';
import { code, FILE, guard, KEY, lesson, NOW, reviewOf, throwsCode } from '../../src/memory/test/support.ts';
import { placesFor } from '../../src/retrieval/index.ts';

const bench = new Workbench();
after(() => { bench.remove(); });
const RELAY = 'export function deliverRelay(id: string): number {\n  return id.length;\n}\n';
const SEND = "import { deliverRelay } from './relay.ts';\n\nexport function send(): number {\n  return deliverRelay('a');\n}\n";
const SENDER = 'cloudflare-worker/src/send.ts';

test('graph, retrieval and memory: a real graph answers both, and a changed symbol ends a lesson', async () => {
  const tree = { [FILE]: RELAY, [SENDER]: SEND };
  const { graph, info } = await bench.build(tree);
  assert.deepEqual(placesFor('Where is deliverRelay() defined?', graph, info.commit).map((p) => [p.path, p.startLine]), [[FILE, 1]]);
  assert.deepEqual(placesFor('What calls deliverRelay()?', graph, info.commit).map((p) => p.path).sort(), [FILE, SENDER].sort());
  assert.throws(() => placesFor('What calls deliverRelay()?', graph, 'd'.repeat(40)), /another commit/);

  const digestIn = async (files: Record<string, string>) => {
    const built = await bench.build(files);
    return symbolDigests(built.graph, built.info.commit, (path) => files[path] ?? null)(FILE, 'deliverRelay');
  };
  const known = symbolDigests(graph, info.commit, (path) => (tree as Record<string, string>)[path] ?? null)(FILE, 'deliverRelay');
  assert.ok(known);
  assert.equal(await digestIn({ ...tree, [FILE]: `// A new first line.\n${RELAY}` }), known, 'moving the symbol changes nothing');
  assert.notEqual(await digestIn({ ...tree, [FILE]: RELAY.replace('id.length', 'id.length + 1') }), known);
  assert.equal(await digestIn({ [SENDER]: SEND }), null);
});

const PURPOSE = 'internal_engineering_research', WRITER = 'agent:writer-1', REVIEWER = 'agent:reviewer-1';
/** One host: the policy engine, the signatures and the lessons share one database. Rights are read again at every question. */
function memoryHost() {
  const w = new World({ clock: new ManualClock(NOW) });
  const x = lesson({ author: WRITER, writer: WRITER });
  const source = x.records.find((r): r is SourceRef => r.kind === 'SourceRef')!;
  const rights = {
    ledger: [] as LedgerEntry[], broken: false,
    decisions: (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => ({ id: `r-${use}`, sourceKey: KEY, revision: source.revision, use, verdict: 'allow', purpose: PURPOSE, evidence: ['synthetic'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z' })),
  };
  const open = (holdout: HoldoutGuard | null = guard()) => {
    const proofs = new ReviewProofs(w.db, w.engine);
    const trust = signedTrust({
      project: w.engine.project, policyVersion: w.policy.version, authority: w.engine, directory: w.engine.directory, proofs, clock: w.clock,
      rights: { decisions: (key) => { if (rights.broken) throw new Error('the rights store is down'); return rights.decisions.filter((d) => d.sourceKey === key); }, ledger: () => rights.ledger, purpose: PURPOSE },
    });
    return { proofs, store: new ExperienceStore(w.db, { clock: w.clock, trust, guard: holdout }) };
  };
  const first = open();
  const outcome = x.records.find((r): r is Review => r.kind === 'Review')!;
  const sign = (r: Review, by = r.actor.id) => w.sign(by, 'review', r.digest);
  const reviewBy = (id: string) => reviewOf(x.lesson, { createdAt: w.now(), actor: { type: 'agent', id, profile: null } });
  const { decision, attestation } = w.decide(lessonSubject(x.lesson), { id: deriveId('dec', 'lesson'), decisionType: 'memory_admission', actions: [ADMIT] });
  const found = (store = first.store, over: Parameters<typeof code>[0] = {}) => store.lookup({ paths: [FILE], code: code(over), ledger: () => rights.ledger }).map((f) => f.id);
  const admitted = () => {
    const review = reviewBy(REVIEWER);
    first.proofs.put(outcome, sign(outcome)); first.proofs.put(review, sign(review));
    assert.ok(w.engine.admitDecision(decision, attestation).ok);
    first.store.stage(x.lesson, x.records, []);
    assert.equal(first.store.admit(x.lesson.id, review, decision, []).state, 'verified');
    assert.deepEqual(found(), [x.lesson.id]);
  };
  return { w, x, rights, open, ...first, outcome, sign, reviewBy, decision, attestation, found, admitted };
}

test('policy engine and memory: a lesson needs a decision and signed reviews by somebody with another controller', () => {
  const h = memoryHost();
  h.store.stage(h.x.lesson, h.x.records, []);
  const admit = (by = REVIEWER) => h.store.admit(h.x.lesson.id, h.reviewBy(by), h.decision, []);
  assert.throws(() => admit(), throwsCode('NOT_AUTHENTIC'), 'nothing is signed');
  h.proofs.put(h.outcome, h.sign(h.outcome));
  assert.throws(() => h.proofs.put(h.reviewBy(REVIEWER), h.sign(h.reviewBy(REVIEWER), WRITER)), throwsCode('NOT_AUTHENTIC'), 'the author signs for the reviewer');
  h.proofs.put(h.reviewBy(REVIEWER), h.sign(h.reviewBy(REVIEWER)));
  assert.throws(() => admit(), throwsCode('NOT_AUTHENTIC'), 'the engine does not know the decision');
  assert.ok(h.w.engine.admitDecision(h.decision, h.attestation).ok);
  const sibling = 'agent:reviewer-same-controller';
  h.proofs.put(h.reviewBy(sibling), h.sign(h.reviewBy(sibling)));
  assert.throws(() => admit(sibling), throwsCode('NOT_AUTHENTIC'), 'a good signature does not make a second session independent');
  assert.equal(admit().state, 'verified');
  assert.deepEqual(h.found(), [h.x.lesson.id]);
  assert.deepEqual(h.found(h.open().store), [h.x.lesson.id], 'a restarted host reads the same signatures');
});

test('policy engine and memory: whatever ends the trust hides the lesson at the next read, also after a restart', () => {
  type Host = ReturnType<typeof memoryHost>;
  const ends: [string, (h: Host) => void][] = [
    ['the key of the reviewer is withdrawn', (h) => { assert.ok(h.w.revoke({ type: 'key', id: keyIdOf(REVIEWER) }).ok); }],
    ['the reviewer is withdrawn', (h) => { assert.ok(h.w.revoke({ type: 'principal', id: REVIEWER }).ok); }],
    ['the decision is withdrawn', (h) => { assert.ok(h.w.revoke({ type: 'decision', id: h.decision.id }).ok); }],
    ['the source has no rights decision', (h) => { h.rights.decisions = []; }],
    ['the source is withdrawn', (h) => { h.rights.ledger = appendRevocation([], { sourceKey: KEY, uses: 'all', reason: 'withdrawn', actor: 'owner', at: NOW }); }],
    ['the rights cannot be read', (h) => { h.rights.broken = true; }],
  ];
  for (const [why, end] of ends) {
    const h = memoryHost(); h.admitted();
    end(h);
    assert.deepEqual([h.found(), h.found(h.open().store)], [[], []], why);
  }
});

test('policy engine and memory: a changed symbol or a missing holdout guard also stops the lesson', () => {
  const h = memoryHost(); h.admitted();
  assert.deepEqual(h.found(h.store, { symbolDigest: () => null }), [], 'the code moved on');
  const unguarded = h.open(null).store, bare = memoryHost();
  assert.throws(() => bare.open(null).store.stage(bare.x.lesson, bare.x.records, []), 'nobody can say whether the lesson repeats a sealed case');
  assert.deepEqual(h.found(unguarded), [h.x.lesson.id], 'the guard judges what comes in; what it let in stays');
});

test('policy engine and memory: a new policy admits nothing on an old decision, and ends lessons whose decider lost the right', () => {
  const h = memoryHost(); h.admitted();
  const file = JSON.parse(readFileSync(new URL('../../security/policy.v1.json', import.meta.url), 'utf8')) as { version: string; decisions: { action: string }[] };
  const under = (policy: object) => {
    const w = new World({ clock: h.w.clock, db: h.w.db, policy: parsePolicy(policy) });
    const trust = signedTrust({ project: w.engine.project, policyVersion: w.policy.version, authority: w.engine, directory: w.engine.directory, proofs: new ReviewProofs(w.db, w.engine), clock: w.clock, rights: { decisions: () => h.rights.decisions, ledger: () => [], purpose: PURPOSE } });
    return new ExperienceStore(w.db, { clock: w.clock, trust, guard: guard() });
  };
  const version = 'policy-2027.01.0', next = under({ ...file, version });
  assert.deepEqual(h.found(next), [h.x.lesson.id], 'the person may still decide this, so the lesson stands');
  const other = lesson({ tag: 'two', author: WRITER, writer: WRITER });
  const late = h.w.decide(lessonSubject(other.lesson), { decisionType: 'memory_admission', actions: [ADMIT] });
  h.rights.decisions.push(...h.rights.decisions.map((d) => ({ ...d, id: `${d.id}-two`, revision: other.records.find((r): r is SourceRef => r.kind === 'SourceRef')!.revision })));
  next.stage(other.lesson, other.records, []);
  assert.throws(() => next.admit(other.lesson.id, reviewOf(other.lesson), late.decision, []), throwsCode('ADMISSION_REFUSED'));
  assert.deepEqual(h.found(under({ ...file, version, decisions: file.decisions.filter((d) => d.action !== ADMIT) })), []);
});

test('GitHub reader and diagnosis: stored evidence is enough for a diagnosis, and a missing page makes it say so', async () => {
  const [head, base] = [sha(5), sha(1)];
  const fake = new FakeGitHub();
  const failed = { conclusion: 'failure', name: 'worker (typecheck)', steps: [{ number: 1, name: 'Typecheck', status: 'completed', conclusion: 'failure', started_at: null, completed_at: null }] };
  fake.rules.set('main', [rule('worker (typecheck)')]);
  fake.checks.set(head, [rawCheck(1, 'worker (typecheck)', head, 'failure')]);
  fake.runs.set(head, [rawRun(1, head, 1, { conclusion: 'failure' })]);
  fake.jobs.set('1/1', [rawJob(10, 1, head, 1, failed)]);
  fake.runs.set(base, [rawRun(2, base)]);
  fake.jobs.set('2/1', [rawJob(20, 2, base, 1, { name: 'worker (typecheck)' })]);
  const context = fake.setup();
  const { store, clock } = context;
  const rules = await syncRules(context, 'main');
  const read = [rules, await syncChecks(context, head), await syncRuns(context, head)];
  assert.ok(read.every((r) => r.coverage.complete), JSON.stringify(read.map((r) => r.coverage)));
  const before = await syncRuns(context, base);

  const at = (commit: string) => ({ runs: store.onCommit<RunRecord>('run', commit), jobs: store.onCommit<JobRecord>('job', commit) });
  const input: DiagnosisInput = {
    schemaVersion: 'axal.diagnosis/1', repository: GITHUB_REPO, headSha: head, baseSha: base, subject: 'pull-request', asOf: nowUtc(clock), ...at(head), checks: store.onCommit<CheckRecord>('check', head),
    signatures: [], assertions: [], rules: store.one<RequiredRulesRecord>('required-rules', 'main'), baseline: { commit: base, ...at(base), signatures: [], coverage: before.coverage }, migration: null, hosts: [], relatedIssues: [], coverage: { complete: true, gaps: [] },
  };
  const answer = diagnose(input);
  assert.deepEqual([answer.verdict, answer.hypotheses[0]?.cause, answer.rejectedEvidence], ['cause-identified', 'typecheck-failure', []]);
  assert.equal(checkStatus(store, { headSha: head, branch: 'main', clock }).verdict, 'not-satisfied');

  const nothing = diagnose({ ...input, runs: [], jobs: [], checks: [], rules: null, baseline: null, coverage: { complete: false, gaps: [{ resource: `runs:${head}`, code: 'server-error', detail: 'synthetic' }] } });
  assert.equal(nothing.verdict, 'inconclusive');
  store.close();
});

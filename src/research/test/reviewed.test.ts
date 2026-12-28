/** Defects that an adversarial review found, each kept here so that it cannot come back. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError } from '#shared';
import { corpus } from '../../retrieval/test/corpus.ts';
import type { Hit } from '../../retrieval/index.ts';
import { compare, merge, Meter, type Arm, type Plan, type Question } from '../index.ts';
import { allowRead, BUDGET, honest, Q, researchTask, world } from './support.ts';

const code = (c: string) => (e: unknown) => (e as AxalError).code === c;
const outcomes = (r: { outcomes: { status: string }[] }) => [...new Set(r.outcomes.map((o) => o.status))];

test('changing the object that was held does not lower the hold', () => {
  const m = new Meter({ ...BUDGET, maxCostMicros: 1000 }), most = { costMicros: 1000, inputTokens: 1, outputTokens: 1 };
  m.hold(most);
  most.costMicros = 0;
  assert.equal(m.spent.costMicros, 1000);
  assert.throws(() => m.hold(most.costMicros ? most : { ...most, costMicros: 1 }), code('BUDGET_EXHAUSTED'));
  assert.throws(() => Object.defineProperty(m, 'spent', { value: 0 }), TypeError);
});
test('a step that cost more than it held ends the reader, at its real cost, even if the reader hides it', async () => {
  const r = await world().run({ reader: async (x) => {
    const settle = x.meter.hold({ costMicros: 1, inputTokens: 1, outputTokens: 1 });
    try { settle({ costMicros: 5000, inputTokens: 1, outputTokens: 1 }); } catch { /* hidden */ }
    assert.throws(() => x.meter.hold({ costMicros: 1, inputTokens: 1, outputTokens: 1 }), code('BUDGET_EXHAUSTED'));
    return honest(x);
  } });
  assert.deepEqual([outcomes(r), r.findings.length, r.spent.costMicros], [['exhausted'], 0, 10_000]);
});
test('a reader that never pauses is still late', async () => {
  const w = world(), r = await w.run({ reader: async (x) => { const out = await honest(x); w.timer.advance(BUDGET.maxWallMs + 1); return out; } });
  assert.deepEqual([outcomes(r), r.findings.length], [['timed_out'], 0]);
});
test('a run needs a decision that still stands, and stops when it ends', async () => {
  const task = researchTask(), decision = allowRead(task, { expiresAt: '2026-01-15T12:01:00.000Z' }), late = world({ task, decision }), during = world({ task, decision });
  late.timer.advance(60_000);
  await assert.rejects(late.run(), code('NOT_AUTHORIZED'));
  const r = await during.run({ reader: async (x) => { await during.timer.sleep(61_000); return honest(x); } });
  assert.deepEqual([outcomes(r), r.wallMs], [['timed_out'], 60_000]);
});
test('an index that changes after the last search, or a commit that cannot be read, makes the result stale', async () => {
  const w = world(), changed = await w.run({ reader: async (x) => { const out = await honest(x); w.store.putDecisions([]); return out; } });
  const unknown = await world().run({ currentCommit: () => { throw new Error('git'); } });
  for (const r of [changed, unknown]) assert.deepEqual([r.status, r.findings.length], ['stale', 0]);
});
test('a failing check by the caller does not turn a report into a failure', async () => {
  const seen: unknown[] = [], r = await world().run({ enough: () => { throw new Error('bug'); }, onError: (_, e) => { seen.push(e); } });
  assert.deepEqual([r.status, outcomes(r), seen.length], ['complete', ['reported'], 2]);
});

const cite = (h: Hit) => ({ chunkId: h.chunkId, sourceId: h.sourceId, lane: h.lane, revision: h.revision, locator: h.locator, quote: h.text, chunkDigest: h.digest, rightsKey: h.rightsKey, fileDigest: h.fileDigest });
test('a citation counts only if its own question could reach that lane', async () => {
  const w = world({ readers: 1, questions: [{ id: 'q1', facet: 'tests', text: 'relay queue retry failed delivery?', highRisk: false }] });
  const h = w.store.search('relay queue retry', { reader: { principal: 'p', purpose: 'internal_engineering_research', scopes: ['engineering'], lanes: ['research'] }, now: corpus.now, ledger: w.state.ledger, commit: corpus.commit }, 50).hits[0]!;
  const r = await w.run({ reader: async (x) => ({ snapshot: x.snapshot, findings: [{ question: 'q1', statement: h.text, citations: [cite(h)] }], unanswered: [] }) });
  assert.deepEqual([r.findings.length, r.rejected.map((x) => x.reason), r.counts.duplicates], [0, ['citation_not_available'], 0]);
});

const hit = (id: string, text: string, lane: 'research' | 'code' = 'research'): Hit => ({ chunkId: id, sourceId: `s-${id}`, rightsKey: 'k', lane, revision: 'r1', title: '', reliability: 1, observedAt: corpus.now, text, digest: 'd', fileDigest: 'f', heading: [], locator: { kind: 'page', page: 1 }, score: 0 });
const question = (id: string, highRisk = false): Question => ({ ...Q[0]!, id, text: 'What is the relay queue retry limit?', highRisk });
const run = (hits: Hit[], findings: [string, string, ...string[]][], questions = [question('q1')]) => merge({ assignments: [{ reader: 'reader-1', questions }] } as unknown as Plan,
  [{ reader: 'reader-1', report: { snapshot: 's', unanswered: [], findings: findings.map(([q, statement, ...ids]) => ({ question: q, statement, citations: ids.map((i) => cite(hits.find((h) => h.chunkId === i)!)) })) } }], (id) => hits.find((h) => h.chunkId === id) ?? null);
const THREE = 'The relay queue retry limit is 3 attempts.', FIVE = 'The relay queue retry limit is 5 attempts.';

test('a source cited against its own finding is reported and sent to a person', () => {
  const m = run([hit('a', THREE), hit('b', FIVE)], [['q1', THREE, 'a', 'b']]);
  assert.deepEqual([m.findings.length, m.rejected.map((r) => r.reason), m.needsHuman, m.counts.duplicates], [1, ['number_not_in_quote'], ['q1'], 0]);
});
test('opposite limits are two findings that disagree', () => {
  const less = 'The relay queue retry limit is < 5 attempts.', more = 'The relay queue retry limit is > 5 attempts.', m = run([hit('a', less), hit('b', more)], [['q1', less, 'a'], ['q1', more, 'b']]);
  assert.deepEqual([m.findings.length, m.contradictions.map((c) => c.resolution), m.needsHuman, m.counts.duplicates], [2, ['unresolved'], ['q1'], 0]);
});
test('a disagreement names both questions, and a settled pair does not hide an open one', () => {
  assert.deepEqual(run([hit('a', THREE), hit('b', FIVE)], [['q1', THREE, 'a'], ['q2', FIVE, 'b']], [question('q1'), question('q2', true)]).needsHuman, ['q1', 'q2']);
  assert.deepEqual(run([hit('a', THREE), hit('b', FIVE, 'code'), hit('c', FIVE)], [['q1', THREE, 'a'], ['q1', FIVE, 'b', 'c']]).needsHuman, ['q1']);
});
test('a true quotation about something else does not settle a high-risk question', () => {
  const other = 'Snapshots expire after 20 minutes.';
  assert.deepEqual(run([hit('a', other)], [['q1', other, 'a']], [question('q1', true)]).needsHuman, ['q1']);
  assert.deepEqual(run([hit('a', THREE)], [['q1', THREE, 'a']], [question('q1', true)]).needsHuman, []);
});

test('a true quotation about something else is dropped and named, also for an ordinary question', () => {
  const other = 'Snapshots expire after 20 minutes.', m = run([hit('a', other)], [['q1', other, 'a']], [question('q1', false)]);
  assert.deepEqual([m.findings.length, m.unanswered, m.rejected.map((r) => r.reason)], [0, ['q1'], ['quote_is_about_something_else']]);
});

test('the comparison trusts figures, not flags', () => {
  const arm = (over: Partial<Arm> = {}): Arm => ({ asked: 4, disputes: 0, disputesFound: 0, disputesWrong: 0, repeatedEvidence: 0, supported: 3, right: ['a', 'b', 'c', 'd'].slice(0, over.supported ?? 3), readers: 1, attempts: 1, failed: 0, timedOut: 0, exhausted: 0, cancelled: 0, distinctEvidence: 3, duplicates: 0, reported: 3, reviewMs: 1, wallMs: 1000, costMicros: 100, cancelledCostMicros: 0, tokens: 100, staleClaims: 0, unauthorizedReads: 0, overrun: false, unresolvedCharges: 0, ...over });
  const gate = { minTasks: 30, qualityMargin: 0.05, target: { metric: 'latency' as const, improvement: 0.2 } };
  const go = (two: Partial<Arm>, one: Partial<Arm> = {}, g = gate, basis = 'measured') => compare(Array.from({ length: 30 }, (_, i) => ({ task: `t${i}`, budget: { one: BUDGET, several: BUDGET }, one: arm(one), several: arm({ wallMs: 500, ...two }) })), g, basis as 'measured');
  assert.equal(go({}).decision, 'enable_several');
  assert.deepEqual(go({ costMicros: BUDGET.maxCostMicros + 1 }).blockers, ['budget_overrun']);
  assert.deepEqual(go({ tokens: BUDGET.maxInputTokens + BUDGET.maxOutputTokens + 1 }).blockers, ['budget_overrun']);
  assert.deepEqual(go({ wallMs: BUDGET.maxWallMs + 1 }, { wallMs: BUDGET.maxWallMs * 2 }).blockers, ['budget_overrun']);
  assert.deepEqual(go({}, {}, gate, 'simulation').blockers, ['simulated_not_measured']);
  assert.deepEqual(go({ supported: 0 }, { supported: 0 }).blockers, ['nothing_supported']);
  for (const bad of [{ supported: 5 }, { staleClaims: undefined }, { unauthorizedReads: NaN }, { overrun: undefined }, { cancelledCostMicros: 101 }, { wallMs: -1 }]) assert.throws(() => go(bad as Partial<Arm>), code('COMPARISON_INVALID'), JSON.stringify(bad));
  assert.throws(() => go({}, {}, { ...gate, minTasks: NaN }), code('COMPARISON_INVALID'));
});

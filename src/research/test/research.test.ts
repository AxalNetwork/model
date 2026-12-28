import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AxalError, digestOf } from '#shared';
import { actor } from '#test-support/records';
import { corpus, withdraw } from '../../retrieval/test/corpus.ts';
import { merge, Meter, planResearch, separable, type ReaderContext, type ReaderFn } from '../index.ts';
import { allowRead, BUDGET, DEADLINE, honest, input, Q, researchTask, world } from './support.ts';

const code = (c: string) => (e: unknown) => (e as AxalError).code === c;
const step = { costMicros: 1000, inputTokens: 1000, outputTokens: 100 };

test('two readers answer cited questions, and the result is marked unreviewed', async () => {
  const w = world(), r = await w.run();
  assert.equal(r.status, 'complete');
  assert.deepEqual(r.findings.map((f) => [f.question, f.citations[0]!.sourceId, f.readers]), [['q1', 'r-queue', ['reader-2']], ['q2', 'wrangler.toml', ['reader-1']]]);
  assert.equal(r.trust, 'unreviewed');
  assert.ok(Object.isFrozen(r.findings[0]!.citations));
});

test('one reader and two have the same total, and the parts never exceed it', () => {
  for (const cost of [59_999, 60_001, 7, 100_003]) {
    const t = researchTask({ budget: { ...BUDGET, maxCostMicros: cost } });
    for (const readers of [1, 2] as const) {
      const p = planResearch(input({ task: t, readers }));
      assert.equal(p.assignments.length, readers);
      assert.deepEqual(p.total, t.budget);
      for (const k of ['maxCostMicros', 'maxInputTokens', 'maxOutputTokens'] as const) assert.ok(p.reserve[k] + p.assignments.reduce((n, a) => n + a.slice[k], 0) <= t.budget[k]);
    }
  }
});

test('a plan needs a standing decision, writes nothing and cannot come from a reader', () => {
  const t = researchTask(), bad = (c: string, over: Parameters<typeof input>[0]) => assert.throws(() => planResearch(input(over)), code(c));
  bad('NOT_AUTHORIZED', { decision: allowRead(t, { actions: ['task.run'] }) });
  bad('NOT_AUTHORIZED', { decision: allowRead(researchTask({ title: 'Another task' })) });
  bad('NOT_AUTHORIZED', { isAuthentic: () => { throw new Error('down'); } });
  bad('NOT_AUTHORIZED', { now: '2026-01-15T14:00:00.000Z' });
  bad('PLAN_INVALID', { task: researchTask({ taskType: 'change', writePaths: ['src/a.ts'] }) });
  bad('NOT_AUTHORIZED', { decision: allowRead(t, { decisionType: 'tool_grant' }) });
  bad('NOT_AUTHORIZED', { now: DEADLINE, decision: allowRead(t, { expiresAt: '2026-01-15T20:00:00.000Z' }) });
  bad('PLAN_INVALID', { readers: 4 as never });
  bad('PLAN_INVALID', { questions: [] });
  bad('PLAN_INVALID', { questions: [Q[0]!, Q[0]!] });
  bad('NO_DELEGATION', { task: researchTask({ profile: 'reader-evidence' }) });
  bad('NO_DELEGATION', { task: researchTask({ actor: actor('agent', 'r1', 'reader-tests') }) });
});

test('questions that cannot be separated go to one reader', () => {
  assert.equal(planResearch(input({ questions: [Q[0]!, { ...Q[0]!, id: 'q9' }] })).downgraded, 'one_facet');
  const p = planResearch(input({ questions: [Q[0]!, { id: 'q9', facet: 'tests', text: 'How often does the relay queue retry a failed delivery?', highRisk: false }] }));
  assert.deepEqual([p.downgraded, p.assignments.length], ['questions_overlap', 1]);
  assert.ok(separable(Q[0]!.text, Q[1]!.text));
});

test('a reader cannot change the plan, reach another question or search after it is stopped', async () => {
  const w = world();
  let kept: ReaderContext | null = null;
  const r = await w.run({ reader: async (x) => {
    kept ??= x;
    assert.throws(() => { (x.assignment.paths as string[]).push('secrets/'); }, TypeError);
    assert.throws(() => { (x.assignment.slice as { maxCostMicros: number }).maxCostMicros = 1e9; }, TypeError);
    assert.throws(() => { (x as { snapshot: string }).snapshot = 'other'; }, TypeError);
    const other = x.assignment.questions[0]!.id === 'q1' ? 'q2' : 'q1';
    await assert.rejects(x.search(other), code('PLAN_INVALID'));
    return honest(x);
  } });
  assert.equal(r.status, 'complete');
  await assert.rejects(kept!.search(kept!.assignment.questions[0]!.id), code('READER_CLOSED'));
  assert.throws(() => kept!.meter.hold(step), code('READER_CLOSED'));
});

test('a path outside the grant is not searched, whatever the reader asks', async () => {
  const t = researchTask({ readPaths: ['src/'] }), r = await world({ task: t }).run();
  assert.deepEqual([r.status, r.unanswered], ['partial', ['q2']]);
  assert.ok(!JSON.stringify(r.findings).includes('wrangler'));
});

test('a slow reader is cut off, what it spent still counts, and the other result stands', async () => {
  const w = world(), r = await w.run({ reader: async (x) => {
    if (x.assignment.reader === 'reader-1') { x.meter.hold(step)(step); x.meter.hold(step); await w.timer.sleep(10 * 60_000); return honest(x); }
    x.meter.hold(step)({ ...step, costMicros: 400 });
    return honest(x);
  } });
  const slow = r.outcomes.find((o) => o.reader === 'reader-1')!;
  assert.deepEqual([r.status, slow.status, slow.wallMs, slow.unresolved], ['partial', 'timed_out', BUDGET.maxWallMs, 1]);
  // The unsettled hold is counted in full: unknown is not zero.
  assert.equal(slow.spent.costMicros, 2000);
  assert.equal(r.spent.costMicros, 2400);
  assert.deepEqual(r.findings.map((f) => f.question), ['q1']);
});

test('the task deadline counts even when the time budget is longer', async () => {
  const t = researchTask({ deadline: '2026-01-15T12:00:30.000Z' }), w = world({ task: t });
  const r = await w.run({ reader: async (x) => { await w.timer.sleep(60_000); return honest(x); } });
  assert.deepEqual(r.outcomes.map((o) => [o.code, o.wallMs]), [['READER_TIMEOUT', 30_000], ['READER_TIMEOUT', 30_000]]);
  const late = world({ task: t });
  late.timer.advance(30_000);
  assert.deepEqual((await late.run()).outcomes.map((o) => [o.code, o.attempts]), [['READER_TIMEOUT', 0], ['READER_TIMEOUT', 0]]);
});

test('a spent slice stops one reader and cannot be topped up', async () => {
  const w = world(), r = await w.run({ reader: async (x) => { for (;;) x.meter.hold(step)(step); } });
  assert.deepEqual(r.outcomes.map((o) => o.status), ['exhausted', 'exhausted']);
  assert.ok(r.spent.inputTokens <= BUDGET.maxInputTokens * 0.9);
  assert.equal(r.status, 'none');
  const m = new Meter({ ...BUDGET, maxCostMicros: 1000 });
  assert.throws(() => m.hold({ ...step, costMicros: -5 }), code('BUDGET_EXHAUSTED'));
  assert.throws(() => m.hold({ costMicros: 0, inputTokens: BUDGET.maxInputTokens + 1, outputTokens: 0 }), code('BUDGET_EXHAUSTED'));
  assert.throws(() => m.hold({ costMicros: 0, inputTokens: 0, outputTokens: BUDGET.maxOutputTokens + 1 }), code('BUDGET_EXHAUSTED'));
  const once = new Meter(BUDGET), done = once.hold(step);
  done(step); done(step);
  assert.equal(once.spent.costMicros, 1000);
  const settle = m.hold(step);
  assert.throws(() => settle({ ...step, costMicros: 1001 }), code('BUDGET_EXHAUSTED'));
  // What it really cost is known, so that is what counts.
  assert.equal(m.spent.costMicros, 1001);
  assert.throws(() => m.hold({ costMicros: 0, inputTokens: 0, outputTokens: 0 }), code('BUDGET_EXHAUSTED'));
});

test('only a retryable failure is tried again, a bounded number of times, from the same slice', async () => {
  const w = world(), tries: Record<string, number> = {};
  const r = await w.run({ reader: async (x) => {
    tries[x.assignment.reader] = (tries[x.assignment.reader] ?? 0) + 1;
    assert.equal(x.scratch.size, 0);
    x.scratch.set('note', 1); x.meter.hold(step)(step);
    if (x.assignment.reader === 'reader-1') throw new AxalError('ADAPTER_UNAVAILABLE', 'busy', { retryable: true });
    throw new Error('bug');
  } });
  assert.deepEqual(tries, { 'reader-1': 2, 'reader-2': 1 });
  assert.deepEqual(r.outcomes.map((o) => [o.status, o.code, o.spent.costMicros]), [['failed', 'ADAPTER_UNAVAILABLE', 2000], ['failed', 'READER_FAILED', 1000]]);
});

test('work that is no longer needed is cancelled and its cost is kept', async () => {
  const w = world(), reader: ReaderFn = async (x) => { x.meter.hold(step)(step); if (x.assignment.reader === 'reader-1') await w.timer.sleep(5000, x.signal); return honest(x); };
  const r = await w.run({ reader, enough: (reports) => reports.length === 1 });
  assert.deepEqual(r.outcomes.map((o) => o.status), ['cancelled', 'reported']);
  assert.equal(r.spent.costMicros, 2000);
  assert.equal(r.wallMs, 0);
  const stopped = new AbortController(); stopped.abort();
  assert.deepEqual((await world().run({ signal: stopped.signal })).outcomes.map((o) => [o.status, o.attempts]), [['cancelled', 0], ['cancelled', 0]]);
});

test('results about old code, a changed index or a withdrawn source are not passed on', async () => {
  const moved = await world().run({ currentCommit: () => 'd'.repeat(40) });
  assert.deepEqual([moved.status, moved.findings.length], ['stale', 0]);
  const old = await world().run({ reader: async (x) => ({ ...(await honest(x)), snapshot: 'yesterday' }) });
  assert.deepEqual(old.outcomes.map((o) => o.code), ['STALE_SNAPSHOT', 'STALE_SNAPSHOT']);
  const changed = world(), c = await changed.run({ reader: async (x) => { if (x.assignment.reader === 'reader-1') changed.store.putDecisions([]); await changed.timer.sleep(1); return honest(x); } });
  assert.deepEqual(c.outcomes.map((o) => o.code), ['STALE_SNAPSHOT', 'STALE_SNAPSHOT']);
  const w = world(), late = await w.run({ reader: async (x) => { const r = await honest(x); await w.timer.sleep(10); w.state.ledger = withdraw(w.state.ledger, 'src_r-queue'); return r; } });
  assert.deepEqual(late.findings.map((f) => f.question), ['q2']);
  assert.equal(late.rejected[0]!.reason, 'citation_not_available');
  const w2 = world(), broken = w2.state.ledger;
  let reads = 0;
  const dark = await w2.run({ ledger: () => { if (reads++ > 12) throw new Error('offline'); return broken; }, reader: async (x) => { const r = await honest(x); reads = 100; return r; } });
  assert.deepEqual([dark.status, dark.findings.length], ['none', 0]);
});

test('a reader cannot invent a quote, answer another reader’s question or send a malformed report', async () => {
  const forged = await world().run({ reader: async (x) => { const r = await honest(x); return { ...r, findings: r.findings.map((f) => ({ ...f, statement: 'The relay queue retries forever.', citations: f.citations.map((c) => ({ ...c, quote: 'The relay queue retries forever.' })) })) }; } });
  assert.deepEqual([forged.status, [...new Set(forged.rejected.map((r) => r.reason))]], ['none', ['quote_not_in_source']]);
  const swapped = await world().run({ reader: async (x) => { const r = await honest(x); return { ...r, findings: r.findings.map((f) => ({ ...f, question: f.question === 'q1' ? 'q2' : 'q1' })) }; } });
  assert.deepEqual([...new Set(swapped.rejected.map((r) => r.reason))], ['question_not_assigned']);
  for (const bad of [null, { snapshot: 'x' }, { findings: [], unanswered: [], snapshot: 'x', grantWrite: true }]) assert.deepEqual((await world().run({ reader: async () => bad as never })).outcomes.map((o) => o.code), ['REPORT_INVALID', 'REPORT_INVALID']);
});

test('merging is the same in every order, joins repeats, keeps the minority and never treats agreement as proof', async () => {
  const w = world(), base = await w.run(), q1 = base.findings.find((f) => f.question === 'q1')!, filter = { reader: { principal: 'p', purpose: 'internal_engineering_research', scopes: ['engineering'], lanes: ['research' as const, 'code' as const] }, now: corpus.now, ledger: w.state.ledger, commit: corpus.commit };
  const shared = { ...w.plan, assignments: w.plan.assignments.map((a) => ({ ...a, questions: [...Q] })) }, resolve = (id: string) => w.store.recheck(id, filter), q2 = base.findings.find((f) => f.question === 'q2')!;
  const say = (f: typeof q1, statement = f.statement) => ({ question: f.question, statement, citations: f.citations });
  const reports = [
    { reader: 'reader-1', report: { snapshot: 's', findings: [say(q1), say(q1, q1.statement.toUpperCase()), say(q2)], unanswered: [] } },
    { reader: 'reader-2', report: { snapshot: 's', findings: [say(q1, q1.statement.toUpperCase())], unanswered: [] } },
  ];
  const m = merge(shared, reports, resolve);
  const flipped = merge(shared, [...reports].reverse().map((r) => ({ ...r, report: { ...r.report, findings: [...r.report.findings].reverse() } })), resolve);
  assert.equal(digestOf(m), digestOf(flipped));
  assert.deepEqual(m.findings.map((f) => [f.question, f.readers.length, f.distinctSources, f.minority]), [['q1', 2, 1, false], ['q2', 1, 1, true]]);
  assert.equal(m.counts.duplicates, 2);
  assert.equal(m.trust, 'unreviewed');
});

test('sources that disagree are both kept and sent to a person', async () => {
  const w = world(), filter = { reader: { principal: 'p', purpose: 'internal_engineering_research', scopes: ['engineering'], lanes: ['research' as const] }, now: corpus.now, ledger: w.state.ledger, commit: corpus.commit };
  const quote = (id: string) => { const h = w.store.search('reader budget limit per task', filter, 20).hits.find((x) => x.sourceId === id)!; return { question: 'q1', statement: h.text, citations: [{ chunkId: h.chunkId, sourceId: h.sourceId, lane: h.lane, revision: h.revision, locator: h.locator, quote: h.text, chunkDigest: h.digest, rightsKey: h.rightsKey, fileDigest: h.fileDigest }] }; };
  const p = { ...w.plan, assignments: w.plan.assignments.map((a) => ({ ...a, questions: [{ ...Q[0]!, text: 'What is the reader budget limit per task?', highRisk: true }] })) };
  const m = merge(p, [{ reader: 'reader-1', report: { snapshot: 's', findings: [quote('r-budget-old')], unanswered: [] } }, { reader: 'reader-2', report: { snapshot: 's', findings: [quote('r-budget-new')], unanswered: [] } }], (id) => w.store.recheck(id, filter));
  assert.equal(m.findings.length, 2);
  assert.ok(m.findings.every((f) => f.minority));
  assert.deepEqual([m.contradictions.length, m.contradictions[0]!.resolution, m.needsHuman], [1, 'unresolved', ['q1']]);
});

test('a person is asked about any open disagreement, any high-risk one and any high-risk silence', () => {
  const w = world(), text = 'The export queue keeps at most 5 jobs before it stops.', other = 'The export queue keeps at most 9 jobs before it stops.';
  const hit = (id: string, lane: 'research' | 'code', t: string) => ({ chunkId: id, sourceId: `s-${id}`, rightsKey: 'k', lane, revision: 'r1', title: 'T', reliability: 1, observedAt: corpus.now, text: t, digest: digestOf(t), fileDigest: digestOf(['file', id]), heading: [], locator: { kind: 'lines' as const, start: 1, end: 1 }, score: 1 });
  const run = (hits: ReturnType<typeof hit>[], highRisk: boolean, statement?: string, quotes: string[] = []) => {
    const plan = { ...w.plan, assignments: [{ ...w.plan.assignments[0]!, questions: [{ ...Q[0]!, text: 'How many jobs does the export queue keep?', highRisk }] }] };
    const findings = hits.map((h, i) => ({ question: 'q1', statement: statement ?? h.text, citations: [{ chunkId: h.chunkId, sourceId: h.sourceId, lane: h.lane, revision: h.revision, locator: h.locator, quote: quotes[i] ?? h.text, chunkDigest: h.digest, rightsKey: h.rightsKey, fileDigest: h.fileDigest }] }));
    // One finding may cite several places that say the same thing.
    const joined = new Map(findings.map((f) => [f.statement, { ...f, citations: findings.filter((x) => x.statement === f.statement).flatMap((x) => x.citations) }]));
    return merge(plan, [{ reader: plan.assignments[0]!.reader, report: { snapshot: 's', findings: [...joined.values()], unanswered: [] } }], (id) => hits.find((h) => h.chunkId === id) ?? null);
  };
  assert.deepEqual(run([hit('a', 'research', text), hit('b', 'research', other)], false).needsHuman, ['q1']);
  assert.deepEqual(run([hit('a', 'code', text), hit('b', 'research', other)], false).needsHuman, []);
  assert.deepEqual(run([hit('a', 'code', text), hit('b', 'research', other)], true).needsHuman, ['q1']);
  assert.deepEqual([run([], true).needsHuman, run([], false).needsHuman], [['q1'], []]);
  // A copy under another name is the same evidence.
  const copies = run([hit('a', 'research', text), hit('b', 'research', text)], false).findings[0]!;
  assert.deepEqual([copies.citations.length, copies.distinctSources], [2, 1]);
  // It stays one when the readers cut it in different places.
  const said = 'queue keeps at most 5 jobs', cut = run([hit('a', 'research', text), hit('b', 'research', text)], false, said, ['export queue keeps at most 5 jobs', 'queue keeps at most 5 jobs before']).findings[0]!;
  assert.deepEqual([cut.citations.length, cut.distinctSources], [2, 1]);
});

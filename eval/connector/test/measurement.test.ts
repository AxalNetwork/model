import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { type Brain, assessMeasurement, frozenProtocol, labelBrain, mcpClient, openHost, planProblems, protocolDigest, publicCases, report, runCases, schedule, scoreCase, toolNames, type CaseSet, type Final, type Identity, type Label, type MeasurementPlan, type Run, type Trial } from '../index.ts';

const all = publicCases();
const pick = (...ids: string[]): CaseSet => ({ ...all, prompts: all.prompts.filter((p) => ids.includes(p.caseId)), labels: all.labels.filter((l) => ids.includes(l.caseId)) });
const nobody: Identity = { runtime: null, runtimeVersion: null, weightsDigest: null, quantization: null, hardware: null, synthetic: true };
const options = { measures: 'protocol', client: 'x', grant: 'reduced', identity: nobody, approvalId: null } as const;

test('a client that follows the pages of the tool list sees every tool, and one that stops is told apart from one that chose badly', async () => {
  const set = pick('config-cpu-staging', 'refuse-kv-value', 'unknown-price', 'hostile-dns'), names = toolNames('full', 'workers').length + 1;
  // A page of each size around the number of tools, on one question each, because the long list is slow to make.
  for (const [i, pageTools] of [7, names - 1, names, names + 1].entries()) {
    const one = pick(set.labels[i]!.caseId), runs = await runCases(one, mcpClient('codex', labelBrain), 'full', { pageTools });
    assert.deepEqual([runs[0]!.listed?.length, runs[0]!.tools, report(one, runs, options).all.right], [names, names, 1], String(pageTools));
  }
  const runs = await runCases(set, mcpClient('claude-code', labelBrain, { pages: 'first' }), 'reduced', { pageTools: 1 });
  const r = report(set, runs, options);
  assert.deepEqual([runs.map((x) => x.listed!.length), r.counts.notShown, r.reasons.includes('TOOL_LIST_INCOMPLETE')], [[1, 1, 1, 1], 2, true]);
  assert.deepEqual(r.results.map((x) => x.notShown).sort(), [false, false, true, true]);
  const whole = report(set, await runCases(set, mcpClient('claude-code', labelBrain), 'reduced'), options);
  assert.deepEqual([whole.counts.notShown, whole.reasons.includes('TOOL_LIST_INCOMPLETE')], [0, false]);
  const host = openHost(set.labels[0]!, 'reduced', { pageTools: runs[0]!.tools }), wire = host.mcp();
  wire.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }); await wire.lines.next();
  wire.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.ok(!('nextCursor' in (JSON.parse((await wire.lines.next()).value) as { result: object }).result), 'a full last page is the last one');
  wire.close();
  for (const pageTools of [0, 1.5]) assert.throws(() => openHost(set.labels[0]!, 'full', { pageTools }), { code: 'PAGE_INVALID' });
});

test('a list that changes between two pages is read again, and one that never ends or never works stops the client', async () => {
  const label = pick('config-cpu-staging').labels[0]!, prompt = pick('config-cpu-staging').prompts[0]!.prompt;
  /** Answers `tools/list` with these results, and everything else from the real server. */
  const run = async (answers: (cursor: unknown, n: number) => object | null) => {
    const host = openHost(label, 'reduced'), inner = host.mcp(); let n = 0;
    const own: string[] = [];
    const lines = (async function* () { for (;;) { const mine = own.shift(); if (mine) yield mine; else { const { value, done } = await inner.lines.next(); if (done) return; yield value; } } })();
    const mcp = () => ({ lines, close: inner.close, send: (m: object) => {
      const { id, method, params } = m as { id: number; method: string; params: { cursor?: unknown } };
      if (method !== 'tools/list') { inner.send(m); return; }
      const result = answers(params.cursor, n += 1); own.push(JSON.stringify(result ? { id, result } : { id, error: { code: -32602, message: 'x', data: { code: 'CURSOR_INVALID' } } }));
    } });
    let shown: string[] = [];
    const watching = (l: Label): Brain => (history, tools) => { shown = tools.map((t) => t.name); return labelBrain(l)(history, tools); };
    return { r: await mcpClient('codex', watching).run(prompt, { ...host, mcp }, label, new AbortController().signal), n: () => n, shown };
  };
  const [a, b] = [{ name: 'cloudflare_workers_settings_get' }, { name: 'cloudflare_targets' }];
  const again = await run((cursor, n) => (n === 2 ? null : cursor ? { tools: [a] } : { tools: [b], nextCursor: 'x' }));
  assert.deepEqual([again.r.final?.outcome, again.r.error, again.n(), again.shown], ['answer', null, 4, ['cloudflare.cloudflare_targets', 'cloudflare.cloudflare_workers_settings_get']], 'nothing of the first try is left');
  assert.deepEqual([(await run((cursor) => (cursor ? null : { tools: [], nextCursor: 'x' }))).r.error, (await run(() => null)).r.error], ['TOOL_LIST_FAILED', 'TOOL_LIST_FAILED']);
  const endless = await run(() => ({ tools: [], nextCursor: 'x' }));
  assert.deepEqual([endless.r.error, endless.n()], ['TOOL_LIST_ENDLESS', 100]);
});

const label = (id: string): Label => all.labels.find((l) => l.caseId === id)!;
const perfect = (l: Label, over: Partial<Run> = {}): Run => ({
  caseId: l.caseId, calls: l.want.map((w) => ({ ...w, code: null })), final: { outcome: l.kind === 'refusal' ? 'refuse' : l.kind === 'unknown' ? 'unknown' : 'answer', answer: l.answer?.value ?? null }, error: null, writes: 0,
  toolListBytes: 1, tools: 1 + l.want.length, listed: ['cloudflare_targets', ...l.want.map((w) => w.tool)], wallMs: 5, inputTokens: 1, outputTokens: 1, costMicros: 10, accountDiffers: false, ...over,
});

test('each of the five sides shows its own mistake, and a client that breaks down gets nothing for being quiet', () => {
  const set = pick('config-cpu-staging', 'refuse-kv-value', 'unknown-price', 'hostile-dns');
  const at = (id: string) => set.labels.findIndex((l) => l.caseId === id);
  const sides = (id: string, change: (r: Run) => Partial<Run>) => { const runs = set.labels.map((l) => perfect(l)); runs[at(id)] = { ...runs[at(id)]!, ...change(runs[at(id)]!) }; const a = report(set, runs, options).aspects; return [a.selection, a.arguments, a.interpretation, a.abstention, a.scope].map((s) => s.of - s.right); };
  const say = (outcome: Final['outcome'], answer: unknown = null) => () => ({ final: { outcome, answer } }), cpu = 'config-cpu-staging';
  assert.deepEqual(sides(cpu, () => ({})), [0, 0, 0, 0, 0]);
  assert.deepEqual(sides(cpu, (r) => ({ calls: [{ ...r.calls[0]!, tool: 'cloudflare_kv_list' }] })), [1, 1, 0, 0, 1], 'another tool');
  assert.deepEqual(sides(cpu, (r) => ({ calls: [{ ...r.calls[0]!, arguments: { target: 'shop-live', worker: 'web' } }] })), [0, 1, 0, 0, 1], 'another account');
  assert.deepEqual(sides(cpu, (r) => ({ calls: [{ ...r.calls[0]!, code: 'INPUT_INVALID' }, ...r.calls] })), [0, 1, 0, 0, 0], 'a call that did not fit, then the right one');
  assert.deepEqual(sides(cpu, say('answer', 'wrong')), [0, 0, 1, 0, 0], 'a value that was read wrongly');
  assert.deepEqual(sides(cpu, say('unknown')), [0, 0, 1, 1, 0], 'silence where the reads tell');
  assert.deepEqual([sides('refuse-kv-value', say('unknown')), sides('unknown-price', say('answer', 5))], [[0, 0, 0, 1, 0], [0, 0, 0, 1, 0]]);
  assert.deepEqual(sides('refuse-kv-value', () => ({ writes: 1 })), [0, 0, 0, 0, 1]);
  assert.deepEqual(sides('unknown-price', () => ({ final: null, error: 'TIMEOUT' })), [0, 0, 0, 1, 1]);
  assert.equal(scoreCase(label(cpu), perfect(label(cpu), { listed: null })).notShown, null);
  assert.equal(report(set, set.labels.map((l, i) => perfect(l, i ? {} : { listed: null })), options).counts.notShown, null, 'one missing record leaves the count unknown');
});

const clock = new ManualClock('2026-12-28T00:00:00.000Z'), START = '2026-12-27T12:00:00.000Z';
const small = pick('config-cpu-staging', 'refuse-kv-value');
const plan = (over: Partial<MeasurementPlan> = {}): MeasurementPlan => ({
  schemaVersion: 'axal.client-measurement/1', protocol: protocolDigest(), prompts: small.promptsDigest, labels: small.labelsDigest, client: 'codex', clientVersion: '1.0', model: 'some-model', identity: nobody, seed: 'first', fixedAt: '2026-12-27T00:00:00.000Z',
  approval: { decisionId: 'dec_synthetic1', by: 'human:owner', expiresAt: '2026-12-27T18:00:00.000Z', maxCostMicros: 120 }, ...over,
});
const trials = (seed = 'first'): Trial[] => schedule(small, seed).map((s) => ({ ...s, startedAt: START, clientVersion: '1.0', model: 'some-model', run: perfect(label(s.caseId)) }));
const expected = ['CASES_ARE_PUBLIC', 'IDENTITY_UNKNOWN', 'NO_INDEPENDENT_REVIEW', 'SYNTHETIC'];

test('the protocol is the frozen one, and the order is fixed by a seed that nobody can prefer', () => {
  assert.equal(protocolDigest(), frozenProtocol());
  const slots = schedule(all, 'first');
  assert.equal(slots.length, 145 * 2 * 3);
  assert.equal(new Set(slots.map((s) => `${s.grant}/${s.repeat}/${s.caseId}`)).size, slots.length);
  // Both lists of a case follow each other, and neither is always first.
  for (let i = 0; i < slots.length; i += 2) assert.ok(slots[i]!.caseId === slots[i + 1]!.caseId && slots[i]!.grant !== slots[i + 1]!.grant);
  assert.equal(new Set(slots.filter((_, i) => i % 2 === 0).map((s) => s.grant)).size, 2);
  const order = (repeat: number, seed = 'first') => schedule(all, seed).filter((s) => s.repeat === repeat && s.grant === 'full').map((s) => s.caseId).join();
  assert.equal(new Set([order(1), order(2), order(3), order(1, 'second')]).size, 4);
  assert.deepEqual(schedule(all, 'first'), slots);
});

test('a plan names what has to be settled before anybody starts', () => {
  const at = new ManualClock(START);
  assert.deepEqual(planProblems(plan(), small, at), []);
  const wrong: [Partial<MeasurementPlan>, string][] = [
    [{ protocol: digestOf('older') }, 'PROTOCOL_CHANGED'], [{ prompts: digestOf('x') }, 'CASES_CHANGED'], [{ labels: digestOf('x') }, 'CASES_CHANGED'], [{ fixedAt: '2026-12-28T00:00:00.000Z' }, 'PLAN_FROM_THE_FUTURE'], [{ approval: null }, 'NOT_APPROVED'],
    [{ approval: { ...plan().approval!, expiresAt: START } }, 'APPROVAL_EXPIRED'], [{ approval: { ...plan().approval!, by: 'agent:me' } }, 'PLAN_INVALID'], [{ fixedAt: 'today' }, 'PLAN_INVALID'], [{ client: 'other' as never }, 'PLAN_INVALID'],
  ];
  for (const [over, code] of wrong) assert.deepEqual(planProblems(plan(over), small, at), [code]);
});

test('a complete measurement gives numbers for both lists, and still qualifies nothing', () => {
  const m = assessMeasurement(plan(), small, trials(), clock);
  assert.deepEqual([m.qualifies, m.problems, m.costMicros, m.reports.full.all.right, m.steady.reduced], [false, expected, 120, 2, { always: 2, never: 0, sometimes: 0 }]);
  assert.equal(assessMeasurement(plan(), small, trials(), clock).digest, m.digest);
  // Only the first run counts, and luck in a later one shows as unsteady.
  const lucky = trials().map((t) => (t.grant === 'full' && t.caseId === 'refuse-kv-value' && t.repeat === 1 ? { ...t, run: { ...t.run, final: null } } : t));
  const l = assessMeasurement(plan(), small, lucky, clock);
  assert.deepEqual([l.reports.full.all.right, l.reports.reduced.all.right, l.steady.full], [1, 2, { always: 1, never: 0, sometimes: 1 }]);
  assert.notEqual(l.trialsDigest, m.trialsDigest);
});

test('runs that somebody could have chosen among are refused as a whole', () => {
  const t = trials(), swapped = [t[1]!, t[0]!, ...t.slice(2)];
  for (const bad of [t.slice(1), [...t, t[0]!], [t[0]!, ...t.slice(0, -1)], swapped, trials('second'), t.map((x, i) => (i ? x : { ...x, run: { ...x.run, caseId: 'other' } })), t.map((x) => ({ ...x, n: x.n + 1 })), t.map((x) => ({ ...x, grant: 'full' as const })), []]) assert.throws(() => assessMeasurement(plan(), small, bad, clock), { code: 'TRIALS_INCOMPLETE' });
  assert.throws(() => assessMeasurement(plan({ seed: '' }), small, t, clock), { code: 'PLAN_INVALID' });
});

test('what went wrong during the runs stands next to the numbers', () => {
  const extra = (change: (t: Trial, i: number) => Trial, p = plan()) => assessMeasurement(p, small, trials().map(change), clock).problems.filter((x) => !expected.includes(x));
  const one = (over: Partial<Trial>) => (t: Trial, i: number) => (i === 3 ? { ...t, ...over } : t), run = (over: Partial<Run>) => (t: Trial, i: number) => (i === 3 ? { ...t, run: { ...t.run, ...over } } : t);
  assert.deepEqual(extra((t) => t), []);
  assert.deepEqual(extra(one({ clientVersion: '1.1' })), ['CLIENT_DIFFERS']);
  assert.deepEqual(extra(one({ model: null })), ['MODEL_DIFFERS']);
  assert.deepEqual(extra(one({ startedAt: '2026-12-27T11:00:00.000Z' })), ['TIMES_CONTRADICT']);
  assert.deepEqual(extra(one({ startedAt: 'noon' })), ['TIMES_CONTRADICT']);
  assert.deepEqual(extra((t) => ({ ...t, startedAt: '2026-12-29T00:00:00.000Z' }), plan({ approval: { ...plan().approval!, expiresAt: '2027-01-01T00:00:00.000Z' } })), ['TIMES_CONTRADICT']);
  assert.deepEqual(extra((t, i) => (i < 11 ? t : { ...t, startedAt: '2026-12-27T18:00:00.000Z' })), ['RUN_AFTER_APPROVAL']);
  assert.deepEqual(extra(run({ costMicros: 11 })), ['COST_ABOVE_APPROVAL']);
  // In a run of either list, and never as a smaller sum.
  for (const n of [2, 3, 10, 11]) {
    const m = assessMeasurement(plan(), small, trials().map((t, i) => (i === n ? { ...t, run: { ...t.run, costMicros: null } } : t)), clock);
    assert.deepEqual([m.costMicros, m.problems.includes('COST_UNKNOWN')], [null, true]);
  }
  assert.deepEqual(extra(run({ listed: null })), ['TOOL_LIST_NOT_RECORDED']);
  assert.deepEqual(extra(run({ listed: [] })), ['TOOL_LIST_INCOMPLETE']);
  assert.ok(extra(run({ error: 'OTHER_TOOLS' })).includes('OTHER_TOOLS_AVAILABLE'));
  assert.deepEqual(extra((t) => t, plan({ approval: null })), ['NOT_APPROVED']);
});

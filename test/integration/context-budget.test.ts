/** Evidence chosen by the planner, and what the gateway then shows to a model (#140). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveId, linkTo, ManualClock, openDatabase, sha256, type Sha256Digest } from '#shared';
import { decision, POLICY, PROJECT, SOURCE_SHA, T0, task } from '#test-support/records';
import { InferenceGateway, ModelRegistry, SyntheticModel, type ChatRequest, type ModelAdapter } from '../../src/inference/index.ts';
import { card, entry, MACHINE, qualification } from '../../src/inference/test/support.ts';
import { BudgetLedger } from '../../src/ledger/index.ts';
import { evidenceMessage, selectContext, type SelectionInput } from '../../src/planner/index.ts';
import { compare, judged } from './context-bench.ts';
import { makeCase, numbers, passage, TOKENIZER, VARIANTS } from './context-cases.ts';

const WINDOWS = [4096, 8192, 32768];
const text = (n: number, c = 'a'): string => c.repeat(n);
/** A window with room for `room` bytes of evidence in its rendered form. */
async function small(over: Partial<SelectionInput>, room = 1000): Promise<SelectionInput> {
  const base: SelectionInput = { ...makeCase('plain', 8192).input, candidates: [], groups: [], contradictions: [], ...over };
  const probe = await selectContext({ ...base, candidates: [], groups: [], window: { ...base.window, contextTokens: 8192, maxOutputTokens: 100 } });
  return { ...base, window: { ...base.window, maxOutputTokens: 100, contextTokens: probe.usage.total + room } };
}
const group = (id: string, needs: string[], over = {}) => ({ id, claim: `claim ${id}`, importance: 50, mandatory: false, needs, ...over });
const states = (s: Awaited<ReturnType<typeof selectContext>>) => Object.fromEntries(s.groups.map((g) => [g.id, g.state]));

test('at the same budget whole chains answer more, and nothing is half shown, hidden or too long', async () => {
  const lines = await compare(WINDOWS, 3);
  for (let i = 0; i < lines.length; i += 2) {
    const [before, now] = [lines[i]!, lines[i + 1]!];
    assert.deepEqual([before.strategy, now.strategy, before.window, before.counted], ['first-fit', 'packed', now.window, now.counted]);
    assert.ok(now.supported >= before.supported && now.requiredComplete >= before.requiredComplete, JSON.stringify([before, now]));
    assert.deepEqual([now.partOnly, now.hiddenConflicts, now.overflow, now.wrongState, before.overflow], [0, 0, 0, 0, 0]);
    assert.ok(now.mostConsidered <= 64);
  }
  const tight = lines.filter((l) => l.window === 4096 && l.counted === 'bound');
  assert.ok(tight[1]!.requiredComplete > tight[0]!.requiredComplete, 'chains that taking passages in order loses');
});

test('one full chain that the older way loses at the same size, without more than was asked', async () => {
  const c = makeCase('plain', 4096), before = await selectContext({ ...c.input, strategy: 'first-fit' }), now = await selectContext(c.input);
  assert.equal(before.usage.window, now.usage.window);
  assert.deepEqual([states(before)['who-may-approve'], states(now)['who-may-approve']], ['no_room', 'included']);
  assert.notEqual(before.state, 'complete');
  assert.equal(now.state, 'complete');
  assert.deepEqual(judged(c, now).partOnly, []);
});

test('every kind of question: each citation is at the pin, each passage is accounted for, and the order of the input changes nothing', async () => {
  for (const variant of VARIANTS) for (const window of WINDOWS) {
    const c = makeCase(variant, window, 5), s = await selectContext(c.input), given = new Map(c.input.candidates.map((x) => [x.id, x]));
    for (const i of s.items) { const g = given.get(i.id)!; assert.deepEqual([i.revision, i.sourceId, i.trust, g.source.contentDigest], [SOURCE_SHA, g.source.id, 'data', sha256(g.text)]); }
    assert.deepEqual([...s.evidenceIds, ...s.omitted.map((o) => o.id)].sort(), [...given.keys()].sort(), c.name);
    assert.ok(s.usage.total <= window);
    const again = await selectContext(c.input);
    assert.equal(again.digest, s.digest);
    const { candidates, groups, contradictions } = c.input;
    const turned = await selectContext({ ...c.input, candidates: [...candidates].reverse(), groups: [...groups].reverse(), contradictions: [...contradictions].reverse().map(({ a, b }) => ({ a: b, b: a })) });
    assert.deepEqual(turned, s);
    const both = ['note-approved', 'note-draft'].filter((id) => s.evidenceIds.includes(id));
    assert.ok(both.length !== 1, `${c.name}: one side of a disagreement`);
    if (variant === 'missing count') assert.deepEqual([s.state, s.problems, s.missing.length], ['partial', ['COUNT_UNKNOWN'], 1]);
    if (variant === 'guard withdrawn') assert.deepEqual([s.state, states(s)['who-may-approve'], s.omitted.find((o) => o.id === 'guard-sponsor')!.code, s.omitted.find((o) => o.id === 'guard-session')!.code], ['partial', 'unavailable', 'REVOKED', 'GROUP_INCOMPLETE']);
    if (variant === 'stale rights') assert.deepEqual([states(s)['how-many-sponsors'], s.omitted.find((o) => o.id === 'note-draft')!.code, s.omitted.find((o) => o.id === 'note-approved')!.code], ['contested', 'NOT_OBSERVED', 'CONFLICT_UNAVAILABLE']);
  }
});

test('a required chain that is missing, contested or too long makes the answer partial or refuses it', async () => {
  const [a, b, big] = [passage('a', text(100)), passage('b', text(100, 'b')), passage('big', text(3000, 'c'))];
  const needed = group('needed', ['big'], { mandatory: true }), other = group('other', ['a']);
  const partial = await selectContext(await small({ candidates: [a, big], groups: [needed, other] }));
  assert.deepEqual([partial.state, partial.problems, partial.evidenceIds, partial.omitted], ['partial', ['MANDATORY_EVIDENCE_MISSING'], ['a'], [{ id: 'big', code: 'CONTEXT_FULL' }]]);
  const nothing = await selectContext(await small({ candidates: [big], groups: [needed] }));
  assert.deepEqual([nothing.state, nothing.problems, nothing.evidenceIds], ['insufficient', ['MANDATORY_EVIDENCE_MISSING', 'NO_COMPLETE_EVIDENCE'], []]);
  const absent = await selectContext(await small({ candidates: [a], groups: [group('needed', ['gone'], { mandatory: true }), other] }));
  assert.deepEqual([absent.state, states(absent)], ['partial', { needed: 'unavailable', other: 'included' }]);
  const contested = await selectContext(await small({ candidates: [a, b], groups: [group('needed', ['a'], { mandatory: true })], contradictions: [{ a: 'a', b: 'unknown' }] }));
  assert.deepEqual([contested.state, states(contested), contested.evidenceIds], ['insufficient', { needed: 'contested' }, []]);
  const crowded = await selectContext(await small({ candidates: [a, big], groups: [group('needed', ['a'], { mandatory: true })], contradictions: [{ a: 'big', b: 'a' }] }));
  assert.deepEqual([crowded.state, states(crowded)], ['insufficient', { needed: 'no_room' }], 'one side alone is not offered');
});

test('a check of access is required even when nobody linked it to a claim', async () => {
  const guard = passage('guard', text(3000), { role: 'guard' }), fact = passage('fact', text(50, 'f'));
  const s = await selectContext(await small({ candidates: [fact, guard], groups: [group('g', ['fact'])] }));
  assert.deepEqual([s.state, s.evidenceIds, states(s)['alone:guard']], ['partial', ['fact'], 'no_room']);
  const fits = await selectContext(await small({ candidates: [fact, { ...guard, ...passage('guard', text(300), { role: 'guard' }) }], groups: [group('g', ['fact'])] }));
  assert.deepEqual([fits.state, fits.evidenceIds], ['complete', ['guard', 'fact']]);
});

test('revoked unlinked guards and constraints in optional claims both leave mandatory gaps', async () => {
  const guard = passage('guard', 'current access rule', { role: 'guard' });
  const constraint = passage('constraint', 'budget maximum is €50', { role: 'constraint' });
  const fact = passage('fact', 'unrelated fact');
  const input = await small({ candidates: [fact, guard, constraint], groups: [group('optional', ['constraint']), group('fact', ['fact'])] });
  const revoked = await selectContext({ ...input, isRevoked: (id) => id === guard.source.id || id === constraint.source.id });
  assert.deepEqual([revoked.state, revoked.evidenceIds, revoked.problems], ['partial', ['fact'], ['MANDATORY_EVIDENCE_MISSING']]);
  assert.equal(states(revoked)['alone:guard'], 'unavailable');
  assert.equal(states(revoked)['alone:constraint'], 'unavailable');
  const duplicate = { ...constraint, id: 'background', role: 'background' as const };
  const tight = await selectContext({ ...input, candidates: [duplicate, ...input.candidates], maxCandidates: 2 });
  assert.deepEqual([...tight.evidenceIds].sort(), ['constraint', 'guard']);
  assert.equal(tight.items.find((item) => item.id === 'constraint')?.trust, 'data');
  assert.equal(tight.omitted.find((item) => item.id === 'background')?.code, 'CANDIDATE_LIMIT');
});

test('a disputed chain is withheld in both strategies when a connected source does not fit', async () => {
  const candidates = [passage('a', 'Approve.'), passage('b', 'Reject.'), passage('c', text(3000)), passage('independent', 'Another fact.')];
  const input = await small({ candidates, groups: [group('decision', ['a']), group('other', ['independent'])], contradictions: [{ a: 'a', b: 'b' }, { a: 'b', b: 'c' }] });
  for (const strategy of ['first-fit', 'packed'] as const) {
    const selected = await selectContext({ ...input, strategy });
    assert.deepEqual(selected.evidenceIds, ['independent']);
    assert.notEqual(states(selected).decision, 'included');
  }
});

test('rights withdrawn while the tokenizer is running withhold the pending selection', async () => {
  const guard = passage('guard', 'current authority', { role: 'guard' });
  const fact = passage('fact', 'an independent fact');
  const input = await small({ candidates: [guard, fact], groups: [group('fact', ['fact'])] });
  let revoked = false;
  const selected = await selectContext({ ...input, isRevoked: (id) => id === guard.source.id && revoked, tokenizer: {
    id: 'fixture', count: async (value) => {
      if (value.includes('current authority')) revoked = true;
      return Buffer.byteLength(value);
    },
  } });
  assert.deepEqual([selected.state, selected.evidenceIds, selected.problems, selected.omitted, states(selected)],
    ['insufficient', [], ['EVIDENCE_CHANGED'], [{ id: 'fact', code: 'SELECTION_INVALIDATED' }, { id: 'guard', code: 'REVOKED' }],
      { 'alone:guard': 'unavailable', fact: 'unavailable' }]);
});

test('evidence of another commit or manifest is never used', async () => {
  const { input } = makeCase('plain', 8192), other = 'c'.repeat(40);
  for (const [over, problem] of [[{ readAt: { ...input.pins, commit: other } }, 'GRAPH_OF_ANOTHER_COMMIT'], [{ pins: { ...input.pins, commit: other }, readAt: { ...input.pins, commit: other } }, 'GRAPH_OF_ANOTHER_COMMIT'], [{ readAt: { ...input.pins, manifest: sha256('older') } }, 'MANIFEST_CHANGED']] as const) {
    const s = await selectContext({ ...input, ...over });
    assert.deepEqual([s.state, s.evidenceIds, s.problems[0], s.groups.some((g) => g.state === 'included')], ['insufficient', [], problem, false]);
  }
  const mixed = await selectContext({ ...input, candidates: [passage('old', 'x', {}, { sourceSha: other }), ...input.candidates] });
  assert.equal(mixed.omitted.find((o) => o.id === 'old')!.code, 'WRONG_COMMIT');
});

test('copies are shown once, and equal text in another file is another fact', async () => {
  const a = passage('a', text(100)), copy = { ...a, id: 'copy' }, elsewhere = passage('elsewhere', text(100));
  const s = await selectContext(await small({ candidates: [a, copy, elsewhere], groups: [group('one', ['copy']), group('two', ['elsewhere'])] }));
  assert.deepEqual([[...s.evidenceIds].sort(), s.omitted, states(s)], [['a', 'elsewhere'], [{ id: 'copy', code: 'DUPLICATE' }], { one: 'included', two: 'included' }]);
});

test('few passages are looked at, and the required ones come first', async () => {
  const many = Array.from({ length: 300 }, (_, i) => passage(`m${i}`, `passage ${i}`)), last = passage('last', 'required');
  const input = await small({ candidates: [...many, last], groups: [group('needed', ['last'], { mandatory: true })], maxCandidates: 10 }, 100_000);
  const s = await selectContext(input);
  assert.deepEqual([s.candidates, s.evidenceIds[0], s.evidenceIds.length], [{ given: 301, considered: 10 }, 'last', 10]);
  assert.equal(s.omitted.filter((o) => o.code === 'CANDIDATE_LIMIT').length, 291);
  await assert.rejects(selectContext({ ...input, candidates: Array.from({ length: 2001 }, (_, i) => ({ ...last, id: `x${i}` })) }), { code: 'SELECTION_INVALID' });
});

test('a required chain is looked at before a more important optional one', async () => {
  const input = await small({ candidates: [passage('a', 'x'), passage('b', 'y')], groups: [group('nice', ['a'], { importance: 100 }), group('needed', ['b'], { mandatory: true, importance: 1 })], maxCandidates: 1 });
  assert.deepEqual((await selectContext(input)).evidenceIds, ['b']);
});

test('chains that share passages: never worth less than taking the passages in order', async () => {
  const next = numbers(11), below = (n: number): number => Math.floor(next() * n);
  let better = 0;
  const base = await small({}, 700);
  for (let round = 0; round < 250; round += 1) {
    const candidates = Array.from({ length: 8 }, (_, i) => passage(`p${i}`, text(20 + below(300), String(i))));
    const groups = Array.from({ length: 7 }, (_, i) => group(`g${i}`, [...new Set([`p${below(8)}`, `p${below(8)}`])], { importance: 1 + below(100), mandatory: i === 0 }));
    const worth = async (strategy: 'packed' | 'first-fit'): Promise<number> => { const s = await selectContext({ ...base, candidates, groups, strategy }); return s.groups.reduce((n, g) => n + (g.state === 'included' ? groups.find((x) => x.id === g.id)!.importance + (g.mandatory ? 1e6 : 0) : 0), 0); };
    const [now, before] = [await worth('packed'), await worth('first-fit')];
    assert.ok(now >= before, `round ${round}: ${now} < ${before}`);
    better += Number(now > before);
  }
  assert.ok(better > 100, `${better} of 250 are better`);
});

test('the count of the whole prompt decides, and it never promises less than the gateway will count', async () => {
  const candidates = ['a', 'b', 'c'].map((id) => passage(id, text(300, id))), groups = candidates.map((c) => group(c.id, [c.id]));
  const input = await small({ candidates, groups }, 700), plain = (t: string): number => Buffer.byteLength(t);
  const joined = await selectContext({ ...input, tokenizer: { id: 'joins', count: (t) => (t.startsWith('Evidence') && t.length > 500 ? plain(t) : Math.ceil(plain(t) * 0.5)) } });
  assert.ok(joined.usage.total <= input.window.contextTokens && joined.evidenceIds.length > 0, 'the whole is longer than its parts');
  const down = await selectContext({ ...input, tokenizer: { id: 'fails', count: (t) => { if (t.includes('aaaa') || t.includes('bbbb') || t.includes('cccc')) throw new Error('down'); return plain(t); } } });
  assert.deepEqual([down.items.map((i) => i.tokens > 300), down.usage.evidence > 600], [[true, true], true]);
  const generous = await selectContext({ ...input, tokenizer: { id: 'generous', count: (t) => Math.max(1, Math.floor(plain(t) / 10)) } });
  assert.ok(generous.usage.evidence >= 900 / 3, 'the router expects a token for each three bytes');
});

test('impossible input is refused, and a tokenizer that lies or fails is not used', async () => {
  const { input } = makeCase('plain', 4096);
  for (const over of [{ candidates: [input.candidates[0]!, input.candidates[0]!] }, { groups: [group('g', [])] }, { groups: [group('g', ['a'], { importance: 0 })] }, { missing: [{ reason: 'x', count: -1 }] }, { window: { ...input.window, contextTokens: 0 } }, { window: { ...input.window, maxOutputTokens: 5000 } }, { maxCandidates: 0 }]) await assert.rejects(selectContext({ ...input, ...over }), { code: 'SELECTION_INVALID' });
  const bound = await selectContext(input);
  for (const count of [() => 0, () => 1e9, () => Number.NaN, () => { throw new Error('down'); }]) { const s = await selectContext({ ...input, tokenizer: { id: 'bad', count } }); assert.deepEqual([s.usage, s.evidenceIds], [bound.usage, bound.evidenceIds]); }
  // It works for the question and then fails: each failed count becomes the bound, so the prompt is still not too long.
  let calls = 0;
  const flaky = await selectContext({ ...input, tokenizer: { id: 'flaky', count: (t) => { calls += 1; if (calls % 3 === 0) throw new Error('down'); return TOKENIZER.count(t); } } });
  assert.ok(flaky.usage.total <= 4096);
  const tiny = await selectContext({ ...input, window: { ...input.window, contextTokens: 700, maxOutputTokens: 100 } });
  assert.deepEqual([tiny.state, tiny.problems.includes('WINDOW_TOO_SMALL'), tiny.evidenceIds], ['insufficient', true, []]);
});

/** A real gateway and ledger, with a scripted model that keeps the prompt it got. */
function gatewayFor(input: SelectionInput, counts: boolean) {
  const clock = new ManualClock(T0), ledger = new BudgetLedger(openDatabase(':memory:', { clock }), { project: PROJECT, policyVersion: POLICY, clock, isAuthentic: () => true });
  ledger.addRateCard(card('cheap', 1));
  const t = task({ taskId: deriveId('task', 'context'), budget: { currency: 'USD', maxCostMicros: 1_000_000, maxInputTokens: 1_000_000, maxOutputTokens: 100_000, maxWallMs: 1_000_000, maxAttempts: 3 } });
  ledger.open({ task: t, maxCalls: 5, decision: decision({ taskId: t.id, id: deriveId('dec', 'context'), decisionType: 'budget', subject: linkTo('subject', t), actions: ['budget.reserve'] }) });
  const model = entry('local-a', { contextTokens: input.window.contextTokens, maxOutputTokens: input.window.maxOutputTokens }), registry = new ModelRegistry();
  registry.register(model); registry.qualify(qualification(model));
  const seen: ChatRequest[] = [], inner = new SyntheticModel(model, () => 'synthetic answer');
  const adapter: ModelAdapter = { managed: true, describe: () => inner.describe(), chat: (r, signal) => { seen.push(r); return inner.chat(r, signal); }, close: () => inner.close(), ...(counts ? { countTokens: async (messages) => messages.reduce((n, m) => n + Number(TOKENIZER.count(m.content)), 0) } : {}) };
  const texts = new Map(input.candidates.map((c) => [c.id, c.text]));
  const gateway = new InferenceGateway({
    policyVersion: POLICY, clock, registry, ledger, authorizer: { authorize: () => ({ allowed: true, reason: 'fixture', humanReviewed: false }), rightsValid: () => true }, adapters: new Map([[model.id, adapter]]), hardwareProfile: MACHINE, capacityBytes: 100,
    evidence: { fetch: async (ids) => ids.map((id) => ({ id, text: texts.get(id)!, contentDigest: sha256(texts.get(id)!), rights: 'permitted' as const, evidenceState: 'observed', sensitivity: 'public' as const })) },
  });
  const run = (evidenceIds: string[], maxEvidenceBytes: number) => gateway.run({
    requestId: 'req-1', taskId: t.id, taskDigest: t.digest as Sha256Digest, idempotencyKey: 'context:request:1', attempt: 1, capability: 'generate', taskClass: 'planning', sensitivity: 'internal', riskTier: 'low', minAcceptedPpm: 500_000, wallMs: 5000,
    input: { kind: 'chat', messages: [{ role: 'system', content: input.window.system }, { role: 'user', content: input.window.question }], output: { kind: 'text' }, evidenceIds, maxEvidenceBytes, maxOutputTokens: input.window.maxOutputTokens, temperatureMilli: 0, seed: 1 },
  });
  return { run, seen };
}

test('the gateway takes a selection as it is, at every size, with and without a tokenizer', async () => {
  for (const variant of VARIANTS) for (const window of WINDOWS) for (const tokenizer of [undefined, TOKENIZER]) {
    const c = makeCase(variant, window, 2, tokenizer), s = await selectContext(c.input), g = gatewayFor(c.input, tokenizer !== undefined);
    const result = await g.run(s.evidenceIds, s.maxEvidenceBytes);
    assert.equal(result.status, 'completed', `${c.name}: ${JSON.stringify(result)}`);
    const texts = new Map(c.input.candidates.map((x) => [x.id, x.text]));
    assert.deepEqual(g.seen[0]!.messages.map((m) => m.content), [c.input.window.system, evidenceMessage(s.evidenceIds.map((id) => ({ id, text: texts.get(id)! }))), c.input.window.question], 'nothing was left out or added');
  }
});

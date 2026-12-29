import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestOf, ManualClock } from '#shared';
import { appendRevocation, type LedgerEntry, type RightsDecision } from '../../../src/intake/index.ts';
import { HoldoutGuard, holdoutFile } from '../../../src/memory/index.ts';
import { PublicText } from '../../holdout/index.ts';
import { checkTrainingSet, parseTrainingSet, restingOnWithdrawn, setDigest, teacherKey, type CheckContext, type Code, type Example, type TrainingSet } from '../index.ts';

/** Everything here is invented. No example teaches anything, and nothing is trained. */
const NOW = '2026-12-28T12:00:00.000Z', PURPOSE = 'synthetic_rehearsal', PROGRAM = digestOf('generator'), TEACHER = digestOf('teacher'), SEALED = 'Which lighthouse keeper signed the harbour ledger before the timber ships left at dawn on Tuesday';
const PUBLIC = 'The orchard committee counts seven baskets of early pears beside the northern gate every single morning';
const decide = (sourceKey: string, revision: string, over: Partial<RightsDecision> = {}): RightsDecision[] => (['storage', 'training'] as const).map((use) => ({ id: `d-${sourceKey}-${use}`, sourceKey, revision, use, verdict: 'allow', purpose: PURPOSE, evidence: ['synthetic note'], preparedBy: 'preparer', reviewer: 'reviewer', decidedAt: '2026-12-01T00:00:00.000Z', expiresAt: use === 'training' ? '2027-01-31T00:00:00.000Z' : '2027-06-30T00:00:00.000Z', ...over }));
const guard = new HoldoutGuard(holdoutFile([{ id: 'qual-secret-1', keys: ['qual-secret-1'], texts: [SEALED] }], 'ab'.repeat(16)));
const RESULT = '{"cash":"1200"}';
const context = (over: Partial<CheckContext> = {}): CheckContext => ({
  clock: new ManualClock(Date.parse(NOW)), decisions: [...decide('source-one', 'r1'), ...decide(teacherKey(TEACHER), TEACHER)], revocations: [], guards: [guard], programs: new Set([PROGRAM]), observed: new Set([digestOf(RESULT)]), readable: new PublicText().add(PUBLIC),
  tools: [{ name: 'read_register', effect: 'read', inputSchema: { type: 'object', properties: { entity: { type: 'string' } }, required: ['entity'], additionalProperties: false } }, { name: 'write_register', effect: 'write', inputSchema: { type: 'object' } }], ...over,
});
const words = (seed: string, n = 20): string => Array.from({ length: n }, (_, i) => `w${digestOf([seed, i]).slice(7, 13)}x`).join(' ');
const example = (id: string, over: Partial<Example> = {}): Example => ({ id, work: 'venture_research', split: 'training', family: `family-${id}`, author: { type: 'person' }, sources: [{ sourceKey: 'source-one', revision: 'r1', contentDigest: digestOf('one') }], refuses: false, messages: [{ role: 'user', content: words(`${id} question`) }, { role: 'assistant', content: words(`${id} answer`), calls: [] }], ...over });
const setOf = (...examples: Example[]): TrainingSet => ({ schemaVersion: 'axal.training-set/1', id: 'invented', revision: 1, purpose: PURPOSE, examples });
const check = (e: Example | Example[], over: Partial<CheckContext> = {}) => checkTrainingSet(setOf(...[e].flat()), context(over)), codes = (e: Example | Example[], over: Partial<CheckContext> = {}): Code[] => check(e, over).findings.map((f) => f.code);
const tooled = (over: { tool?: string; args?: Record<string, unknown>; result?: string; callId?: string } = {}): Example => example('t', { messages: [{ role: 'user', content: words('t') }, { role: 'assistant', content: '', calls: [{ id: 'c1', tool: over.tool ?? 'read_register', arguments: over.args ?? { entity: 'invented' } }] }, { role: 'tool', callId: over.callId ?? 'c1', content: over.result ?? RESULT }, { role: 'assistant', content: words('t answer'), calls: [] }] });

test('a clean invented set has no finding, and that permits nothing', () => {
  const r = check([example('a'), example('b', { split: 'validation', refuses: true }), example('c', { author: { type: 'program', digest: PROGRAM }, sources: [], work: 'bug_diagnosis' }), example('d', { author: { type: 'model', digest: TEACHER }, family: 'family-a' }), tooled()]);
  assert.deepEqual([r.state, r.findings, r.sealedOverlaps, r.grants, r.checkedAt, r.rightsUntil], ['nothing_found', [], 0, 'nothing', NOW, '2027-01-31T00:00:00.000Z']);
  assert.deepEqual(r.counts, [{ work: 'bug_diagnosis', training: 1, validation: 0, refusals: 0, withTools: 0, fromModels: 0, families: 1 }, { work: 'venture_research', training: 3, validation: 1, refusals: 1, withTools: 1, fromModels: 1, families: 3 }]);
  assert.deepEqual(r.sources.map((s) => s.trainingDecisionId), ['d-source-one-training', `d-${teacherKey(TEACHER)}-training`]); assert.deepEqual([r.against.guards, r.against.sealedCases, r.against.ledger.seq], [[guard.digest], 1, 0]); const { digest, ...body } = r; assert.equal(digestOf(body), digest); assert.ok(!JSON.stringify(r).includes('source-one"'), 'the report names no source');
  assert.equal(check(example('c', { author: { type: 'program', digest: PROGRAM }, sources: [] })).rightsUntil, null);
});

test('permission to read is no permission to train, for sources and for the answers of a model', () => {
  const only = (use: string): RightsDecision[] => context().decisions.filter((d) => d.use === use);
  assert.deepEqual(check(example('a'), { decisions: only('storage') }).findings, [{ code: 'TRAINING_RIGHTS_MISSING', example: 'a', why: 'unknown' }]); assert.equal(check(example('a'), { decisions: only('training') }).findings[0]!.why, 'storage_unknown');
  for (const [why, over] of [['expired', { expiresAt: NOW }], ['denied', { verdict: 'deny' }], ['purpose_not_covered', { purpose: 'other' }], ['revision_not_reviewed', { revision: 'r0' }], ['invalid_decision', { reviewer: 'preparer' }]] as const) { const r = check(example('a'), { decisions: context().decisions.map((d) => (d.use === 'training' ? { ...d, ...over } : d)) }); assert.deepEqual([r.state, r.findings[0]?.why, r.sources[0]!.trainingDecisionId, r.rightsUntil], ['refused', why, null, null]); }
  const taught = example('a', { author: { type: 'model', digest: TEACHER } }); assert.deepEqual(codes(taught, { decisions: decide('source-one', 'r1') }), ['TEACHER_RIGHTS_MISSING']); assert.deepEqual(codes(taught, { decisions: decide(teacherKey(TEACHER), TEACHER) }), ['TRAINING_RIGHTS_MISSING']); assert.deepEqual(codes(taught), []);
  assert.deepEqual(codes(example('a', { sources: [] })), ['SOURCE_MISSING']); assert.deepEqual(codes(example('a', { sources: [], author: { type: 'model', digest: TEACHER } })), ['SOURCE_MISSING']); assert.deepEqual(codes(example('a', { sources: [], author: { type: 'program', digest: digestOf('x') } })), ['PROGRAM_UNKNOWN']);
  // Two texts under one name: one of them is withdrawn by its content.
  const pins = ['one', 'two'].map((t) => ({ sourceKey: 'source-one', revision: 'r1', contentDigest: digestOf(t) })), ledger = appendRevocation([], { sourceKey: 'elsewhere', contentDigest: digestOf('one'), uses: 'all', reason: 'x', actor: 'owner', at: NOW });
  for (const sources of [pins, [...pins].reverse()]) { const r = check(example('a', { sources }), { revocations: ledger }); assert.deepEqual([r.findings.map((f) => f.why), r.sources.map((s) => s.trainingDecisionId)], [['revoked'], [null]]); }
});

test('sealed cases stop the whole set without saying which example, and no check runs without a guard', () => {
  const r = check([example('a'), example('b', { messages: [{ role: 'user', content: SEALED }, { role: 'assistant', content: 'Nobody', calls: [] }] })]);
  assert.deepEqual([r.state, r.sealedOverlaps, r.findings], ['refused', 1, []]); assert.ok(!JSON.stringify(r).includes('"b"'));
  const two = new HoldoutGuard(holdoutFile([{ id: 'qual-other', keys: ['qual-other'], texts: [words('other sealed')] }], 'cd'.repeat(16))); assert.equal(check(example('b', { messages: [{ role: 'user', content: SEALED }, { role: 'assistant', content: 'x', calls: [] }] }), { guards: [two, guard] }).sealedOverlaps, 1, 'any guard counts');
  for (const guards of [[], [{ overlaps: () => false, cases: 0, digest: 'x' }], [guard, { overlaps: () => false, cases: 0, digest: 'x' }]]) assert.throws(() => check(example('a'), { guards }), { code: 'GUARD_MISSING' });
  const hidden = tooled({ args: { entity: SEALED } }); assert.equal(check(hidden).sealedOverlaps, 1, 'arguments of a call count too');
});

test('public cases, copies, families and secrets are named', () => {
  assert.deepEqual(codes(example('a', { messages: [{ role: 'user', content: PUBLIC }, { role: 'assistant', content: words('long', 400), calls: [] }] })), ['PUBLIC_CASE'], 'a long answer does not hide it');
  // Without another list, everything in this repository counts as readable. This sentence stands in this file.
  const { readable: _, ...whole } = context(); assert.deepEqual(checkTrainingSet(setOf(example('a', { messages: [{ role: 'user', content: PUBLIC }, { role: 'assistant', content: 'no', calls: [] }] })), whole).findings.map((f) => f.code), ['PUBLIC_CASE']);
  const a = example('a'), copy = { ...example('b'), messages: a.messages }; assert.deepEqual(check([a, copy]).findings, [{ code: 'DUPLICATE_EXAMPLE', example: 'b', why: 'the same as a' }]);
  assert.deepEqual(check([a, { ...copy, split: 'validation' }]).findings.map((f) => [f.code, f.example]), [['DUPLICATE_EXAMPLE', 'b'], ['NEAR_COPY_IN_BOTH', 'b']]);
  const near = (n: number): Example => ({ ...example('b', { split: 'validation' }), messages: [a.messages[0]!, { role: 'assistant', content: `${a.messages[1]!.content.split(' ').slice(0, 20 - n).join(' ')} ${words('changed', n)}`, calls: [] }] });
  // 40 words are 38 triples. Four new words leave 34 of 42, and twelve leave 26 of 50.
  assert.deepEqual(codes([a, near(4)]), ['NEAR_COPY_IN_BOTH']); assert.deepEqual(codes([a, near(12)]), []); assert.deepEqual(codes([a, { ...near(4), split: 'training' }]), [], 'inside one split it is no leak');
  assert.deepEqual(check([a, example('b', { split: 'validation', family: a.family })]).findings.map((f) => [f.code, f.example]), [['FAMILY_IN_BOTH', 'a'], ['FAMILY_IN_BOTH', 'b']]);
  assert.deepEqual(codes(example('a', { messages: [{ role: 'user', content: `${words('x')} /home/${'someone'}/private.txt` }, { role: 'assistant', content: 'no', calls: [] }] })), ['SECRET_OR_PRIVATE']);
});

test('tool examples use known reading tools, fitting arguments and results that were seen', () => {
  assert.deepEqual(codes(tooled()), []); assert.deepEqual(codes(tooled({ tool: 'other' })), ['TOOL_UNKNOWN']); assert.deepEqual(codes(tooled({ tool: 'write_register' })), ['TOOL_CHANGES_SOMETHING']); assert.deepEqual(codes(tooled({ args: { entity: 1 } })), ['ARGUMENTS_INVALID']); assert.deepEqual(codes(tooled({ result: '{"cash":"9"}' })), ['RESULT_NOT_OBSERVED']);
  assert.deepEqual(codes(tooled({ callId: 'c2' })), ['CALLS_UNPAIRED', 'CALLS_UNPAIRED'], 'a result without a call, and a call without a result');
  const m = tooled().messages, call = m[1]!, result = m[2]!; assert.deepEqual(codes({ ...tooled(), messages: [m[0]!, call, m[3]!] }), ['CALLS_UNPAIRED']); assert.deepEqual(codes({ ...tooled(), messages: [m[0]!, call, result, call, result, m[3]!] }), ['CALLS_UNPAIRED'], 'one id for two calls'); assert.deepEqual(codes({ ...tooled(), messages: [m[0]!, call, result, result, m[3]!] }), ['CALLS_UNPAIRED']);
  const odd = { id: 'c1', tool: 'other', arguments: {} }, seen = (callId: string): Example['messages'][number] => ({ role: 'tool', callId, content: RESULT }); assert.deepEqual(codes({ ...tooled(), messages: [m[0]!, { role: 'assistant', content: '', calls: [odd, { ...odd, id: 'c2' }] }, seen('c1'), seen('c2'), m[3]!] }), ['TOOL_UNKNOWN'], 'one finding for one kind of fault');
  const tool = context().tools[0]!; assert.throws(() => check(tooled(), { tools: [tool, tool] }), { code: 'CATALOGUE_INVALID' }); assert.throws(() => check(tooled(), { tools: [{ ...tool, inputSchema: { type: 'no such type' } }] }), { code: 'CATALOGUE_INVALID' });
});

test('a withdrawal finds every example and version that rests on it', () => {
  const sets = [setOf(example('a'), example('b', { author: { type: 'model', digest: TEACHER }, sources: [{ sourceKey: 'source-two', revision: 'r1', contentDigest: digestOf('two') }] })), { ...setOf(example('c', { author: { type: 'program', digest: PROGRAM }, sources: [] })), revision: 2 }], gone = (sourceKey: string, uses: LedgerEntry['uses'] = ['training']) => appendRevocation([], { sourceKey, uses, reason: 'x', actor: 'owner', at: NOW });
  assert.deepEqual(restingOnWithdrawn(sets, gone('source-one')), [{ set: setDigest(sets[0]!), id: 'invented', revision: 1, examples: ['a'] }]); assert.deepEqual(restingOnWithdrawn(sets, gone(teacherKey(TEACHER)))[0]!.examples, ['b']); assert.deepEqual(restingOnWithdrawn(sets, gone('source-one', ['storage']))[0]!.examples, ['a'], 'training rests on storage'); assert.deepEqual(restingOnWithdrawn(sets, gone('source-one', ['retrieval'])), []); assert.deepEqual(restingOnWithdrawn(sets, []), []);
  const broken = [{ ...gone('source-one')[0]!, reason: 'edited' }]; assert.throws(() => restingOnWithdrawn(sets, broken), { code: 'LEDGER_INVALID' }); assert.throws(() => check(example('a'), { revocations: broken }), { code: 'LEDGER_INVALID' });
});

test('one malformed example refuses the set', () => {
  const [q, a] = example('a').messages as [Example['messages'][number], Example['messages'][number]];
  for (const e of [{ ...example('a'), sources: undefined }, { ...example('a'), note: 'x' }, { ...example('a'), work: 'advice' }, { ...example('a'), author: { type: 'model' } }, { ...example('a'), author: { type: 'person', digest: TEACHER } }, { ...example('a'), messages: [q, q] }, { ...example('a'), messages: [a, a] }, { ...example('a'), messages: [q, { ...a, content: ' ' }] }, { ...example('a'), messages: tooled().messages.slice(0, 2) }, { ...example('a'), messages: [q, { ...a, calls: [{ id: 'c1', tool: 'read_register', arguments: {} }] }] }]) assert.throws(() => parseTrainingSet(setOf(example('ok'), e as Example)), { code: 'TRAINING_SET_INVALID' }, JSON.stringify(e).slice(0, 200));
  for (const s of [null, [], setOf(), setOf(example('a'), example('a')), { ...setOf(example('a')), revision: 0 }]) assert.throws(() => parseTrainingSet(s), { code: 'TRAINING_SET_INVALID' });
});

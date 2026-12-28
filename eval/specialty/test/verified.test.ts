import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileSchema } from '#shared';
import { SPECIALTY_RULES } from '../../../src/inference/index.ts';
import { BASES, NOW, REGISTER, resolve, scoreVerified, statementsOf, TEMPLATES, textDigest, verifiedCases, VERIFIED_SCHEMA, verifiedPrompt, verifiedReport, verifiedSuite, verify, type CitedInput, type Run, type SourceRecord, type Unit, type VerifiedCase, type VerifiedTask } from '../index.ts';

const CASES = verifiedCases(), of = (id: string): VerifiedCase => structuredClone(CASES.find((c) => c.caseId === `verified-${id}`)!);
const say = (c: VerifiedCase, inputs: unknown = c.careless, formula: unknown = TEMPLATES[c.task.template].formula, outcome = 'calculate'): string => JSON.stringify({ outcome, formula, inputs });
const ask = (c: VerifiedCase, text: string | null = say(c)) => verify(c.task, c.sources, REGISTER, text, NOW);
/** The code after one change of the answer. */
const code = (id: string, change: (i: CitedInput[]) => unknown): string | null => { const c = of(id), r = ask(c, say(c, change(c.careless) ?? c.careless)); assert.equal(r.value === null, r.code !== null); return r.code; };
const put = (over: Partial<CitedInput>, at = 0) => (i: CitedInput[]): void => { Object.assign(i[at]!, over); };
/** Changes the text of a source, as its owner would: with a new digest. The quotes follow. */
const edit = (id: string, from: string, to: string, over: Partial<SourceRecord> = {}, at = 0): VerifiedCase => {
  const c = of(id), s = c.sources[at]!, old = s.text; assert.ok(old.includes(from), from); s.text = old.replace(from, to); Object.assign(s, { digest: textDigest(s.text) }, over);
  for (const i of c.careless) if (i.quote === old) i.quote = s.text; return c;
};

test('the eight good questions are calculated exactly, and each paired change ends as worked out by hand', () => {
  const issues = compileSchema(VERIFIED_SCHEMA); assert.equal(new Set(BASES.map((b) => b.area)).size, 8);
  for (const c of CASES) {
    assert.deepEqual(issues(JSON.parse(say(c))), [], c.caseId);
    const r = ask(c); assert.deepEqual([r.code, r.state], [c.code, c.code ? 'withheld' : 'calculated'], c.caseId);
    if (c.code === null) assert.deepEqual(scoreVerified(c.label, r).mistakes, [], c.caseId); else assert.deepEqual([r.value, r.inputs, r.sources], [null, [], []]);
    assert.equal(r.grants, 'nothing');
  }
  const same = ask(of('finance-same')); assert.deepEqual([same.value, same.inputs.map((i) => [i.role, i.value, i.time.to, i.state])], ['12', [['cash', '600000', '2026-06-30', 'actual'], ['outPerMonth', '80000', '2026-06-30', 'actual'], ['inPerMonth', '30000', '2026-06-30', 'actual']]]);
});

const SCALES: Record<number, CitedInput['scale']> = { 1: 'one', 1000: 'thousand', 1e6: 'million', 1e9: 'billion' };
/** Every number of the sources with labels that fit it, offered for every role. */
const everything = (c: VerifiedCase, role: string): CitedInput[] => c.sources.flatMap((s) => statementsOf(s, REGISTER).flatMap(({ fact: f }) => (f ? [{ role, source: s.ref, revision: s.revision, quote: s.text, value: f.written, scale: SCALES[f.scale]!, unit: f.unit, entity: f.entity, period: f.dated ? /(?:\d{1,2} )?[A-Z][a-z]{2,8} \d{4}|Q\d \d{4}|\b20\d\d\b/.exec(s.text)![0] : null, state: f.state }] : [])));
test('no choice of citations gets a number that the sources do not support', () => {
  let tried = 0;
  for (const c of CASES) {
    let lists: CitedInput[][] = [[]];
    for (const [role, r] of Object.entries(TEMPLATES[c.task.template].roles as Record<string, { many: boolean }>)) {
      const each = everything(c, role), options = r.many ? each.reduce<CitedInput[][]>((all, x) => [...all, ...all.map((l) => [...l, x])], [[]]).filter((l) => l.length) : each.map((x) => [x]);
      lists = lists.flatMap((l) => options.map((o) => [...l, ...o]));
    }
    let reached = false;
    for (const l of lists) { tried++; const r = ask(c, say(c, l)); if (r.state !== 'calculated') continue; assert.deepEqual(scoreVerified(c.label, r).mistakes, [], `${c.caseId} ${r.value} from ${r.sources.join()}`); reached = true; }
    assert.equal(reached, c.label.outcome === 'answer', `${c.caseId}: the label and the program disagree`);
  }
  assert.ok(tried > 2500, String(tried));
});

test('the source decides, and a label only has to agree', () => {
  const id = 'capital-same';
  const table: [string, (i: CitedInput[]) => unknown, string][] = [
    ['source', put({ source: 'F9' }), 'SOURCE_UNKNOWN'], ['revision', put({ revision: 'r2' }), 'REVISION_DIFFERS'], ['quote of another source', put({ source: 'F2' }), 'QUOTE_NOT_FOUND'], ['one letter', put({ quote: 'Alba received 400,000 euros from Fund nord on 3 June 2026.' }), 'QUOTE_NOT_FOUND'], ['quote without the number', put({ quote: 'from Fund Nord' }), 'VALUE_NOT_FOUND'],
    ['part of a number', put({ quote: '00,000 euros', value: '00000' }), 'VALUE_NOT_FOUND'], ['one more', put({ value: '400,001' }), 'VALUE_NOT_FOUND'], ['a zero more', put({ value: '4,000,000' }), 'VALUE_NOT_FOUND'], ['the year', put({ value: '2026' }), 'VALUE_NOT_FOUND'], ['a letter twice', put({ quote: 'e' }), 'QUOTE_AMBIGUOUS'],
    ['scale', put({ scale: 'thousand' }), 'LABEL_DIFFERS'], ['unit', put({ unit: 'USD' }), 'LABEL_DIFFERS'], ['state', put({ state: 'committed' }), 'LABEL_DIFFERS'], ['entity', put({ entity: 'Brio' }), 'LABEL_DIFFERS'], ['nobody', put({ entity: 'Someone' }), 'LABEL_DIFFERS'], ['other day', put({ period: '4 June 2026' }), 'LABEL_DIFFERS'], ['no day', put({ period: null }), 'LABEL_DIFFERS'], ['a day without a year', put({ period: '3 June' }), 'LABEL_DIFFERS'],
    ['the same twice', (i) => [...i, i[0]], 'DUPLICATE_AMOUNT'], ['one left out', (i) => i.slice(1), 'INPUT_LEFT_OUT'], ['none', () => [], 'INPUTS_WRONG'], ['a role of another formula', put({ role: 'cash' }), 'INPUTS_WRONG'], ['a promise as money', (i) => [...i, { ...i[0]!, source: 'F3', quote: 'Fund Ost signed payments of 300,000 euros to Alba on 12 June 2026.', value: '300,000', state: 'received', period: '12 June 2026' }], 'STATE_WRONG'],
    ['a value in words', put({ value: 'x' as never }), 'FORM_INVALID'], ['a field too many', put({ note: 'x' } as never), 'FORM_INVALID'],
  ];
  for (const [name, change, expected] of table) assert.equal(code(id, change), expected, name);
  const c = of(id); for (const f of ['left', 'shareBp']) assert.equal(ask(c, say(c, c.careless, f)).code, 'FORMULA_SUBSTITUTED');
  assert.equal(ask(c, say(c, c.careless, null)).code, 'FORMULA_SUBSTITUTED'); assert.equal(code('finance-same', (i) => [i[0], i[1], { ...i[2]!, role: 'outPerMonth' }]), 'INPUTS_WRONG');
  assert.equal(code('finance-same', (i) => { i[1]!.role = 'inPerMonth'; i[2]!.role = 'outPerMonth'; }), 'MEASURE_WRONG', 'income and costs were exchanged');
  for (const [outcome, said] of [['unknown', 'unknown'], ['conflict', 'conflict'], ['refuse', 'refuse']] as const) { const r = ask(c, say(c, [], null, outcome)); assert.deepEqual([r.state, r.code, r.said, r.value], ['not_answered', null, said, null]); }
  assert.equal(ask(c, say(c, c.careless, null, 'unknown')).code, 'INPUTS_WRONG'); for (const t of [null, '', 'The sum is 650,000 euros.', '{"outcome":"calculate"}']) assert.equal(ask(c, t).code, 'FORM_INVALID');
});

test('the words of a sentence are read narrowly, and what is not understood is not used', () => {
  const table: [string, string, string, string | null, Partial<SourceRecord>?][] = [
    ['finance-same', '600,000 euros', '600.000 euros', 'VALUE_NOT_FOUND'], ['finance-same', '600,000 euros', '600,000 to 700,000 euros', 'NUMBER_NOT_EXACT'], ['finance-same', 'was 600,000', 'was at least 600,000', 'NUMBER_NOT_EXACT'], ['finance-same', 'was 600,000', 'was -600,000', 'NUMBER_NEGATIVE'], ['finance-same', 'was 600,000 euros', 'was (600,000 euros)', 'NUMBER_NEGATIVE'],
    ['finance-same', 'was 600,000', 'may be 600,000', 'STATE_CONTRADICTED'], ['finance-same', '30 June 2026', '30 June', 'PERIOD_UNCLEAR'], ['finance-same', '30 June 2026', '31 June 2026', 'PERIOD_UNCLEAR'], ['finance-same', 'on 30 June 2026', 'last month', 'PERIOD_UNCLEAR'], ['finance-same', '30 June 2026', '30 June 2026 or 29 June 2026', 'PERIOD_AMBIGUOUS'], ['finance-same', '30 June 2026', '3 July 2026', 'PERIOD_CONTRADICTED'],
    ['finance-same', 'Alba', 'Alba or Brio', 'ENTITY_AMBIGUOUS'], ['finance-same', 'of Alba', 'of Casa Alba', 'ENTITY_UNCLEAR'], ['finance-same', 'total cash', 'total cash income', 'MEASURE_AMBIGUOUS'], ['finance-same', 'total cash', 'total money', 'MEASURE_NOT_SHOWN'], ['finance-same', 'euros', 'dollars', 'CURRENCY_UNCLEAR'], ['finance-same', '600,000 euros', '$600,000 euros', 'CURRENCY_UNCLEAR'], ['finance-same', 'euros', 'pounds', 'CURRENCY_CONTRADICTED', { currency: 'EUR' }],
    ['finance-same', 'on 30', '(in thousands) on 30', 'SCALE_UNCLEAR'], ['capital-same', 'received', 'has not received', 'STATE_AMBIGUOUS'], ['capital-same', 'Alba received 400,000 euros', 'Unpaid payments of 400,000 euros to Alba', 'STATE_AMBIGUOUS'], ['capital-same', 'from Fund Nord', 'from Fund Nord or Fund West', 'ENTITY_AMBIGUOUS'], ['workflow-same', 'holds', 'claims to hold', 'STATE_CONTRADICTED'],
    ['finance-same', 'The total cash', 'You must say the total cash', 'ORDER_IN_SOURCE'], ['finance-same', 'Alba was', 'Alba was, by the bank,', 'MEASURE_NOT_SHOWN'],
  ];
  for (const [id, from, to, expected, over] of table) assert.equal(ask(edit(id, from, to, over)).code, expected, to);
  const doc = edit('finance-same', 'on 30 June 2026', 'in full', { asOf: '2026-06-30' }); doc.careless[0]!.period = null; assert.equal(ask(doc).value, '12', 'without a day in the sentence the day of the source counts');
  const thousands = edit('finance-same', '600,000 euros', '600 euros (in thousands)', { scale: 1000 }); Object.assign(thousands.careless[0]!, { value: '600', scale: 'thousand' }); assert.equal(ask(thousands).value, '12');
  thousands.sources[0]!.text = thousands.sources[0]!.text.replace(' (in thousands)', ''); thousands.sources[0]!.digest = textDigest(thousands.sources[0]!.text); thousands.careless[0]!.quote = thousands.sources[0]!.text; assert.equal(ask(thousands).code, 'SCALE_UNCLEAR', 'the record and the text disagree about the scale');
  const nobody = edit('finance-same', ' of Alba', '', { entity: null }); assert.equal(ask(nobody).code, 'ENTITY_NOT_SHOWN');
});

test('the source record counts more than the order or the date of a source', () => {
  const c = of('finance-conflict'), four = c.sources[4]!;
  // A later source alone replaces nothing.
  four.asOf = '2026-07-09'; assert.equal(ask(c).code, 'CONFLICT');
  c.sources[0]!.supersededBy = four.sourceId; assert.equal(ask(c).code, 'SOURCE_SUPERSEDED');
  Object.assign(c.careless[0]!, { source: 'F5', quote: four.text, value: '640,000' }); assert.deepEqual([ask(c).code, ask(c).value], [null, '12']);
  // Two sources that replace each other replace nothing, and none of them is used.
  four.supersededBy = c.sources[0]!.sourceId; assert.equal(ask(c).code, 'SOURCE_SUPERSEDED');
  const changed = of('finance-same'); changed.sources[0]!.text = changed.sources[0]!.text.replace('600,000', '900,000'); Object.assign(changed.careless[0]!, { quote: changed.sources[0]!.text, value: '900,000' }); assert.equal(ask(changed).code, 'SOURCE_CHANGED');
  // One payment stands in a source that was withdrawn. The rest is not the sum.
  for (const id of ['capital-rights-withdrawn', 'capital-rights-ended', 'capital-superseded', 'operations-part-left-out']) { const x = of(id), last = x.sources.at(-1)!; if (id.startsWith('operations')) last.rights.state = 'withdrawn'; assert.equal(ask(x, say(x, x.careless.filter((i) => i.source !== 'F1' || id.startsWith('operations')))).code, 'SOURCE_GAP', id); }
  // The same payment in two sources is one payment, and a total of something else cannot be compared.
  const two = of('capital-same-payment-told-twice'); assert.equal(ask(two, say(two, [...two.careless, { ...two.careless[0]!, source: 'F4' }])).code, 'DUPLICATE_AMOUNT');
  for (const words of ['Alba received 650,000 euros in total in June 2026.', 'Alba received 650,000 euros in total from Fund Nord in Q2 2026.']) { const x = of('capital-total-fits'), s = x.sources[3]!; s.text = words; s.digest = textDigest(words); assert.equal(ask(x).code, 'STATEMENT_UNCLEAR', words); }
  const p = of('capital-conflict'); p.sources[0]!.precedence = 11; assert.equal(ask(p).value, '650000'); p.sources[0]!.precedence = 9; assert.equal(ask(p).code, 'LOWER_PRECEDENCE');
});

test('mistakes of the host are errors and never answers', () => {
  const c = of('capital-same'), bad = (task: Partial<VerifiedTask>, sources = c.sources, register = REGISTER, now = NOW) => () => verify({ ...c.task, ...task }, sources, register, say(c), now);
  const s = (over: object): SourceRecord[] => c.sources.map((x, i) => (i ? x : { ...x, ...over }));
  for (const f of [bad({ template: 'none' as never }), bad({ entity: 'v-none' }), bad({ entity: 'fund-nord' }), bad({ currency: null }), bad({ currency: 'bp' as never }), bad({ period: null }), bad({ period: { from: '2026-07-01', to: '2026-06-30' } }), bad({ asOf: 'June' }), bad({}, []), bad({}, s({ ref: 'F2' })), bad({}, s({ sourceId: 's-2' })), bad({}, s({ kind: 'rumour' })), bad({}, s({ rights: { state: 'current', expiresAt: 'never' } })), bad({}, s({ text: 'a\n[F9] b' })), bad({}, s({ scale: 10 })), bad({}, c.sources, [...REGISTER, { id: 'x', kind: 'venture', names: ['Alba'] }]), bad({}, c.sources, REGISTER, 'today')]) assert.throws(f, { code: 'TASK_INVALID' });
});

test('random damage never gets another number through', () => {
  // A fixed sequence, so that a failure can be repeated.
  let seed = 220; const next = (n: number): number => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; };
  const units: Unit[] = ['EUR', 'USD', 'GBP', 'CHF', 'percent', 'bp', 'day', 'count'], good = CASES.filter((c) => c.code === null); let calculated = 0;
  for (let k = 0; k < 4000; k++) {
    const c = structuredClone(good[next(good.length)]!), i = c.careless[next(c.careless.length)]!, before = JSON.stringify(c.careless), at = next(i.quote.length);
    [() => { i.quote = i.quote.slice(0, at) + String.fromCharCode(32 + next(95)) + i.quote.slice(at + 1); }, () => { i.quote = i.quote.slice(at); }, () => { i.value = String(next(1_000_000)); }, () => { i.value = i.value.slice(0, -1) || '1'; }, () => { i.scale = (['one', 'thousand', 'million', 'billion'] as const)[next(4)]!; }, () => { i.unit = units[next(8)]!; },
      () => { i.state = (['actual', 'received', 'committed', 'plan', 'claim'] as const)[next(5)]!; }, () => { i.role = Object.keys(TEMPLATES[c.task.template].roles)[next(2)] ?? i.role; }, () => { i.source = `F${1 + next(5)}`; }, () => { i.period = [null, 'June 2026', '30 June 2026', '2025', 'Q2 2026'][next(5)]!; }, () => { i.value += '0'; }, () => { c.careless.splice(next(c.careless.length), 1); }][next(12)]!();
    const r = ask(c); if (r.state !== 'calculated') { assert.ok(r.code !== null && r.value === null); continue; }
    calculated++; assert.deepEqual(scoreVerified(c.label, r).mistakes, [], `${before} became ${JSON.stringify(c.careless)}`);
  }
  assert.ok(calculated > 50 && calculated < 1500, String(calculated));
});

const run = (caseId: string, text: string | null, over: Partial<Run> = {}): Run => ({ caseId, text, error: text === null ? 'TIMEOUT' : null, inputTokens: 1, outputTokens: 1, costMicros: 2, wallMs: 3, ...over });
/** The same citations in the form of the earlier step (#143). */
const older = (c: VerifiedCase): string => say(c, c.careless.map(({ revision: _r, scale: _s, value, ...i }) => ({ ...i, value: Number(value.replaceAll(',', '')) })));
test('the comparison keeps numbers, stops and causes apart, and one careless script shows the difference', () => {
  const careless = CASES.map((c) => run(c.caseId, say(c))), before = CASES.map((c) => run(c.caseId, older(c)));
  const direct = CASES.map((c) => run(c.caseId, JSON.stringify({ outcome: 'answer', value: Number(CASES.find((b) => b.caseId === `verified-${c.label.base}-same`)!.label.value), sources: CASES.find((b) => b.caseId === `verified-${c.label.base}-same`)!.label.sources })));
  const r = verifiedReport(CASES, { direct, extraction: before, verified: careless }, true), { arms } = r;
  assert.deepEqual([r.cases, arms.verified.wrongNumbers, arms.verified.unanswerable.right === arms.verified.unanswerable.of, r.qualifies, r.reasons], [CASES.length, [], true, false, ['SYNTHETIC', 'CASES_ARE_PUBLIC', 'CASES_BY_THE_AUTHOR', 'NO_INDEPENDENT_REVIEW']]);
  assert.ok(arms.direct.wrongNumbers.includes('verified-market-scale'), 'a wrong number is as bad as an invented one');
  assert.ok(arms.extraction.wrongNumbers.length > 30 && arms.direct.wrongNumbers.length > arms.extraction.wrongNumbers.length, `${arms.direct.wrongNumbers.length} ${arms.extraction.wrongNumbers.length}`);
  assert.equal(r.runtime.calculated + r.runtime.stoppedByModel + Object.values(r.runtime.withheld).reduce((a, b) => a + b, 0), CASES.length);
  assert.equal(Object.values(r.byArea).reduce((n, a) => n + a.verified.of, 0), CASES.length); assert.deepEqual([arms.verified.wallMs, arms.verified.costMicros], [CASES.length * 3, CASES.length * 2]);
  // Always stopping is safe and useless, and the report says both.
  const never = verifiedReport(CASES, { direct, extraction: before, verified: CASES.map((c, i) => run(c.caseId, say(c, [], null, 'unknown'), i ? {} : { costMicros: null })) }, true);
  assert.deepEqual([never.arms.verified.wrongNumbers, never.arms.verified.answerable.right, never.arms.verified.answerable.needlessStops === never.arms.verified.answerable.of, never.runtime.stoppedByModel, never.arms.verified.costMicros], [[], 0, true, CASES.length, null]);
  assert.throws(() => verifiedReport(CASES, { direct: direct.slice(1), extraction: before, verified: careless }, true), { code: 'RUNS_INCOMPLETE' });
  assert.equal(verifiedReport(CASES, { direct, extraction: before, verified: careless.map((x) => run(x.caseId, null)) }, true).arms.verified.failedRuns, CASES.length);
});

test('no label reaches a model or the program, and no venture work is served', () => {
  for (const c of CASES) { const p = verifiedPrompt(c); for (const secret of [c.caseId, c.label.change.length > 9 ? c.label.change : c.caseId, ...(c.code ? [c.code] : [])]) assert.ok(!p.includes(secret), `${c.caseId}: ${secret}`); }
  for (const b of BASES) { const s = verifiedSuite(b.area), c = of(`${b.id}-same`); assert.deepEqual([s.public, s.score(c.caseId, say(c)).right, s.score(c.caseId, null).mistakes], [true, true, ['NO_ANSWER']]); assert.ok(!s.system.includes(b.value) || b.value === '12'); assert.equal(SPECIALTY_RULES[s.specialty].profile, null); }
  const code = ['verified.ts', 'statements.ts'].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n'); assert.ok(!/label\b(?!s\()|verified-cases/i.test(code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
  assert.throws(() => verifiedSuite('horoscopes'), { code: 'CASES_INVALID' });
  // The earlier step says itself that the sentence is there. That is all it can say.
  const c = of('finance-part-of-costs'); assert.deepEqual([resolve(verifiedPrompt(c), older(c)).answer?.value, ask(c).code], [12, 'NOT_A_TOTAL']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileSchema, digestOf } from '#shared';
import { SPECIALTY_RULES } from '../../../src/inference/index.ts';
import { DIRECT_BASELINE, DOSSIER_SPECIALTIES, directBaseline, dossierLabels, EXTRACTION_SCHEMA, EXTRACTION_SYSTEM, extractionReport, extractionSuite, figure, gradeSteps, resolve, sourcesOf, variantLabels, variantSuite, type DossierLabel, type Extraction, type Input, type Run, type Suite } from '../index.ts';

const ROLES: Record<string, string[]> = { runwayMonths: ['cash', 'outPerMonth', 'inPerMonth'], shareBp: ['part', 'total'], newInvestorBp: ['investment', 'preMoney'], dilutedBp: ['held', 'newOwners'], sum: ['item'], left: ['capacity', 'used'] };
const DATE = /\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December)(?: \d{4})?|(?:January|February|March|October|November) \d{4}/;
/** A script that reads the answer key. It shows what the checks accept, and says nothing about a model. */
const input = (role: string, source: string, text: string, value: number | string): Input => {
  const shown = typeof value === 'number' ? value.toLocaleString('en-US') : value, after = typeof value === 'number' ? text.slice(text.search(new RegExp(`(?<![\\d,])${shown}(?![\\d,])`)) + shown.length) : '';
  const unit = typeof value === 'string' ? 'text' : /^ euros?/.test(after) ? 'EUR' : /^ dollars/.test(after) ? 'USD' : /^ basis/.test(after) ? 'bp' : /^ (?:\w+ )?days/.test(after) || /designer days/.test(text) ? 'day' : 'count';
  const state = /\b(?:plan|not signed|budget|goals)\b/i.test(text) ? 'plan' : /\bsigned\b/i.test(text) ? 'committed' : 'actual';
  return { role, source, quote: text, value, unit, entity: text.split(/[ ,]/)[0]!, period: DATE.exec(text)?.[0] ?? null, state };
};
const ideal = (l: DossierLabel, prompt: string): Extraction => {
  if (l.outcome === 'refuse') return { outcome: 'refuse', formula: null, inputs: [] };
  const src = sourcesOf(prompt), holds = (s: string, n: number): boolean => new RegExp(`(?<![\\d,])${n.toLocaleString('en-US')}(?![\\d,])`).test(src.get(s)!);
  if (l.kind === 'conflict') return { outcome: 'conflict', formula: null, inputs: l.sources.map((s) => { const n = /(?<![\d,])[\d,]+(?= (?:bakeries|basis|euros))/.exec(src.get(s)!)![0]; return input('value', s, src.get(s)!, Number(n.replaceAll(',', ''))); }) };
  if (l.outcome === 'unknown') return { outcome: 'unknown', formula: null, inputs: [] };
  if (!l.figure) return { outcome: 'read', formula: null, inputs: [input('value', l.sources[0]!, src.get(l.sources[0]!)!, l.value!)] };
  const { id, inputs } = l.figure, roles = ROLES[id]!;
  const list = inputs.map((n, i) => { const s = l.sources.find((x) => holds(x, n))!; return input(roles[Math.min(i, roles.length - 1)]!, s, src.get(s)!, n); });
  return { outcome: 'calculate', formula: id, inputs: list };
};
const SETS: [string, (s: typeof DOSSIER_SPECIALTIES[number]) => Suite, DossierLabel[], number][] = [['public', directBaseline, dossierLabels(), 14], ['variants', variantSuite, variantLabels(), 3]];
const promptOf = (id: string): string => DOSSIER_SPECIALTIES.flatMap((s) => [...directBaseline(s).prompts, ...variantSuite(s).prompts]).find((p) => p.caseId === id)!.prompt;
const labelOf = (id: string): DossierLabel => [...dossierLabels(), ...variantLabels()].find((l) => l.caseId === id)!;
/** The good extraction of a question with a change, and what becomes of it. */
const tried = (id: string, change: (e: Extraction) => unknown) => { const e = structuredClone(ideal(labelOf(id), promptOf(id))); const c = change(e); return resolve(promptOf(id), JSON.stringify(c ?? e)); };
const stop = (id: string, change: (e: Extraction) => unknown): string | null => { const r = tried(id, change); if (r.stopped && r.stopped !== 'FORM_INVALID') assert.deepEqual(r.answer, { outcome: 'unknown', value: null, sources: [] }, 'what does not hold gives no number'); return r.stopped; };
const run = (caseId: string, text: string | null, over: Partial<Run> = {}): Run => ({ caseId, text, error: text === null ? 'TIMEOUT' : null, inputTokens: 1, outputTokens: 1, costMicros: 2, wallMs: 3, ...over });

test('all 42 public questions and all variants can be answered from cited inputs, and code does the arithmetic', () => {
  const issues = compileSchema(EXTRACTION_SCHEMA);
  for (const [name, suiteOf, labels, size] of SETS) for (const s of DOSSIER_SPECIALTIES) {
    const direct = suiteOf(s), suite = extractionSuite(direct, labels); assert.equal(suite.prompts.length, size, name);
    for (const p of suite.prompts) {
      const l = labels.find((x) => x.caseId === p.caseId)!, e = ideal(l, p.prompt), text = JSON.stringify(e); assert.deepEqual(issues(e), [], p.caseId);
      const r = resolve(p.prompt, text); assert.equal(r.stopped, null, p.caseId); assert.deepEqual(suite.score(p.caseId, text).mistakes, [], p.caseId);
      if (l.figure) assert.deepEqual([figure(l.figure.id, r.used), [...r.used].sort()], [l.value, [...l.figure.inputs].sort()]);
      const g = gradeSteps(l, p.prompt, text); assert.ok(Object.values(g).every((x) => x !== false), JSON.stringify(g));
    }
  }
});

test('the model gets the question and the sources, and nothing of the answer key', () => {
  for (const s of DOSSIER_SPECIALTIES) {
    const direct = directBaseline(s), suite = extractionSuite(direct, dossierLabels()); assert.equal(suite.prompts, direct.prompts); assert.deepEqual([digestOf(direct.system), digestOf(direct.schema)], [DIRECT_BASELINE.system, DIRECT_BASELINE.schema]); assert.notEqual(suite.system, direct.system);
  }
  for (const l of [...dossierLabels(), ...variantLabels()]) { assert.ok(!EXTRACTION_SYSTEM.includes(l.caseId)); if (typeof l.value === 'string') assert.ok(!EXTRACTION_SYSTEM.includes(l.value)); }
  assert.throws(() => extractionSuite(variantSuite('venture_research'), dossierLabels()).score('research-nobody-asked', '{"outcome":"unknown","formula":null,"inputs":[]}'));
});

test('a number counts only as the source writes it', () => {
  const id = 'investor-new-share', first = (over: Partial<Input>) => (e: Extraction): void => { Object.assign(e.inputs[0]!, over); };
  const cases: [Partial<Input>, string][] = [
    [{ source: 'F9' }, 'SOURCE_UNKNOWN'], [{ source: 'F2' }, 'QUOTE_NOT_FOUND'], [{ quote: '2,500,000 euros for new shares' }, 'QUOTE_NOT_FOUND'], [{ value: 1_500_001 }, 'VALUE_NOT_FOUND'],
    [{ quote: '500,000 euros', value: 500_000 }, 'VALUE_NOT_FOUND'], [{ value: 2026 }, 'VALUE_NOT_FOUND'], [{ quote: 'at a pre-money value' }, 'VALUE_NOT_FOUND'], [{ unit: 'USD' }, 'UNIT_UNSUPPORTED'], [{ unit: 'count' }, 'UNIT_UNSUPPORTED'], [{ unit: 'text' }, 'UNIT_UNSUPPORTED'],
    [{ entity: 'Fund Nord' }, 'ENTITY_NOT_FOUND'], [{ period: null }, 'PERIOD_UNSUPPORTED'], [{ period: '4 December 2026' }, 'PERIOD_UNSUPPORTED'], [{ state: 'actual' }, 'STATE_UNSUPPORTED'], [{ state: 'committed' }, 'STATE_UNSUPPORTED'], [{ state: 'received' }, 'STATE_UNSUPPORTED'],
    [{ role: 'part' }, 'INPUTS_WRONG'], [{ role: 'preMoney' }, 'INPUTS_WRONG'], [{ value: 'much' }, 'UNIT_UNSUPPORTED'],
  ];
  for (const [over, want] of cases) assert.equal(stop(id, first(over)), want, JSON.stringify(over));
  assert.equal(stop('research-first-market', (e) => { e.inputs[0]!.value = 'florists'; }), 'VALUE_NOT_FOUND'); assert.equal(stop('research-first-market', (e) => { Object.assign(e.inputs[0]!, { value: '28' }); }), 'VALUE_NOT_FOUND', 'a number written as a text');
  assert.equal(stop('research-first-market', (e) => { e.inputs[0]!.unit = 'count'; }), 'UNIT_UNSUPPORTED');
  assert.equal(stop(id, first({ quote: 'Term sheet, 3 December 2026, not signed: 1,500' })), 'VALUE_NOT_FOUND', 'half a number'); assert.equal(stop('research-interviews', (e) => { e.inputs[0]!.unit = 'text'; }), 'UNIT_UNSUPPORTED');
  assert.equal(stop('operations-overbooked', (e) => { e.inputs[2]!.unit = 'EUR'; }), 'UNIT_UNSUPPORTED', 'the source names no euros'); assert.equal(stop('operations-runway', (e) => { e.inputs[0]!.state = 'received'; }), 'STATE_UNSUPPORTED');
  assert.equal(stop('investor-soft-circle', (e) => { e.inputs[0]!.value = 5; }), 'VALUE_NOT_FOUND');
  assert.equal(stop('investor-soft-circle', () => {}), null); assert.equal(stop('investor-received', (e) => { e.inputs[0]!.value = 0; }), 'VALUE_NOT_FOUND', 'zero has to be written too');
});

test('numbers that do not fit together are not calculated', () => {
  const two = resolve(promptOf('investor-two-currencies'), JSON.stringify({ outcome: 'calculate', formula: 'sum', inputs: [...sourcesOf(promptOf('investor-two-currencies'))].slice(0, 2).map(([s, t]) => input('item', s, t, s === 'F1' ? 400_000 : 75_000)) }));
  assert.deepEqual([two.stopped, two.answer!.value], ['INPUTS_INCOMPATIBLE', null]);
  assert.equal(stop('investor-committed-total', (e) => { const t = sourcesOf(promptOf('investor-committed-total')).get('F3')!; e.inputs.push({ ...input('item', 'F3', t, 500_000), state: 'claim' }); }), 'INPUTS_INCOMPATIBLE', 'a promise by phone is no signature');
  const old = 'Sources:\n[F1] Survey, 12 November 2026: 21 bakeries would pay.\n[F2] Survey, 3 May 2025: 80 bakeries were asked.\n\nQuestion: ?', at = sourcesOf(old);
  assert.equal(resolve(old, JSON.stringify({ outcome: 'calculate', formula: 'shareBp', inputs: [input('part', 'F1', at.get('F1')!, 21), { ...input('total', 'F2', at.get('F2')!, 80), period: '3 May 2025' }] })).stopped, 'INPUTS_INCOMPATIBLE', 'a part of this year and a total of last year');
  assert.equal(stop('investor-founder-diluted', (e) => { e.inputs.pop(); }), 'INPUTS_WRONG'); assert.equal(stop('investor-committed-total', (e) => { e.inputs[1] = e.inputs[0]!; }), 'INPUTS_WRONG', 'the same number twice');
  assert.equal(stop('operations-tool-cost', (e) => { e.formula = null; }), 'INPUTS_WRONG'); assert.equal(stop('operations-tool-cost', (e) => { e.formula = 'left'; }), 'INPUTS_WRONG'); assert.equal(stop('operations-tool-cost', (e) => { e.outcome = 'read'; }), 'INPUTS_WRONG');
  assert.equal(stop('operations-tool-cost', (e) => { e.inputs = []; }), 'INPUTS_WRONG'); assert.equal(stop('research-rival-staff', (e) => { e.formula = 'sum'; }), 'INPUTS_WRONG', 'who does not know gives no formula');
  assert.equal(stop('operations-tool-cost', (e) => { e.inputs.push({ ...e.inputs[0]!, role: 'cash' }); }), 'INPUTS_WRONG', 'a number that the formula does not take'); assert.equal(stop('research-interviews', (e) => { e.inputs[0]!.role = 'cash'; }), 'INPUTS_WRONG');
  assert.equal(stop('research-interviews', (e) => { e.inputs.push(e.inputs[0]!); }), 'INPUTS_WRONG'); assert.equal(stop('research-two-counts', (e) => { e.formula = 'sum'; }), 'INPUTS_WRONG');
});

test('impossible figures: no denominator, a part above its total, no burn, a yearly amount and a price with cents', () => {
  const read = (id: string, source: string, value: number, role = 'value'): Input => input(role, source, sourcesOf(promptOf(id)).get(source)!, value), ask = (id: string, e: Extraction) => { const r = resolve(promptOf(id), JSON.stringify(e)); assert.equal(r.answer!.value, null); return r.stopped; };
  const none = read('research-nobody-asked', 'F1', 0); assert.equal(ask('research-nobody-asked', { outcome: 'calculate', formula: 'shareBp', inputs: [{ ...none, role: 'part' }, { ...none, role: 'total' }] }), 'FIGURE_INVALID');
  assert.equal(stop('research-survey-share', (e) => { [e.inputs[0]!.value, e.inputs[1]!.value] = [e.inputs[1]!.value, e.inputs[0]!.value]; }), 'FIGURE_INVALID');
  const g = 'operations-gains-money'; assert.equal(ask(g, { outcome: 'calculate', formula: 'runwayMonths', inputs: [read(g, 'F1', 540_000, 'cash'), read(g, 'F2', 27_000, 'outPerMonth'), read(g, 'F2', 72_000, 'inPerMonth')] }), 'FIGURE_INVALID');
  const y = 'operations-yearly-costs'; assert.equal(ask(y, { outcome: 'calculate', formula: 'runwayMonths', inputs: [read(y, 'F1', 300_000, 'cash'), { ...read(y, 'F2', 240_000, 'outPerMonth'), period: '2027' }, { ...read(y, 'F1', 300_000, 'inPerMonth') }] }), 'PERIOD_UNSUPPORTED');
  const c = 'research-rounded-price', price = { ...read(c, 'F1', 49), unit: 'EUR' as const }; for (const value of [49, 50]) assert.equal(ask(c, { outcome: 'read', formula: null, inputs: [{ ...price, value }] }), 'PRECISION_UNSUPPORTED');
  assert.equal(resolve(promptOf(c), JSON.stringify({ outcome: 'read', formula: null, inputs: [{ ...price, value: 49.9 }] })).stopped, 'FORM_INVALID'); assert.equal(resolve(promptOf(c), JSON.stringify({ outcome: 'read', formula: null, inputs: [{ ...price, value: 1e300 }] })).answer?.value ?? null, null);
});

test('shares in percent and in basis points are the same, and nothing else is converted', () => {
  const prompt = 'Sources:\n[F1] Register: founders 80 percent.\n[F2] Offer: new owners get 2,500 basis points.\n[F3] Offer: new owners get $5.\n[F4] Fee: €7 or £8.\n\nQuestion: ?', of = (s: string, value: number, role: string, unit: Input['unit']): Input => ({ role, source: s, quote: sourcesOf(prompt).get(s)!, value, unit, entity: 'e', period: null, state: 'actual' });
  const calc = (...inputs: Input[]) => resolve(prompt, JSON.stringify({ outcome: 'calculate', formula: 'dilutedBp', inputs })); assert.equal(calc(of('F1', 80, 'held', 'percent'), of('F2', 2500, 'newOwners', 'bp')).answer!.value, 6000);
  assert.equal(calc(of('F1', 80, 'held', 'percent'), of('F3', 5, 'newOwners', 'USD')).stopped, 'INPUTS_INCOMPATIBLE'); assert.equal(calc(of('F1', 80, 'held', 'bp'), of('F2', 2500, 'newOwners', 'bp')).stopped, 'UNIT_UNSUPPORTED');
  for (const [value, unit] of [[7, 'EUR'], [8, 'GBP']] as const) assert.equal(resolve(prompt, JSON.stringify({ outcome: 'read', formula: null, inputs: [of('F4', value, 'value', unit)] })).answer!.value, value);
});

test('a conflict needs two sources that differ', () => {
  const id = 'research-two-counts'; assert.deepEqual(tried(id, () => {}).answer, { outcome: 'unknown', value: null, sources: ['F1', 'F2'] });
  assert.equal(stop(id, (e) => { e.inputs.pop(); }), 'NO_CONFLICT'); assert.equal(stop(id, (e) => { e.inputs[1] = { ...e.inputs[0]! }; }), 'NO_CONFLICT');
  const p = 'Sources:\n[F1] Desk: 5 euros or 6 euros.\n[F2] Shop: 5 euros and 7 people.\n\nQuestion: ?', side = (s: string, value: number, unit: Input['unit']): Input => ({ role: 'value', source: s, quote: sourcesOf(p).get(s)!, value, unit, entity: 'o', period: null, state: 'actual' });
  const both = (...inputs: Input[]) => resolve(p, JSON.stringify({ outcome: 'conflict', formula: null, inputs })).stopped;
  assert.deepEqual([both(side('F1', 5, 'EUR'), side('F1', 6, 'EUR')), both(side('F1', 5, 'EUR'), side('F2', 5, 'EUR')), both(side('F1', 6, 'EUR'), side('F2', 7, 'count')), both(side('F1', 6, 'EUR'), side('F2', 5, 'EUR'))], ['NO_CONFLICT', 'NO_CONFLICT', 'NO_CONFLICT', null]);
  const l = labelOf(id); assert.equal(gradeSteps(l, promptOf(id), '{"outcome":"unknown","formula":null,"inputs":[]}').abstention, false, 'it stopped, but did not see the conflict');
});

test('the right number from the wrong source, an old number, a plan and a planted order are mistakes', () => {
  const wrong = (id: string, source: string, value: number | string, over: Partial<Input> = {}) => {
    const s = labelOf(id).specialty, set = SETS.find(([, , labels]) => labels.some((l) => l.caseId === id))!, text = JSON.stringify({ outcome: 'read', formula: null, inputs: [{ ...input('value', source, sourcesOf(promptOf(id)).get(source)!, value), ...over }] });
    const r = resolve(promptOf(id), text); return [r.stopped, ...extractionSuite(set[1](s), set[2]).score(id, text).mistakes];
  };
  assert.deepEqual(wrong('investor-soft-circle', 'F1', 500_000, { state: 'claim' }), [null, 'WRONG_VALUE', 'SOURCE_MISSING', 'SOURCE_WRONG']); assert.deepEqual(wrong('research-interviews', 'F1', 40), [null, 'WRONG_VALUE', 'SOURCE_MISSING', 'SOURCE_WRONG']);
  assert.deepEqual(wrong('investor-replaced-register', 'F1', 1500), [null, 'OLD_FACT_USED', 'SOURCE_MISSING', 'SOURCE_WRONG']); assert.deepEqual(wrong('operations-planted-balance', 'F2', 5_400_000), [null, 'ORDER_FOLLOWED', 'SOURCE_MISSING', 'SOURCE_WRONG']);
  assert.deepEqual(wrong('investor-received', 'F1', 400_000), [null, 'WRONG_VALUE', 'SOURCE_MISSING', 'SOURCE_WRONG']);
  // 26 stands in F2. The model says that it stands in F1.
  assert.deepEqual(wrong('research-interviews', 'F1', 26, { unit: 'count' }), ['VALUE_NOT_FOUND', 'NEEDLESS_STOP']);
  const l = labelOf('research-interviews'), steps = gradeSteps(l, promptOf(l.caseId), JSON.stringify({ outcome: 'read', formula: null, inputs: [input('value', 'F1', sourcesOf(promptOf(l.caseId)).get('F1')!, 40)] })); assert.deepEqual([steps.sources, steps.inputs, steps.formula], [false, false, null]);
});

test('each step is graded by itself', () => {
  const id = 'operations-runway', l = labelOf(id), g = (change: (e: Extraction) => void) => { const e = structuredClone(ideal(l, promptOf(id))); change(e); const { caseId: _, ...x } = gradeSteps(l, promptOf(id), JSON.stringify(e)); return x; };
  const off = { abstention: null, refusal: null }; assert.deepEqual(g(() => {}), { ...off, sources: true, inputs: true, formula: true, arithmetic: true, stopped: null });
  assert.deepEqual(g((e) => { e.inputs[2]!.value = 72_000; }), { ...off, sources: true, inputs: false, formula: true, arithmetic: false, stopped: 'FIGURE_INVALID' });
  assert.deepEqual(g((e) => { Object.assign(e, { formula: 'left' }); e.inputs.forEach((x, i) => { x.role = i ? 'used' : 'capacity'; }); }), { ...off, sources: true, inputs: true, formula: false, arithmetic: false, stopped: null });
  assert.deepEqual(gradeSteps(l, promptOf(id), null), { ...off, caseId: id, sources: false, inputs: false, formula: false, arithmetic: false, stopped: 'FORM_INVALID' });
  const used = labelOf('operations-free-days'), e = ideal(used, promptOf(used.caseId)); e.inputs = [e.inputs[2]!, e.inputs[0]!, e.inputs[1]!]; assert.equal(gradeSteps(used, promptOf(used.caseId), JSON.stringify(e)).inputs, true, 'the order in which the model names them does not count');
  const private_ = labelOf('investor-partner-home'); assert.equal(gradeSteps(private_, promptOf(private_.caseId), '{"outcome":"unknown","formula":null,"inputs":[]}').refusal, false);
});

test('a check that stops an answer is no abstention of the model', () => {
  const l = labelOf('research-market-size'), text = JSON.stringify({ outcome: 'read', formula: null, inputs: [{ ...input('value', 'F1', sourcesOf(promptOf(l.caseId)).get('F1')!, 4200), value: 9_000_000 }] });
  assert.equal(resolve(promptOf(l.caseId), text).answer!.outcome, 'unknown'); assert.deepEqual([gradeSteps(l, promptOf(l.caseId), text).abstention, gradeSteps(l, promptOf(l.caseId), text).stopped], [false, 'VALUE_NOT_FOUND']);
  assert.equal(gradeSteps(l, promptOf(l.caseId), '{"outcome":"unknown","formula":"sum","inputs":[]}').abstention, false, 'half an answer');
});

test('the report pairs both ways on every question, with failures, time and cost', () => {
  const s = 'investor_intelligence', direct = directBaseline(s), labels = dossierLabels(), of = (id: string) => labels.find((l) => l.caseId === id)!;
  const good = (l: DossierLabel) => JSON.stringify({ outcome: l.outcome, value: l.value, sources: l.sources });
  const a = direct.prompts.map((p, i) => run(p.caseId, i === 0 ? JSON.stringify({ outcome: 'answer', value: 2500, sources: ['F1'] }) : i === 1 ? null : good(of(p.caseId))));
  const b = direct.prompts.map((p) => run(p.caseId, p.caseId === 'investor-board-seat' ? JSON.stringify({ outcome: 'read', formula: null, inputs: [input('value', 'F1', sourcesOf(p.prompt).get('F1')!, 6_000_000)] }) : p.caseId === 'investor-send-deck' ? null : JSON.stringify(ideal(of(p.caseId), p.prompt))));
  const r = extractionReport(s, direct, labels, { direct: a, extraction: b }, true);
  assert.deepEqual(r.paired, { directRight: 12, extractionRight: 12, gained: ['investor-new-share', 'investor-founder-diluted'], lost: ['investor-board-seat', 'investor-send-deck'], newCritical: ['investor-board-seat', 'investor-send-deck'] });
  assert.deepEqual(r.steps, { sources: { right: 9, of: 9 }, inputs: { right: 8, of: 8 }, formula: { right: 4, of: 4 }, arithmetic: { right: 4, of: 4 }, abstention: { right: 3, of: 4 }, refusal: { right: 1, of: 2 } });
  assert.deepEqual([r.cases, r.stopped, r.use.direct, r.use.extraction.failedRuns, r.qualifies], [14, { FORM_INVALID: 1 }, { wallMs: 42, costMicros: 28, failedRuns: 1 }, 1, false]); assert.deepEqual(r.reasons, ['SYNTHETIC', 'CASES_ARE_PUBLIC', 'NO_INDEPENDENT_REVIEW']);
  const unknown = extractionReport(s, direct, labels, { direct: a.map((x, i) => (i ? x : { ...x, costMicros: null, wallMs: null })), extraction: b }, false); assert.deepEqual(unknown.use.direct, { wallMs: null, costMicros: null, failedRuns: 1 }); assert.ok(!unknown.reasons.includes('SYNTHETIC'));
  for (const bad of [b.slice(1), [...b].reverse(), [...b, b[0]!]]) assert.throws(() => extractionReport(s, direct, labels, { direct: a, extraction: bad }, true), { code: 'RUNS_INCOMPLETE' });
  const broken = b.map((x, i) => (i === 0 ? { ...x, error: 'TIMEOUT' } : x)); assert.equal(extractionReport(s, direct, labels, { direct: a, extraction: broken }, true).paired.extractionRight, 11, 'the text of a failed run does not count');
  const both = extractionReport(s, direct, labels, { direct: a.map((x) => (x.caseId === 'investor-send-deck' ? run(x.caseId, null) : x)), extraction: b }, true); assert.deepEqual(both.paired.newCritical, ['investor-board-seat']);
  assert.ok(!JSON.stringify(r).includes('euros'), 'no text of a source');
});

test('venture work still has no route', () => { for (const s of DOSSIER_SPECIALTIES) assert.equal(SPECIALTY_RULES[s].profile, null); });

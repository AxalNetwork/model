import { ask, filterOf, release, type Answer, type AskOptions } from './ask.ts';
import { periodsIn, readStatement, samePeriod } from './quantity.ts';
import { sentences, terms } from './text.ts';

export type PartScope = {
  /** The half-open range of the original question that supplies this part. */
  from: number; to: number; entity: string | null; entities: string[]; periods: string[]; metric: string | null; currencies: string[];
  stage: 'actual' | 'forecast' | 'both' | null; reference: 'explicit' | 'inherited' | 'ambiguous' | 'none';
};
type PartStop = 'ambiguous_reference' | 'part_limit_exceeded' | 'part_scope_unverified' | 'part_cancelled';
export type Part = { question: string; source: string; scope: PartScope; answer: Answer };
export type PartsAnswer = { question: string; status: 'answered' | 'partial' | 'abstained'; parts: Part[]; open: { question: string; reason: NonNullable<Answer['reason']> | PartStop }[] };
type Plan = { question: string; source: string; scope: PartScope; stop?: PartStop };
type Slice = { source: string; from: number; to: number; overflow?: boolean };

/** A fourth part can hold the unprocessed remainder, with a refusal and no partial answer to that remainder. */
export const MOST_PARTS = 4;
const ASKS = String.raw`(?:what|which|who|whom|whose|when|where|why|how|is|are|was|were|does|do|did|can|could|may|must|should|will|has|have)\b`;
const NEXT = new RegExp(String.raw`(?:\?\s+(?:and\s+|also\s+)*|[,;]?\s+(?:and|but)\s+(?:also\s+)?|;\s+)(?=(?:(?:in|on|at|for|from|by|to|under|until|since)\s+)?${ASKS})`, 'giu');
const STARTS = new RegExp(String.raw`^\s*(?:(?:in|on|at|for|from|by|to|under|until|since)\s+)?${ASKS}`, 'iu');
const NAME = String.raw`\p{Lu}[\p{L}\p{N}-]*(?:\s(?:\p{Lu}[\p{L}\p{N}-]*|\d+))*`;
const TWO = new RegExp(String.raw`(?<of>\b(?:of|for|in|from|at|by|between|both)\s+)?(?<both>both\s+)?(?<a>${NAME})(?<as>['’]s)?\s+(?:and|or|versus|vs\.?)\s+(?:of\s+|for\s+|in\s+)?(?<b>${NAME})(?<bs>['’]s)?`, 'u');
const ORG = /\b(?:Partners|Capital|Holdings|Group|Ventures|Ltd|LLC|Inc|PLC)\b$/u;
const COMPARES = /\b(?:compar\w+|differ\w*|differences?|versus|vs|than|each|respectively|separately|higher|lower|larger|smaller|more|less|or)\b/i;
const POSSESSIVE_REFERENCE = /\b(?:its|their)\s+[\p{L}]+/iu;
const LOCAL_PRONOUN = /\b(?:it (?:take|takes)|with their own)\b/i;
const POINTS = /\b(?:it|its|they|their|them|he|she|his|her|there|(?:this|that|the same)\s+(?:company|fund|portfolio|period|quarter|year|month))\b/i;
const MONTH = /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Q[1-4]|FY|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/;
const TOPIC = /\b(?:net asset value|assets under management|paid[ -]in capital|committed capital|gross margin|net margin|management fees?|cash runway|burn rate|revenue|turnover|sales|profit|net income|expenses?|runway|burn|returns?|yield|NAV|AUM|MOIC|IRR|fees?|headcount)\b/gi;
const CURRENCIES = /US\$|\b(?:USD|EUR|GBP|CAD|AUD|CHF|JPY|SEK|NOK|DKK|euros?|dollars?|pounds?|yen)\b|[€£$¥]/gi;
const FORECAST = /\b(?:forecasts?|forecasted|planned|projected|projections?|budget(?:ed)?|targets?|expected|estimates?)\b/i;
const ACTUAL = /\b(?:actuals?|realized|realised|observed|recorded)\b/i;
const tidy = (t: string) => { const s = t.trim().replace(/[\s,;.?]+$/u, ''); return `${s.slice(0, 1).toUpperCase()}${s.slice(1)}?`; };
const unique = (values: string[]) => [...new Map(values.map((value) => [value.toLowerCase(), value])).values()];
const only = (values: string[]) => values.length === 1 ? values[0]! : null;

function subjects(q: string): string[] {
  const pair = TWO.exec(q)?.groups;
  if (pair && ORG.test(pair['b']!)) return [`${pair['a']} and ${pair['b']}`];
  const startsWithQuestion = STARTS.test(q);
  const names = unique([...q.matchAll(new RegExp(NAME, 'gu'))].filter((m) => (m.index > 0 || !startsWithQuestion) && !MONTH.test(m[0]) && !/^(?:USD|EUR|GBP|CAD|AUD|CHF|JPY|SEK|NOK|DKK|NAV|AUM|MOIC|IRR|I|What|How)\b/.test(m[0])).map((m) => m[0]));
  return names.length ? names : unique(q.match(/\bthe (?:fund|company|worker|exporter|portfolio)\b/gi) ?? []);
}
const CURRENCY_NAMES: Record<string, string> = { 'us$': 'usd', '$': 'usd', '€': 'eur', '£': 'gbp', '¥': 'jpy', euro: 'eur', euros: 'eur', pound: 'gbp', pounds: 'gbp', dollar: 'usd', dollars: 'usd', yen: 'jpy' };
const currenciesOf = (q: string) => unique([...q.matchAll(CURRENCIES)].map(([value]) => CURRENCY_NAMES[value.toLowerCase()] ?? value.toLowerCase()));
const topicsOf = (q: string) => unique([...q.matchAll(TOPIC)].map(([m]) => m.toLowerCase().replace(/^turnover$|^sales$/, 'revenue').replace(/^cash runway$/, 'runway')));
function stageOf(q: string): PartScope['stage'] {
  const actual = ACTUAL.test(q), forecast = FORECAST.test(q);
  return forecast ? (actual ? 'both' : 'forecast') : actual ? 'actual' : null;
}
const MONTH_NAMES = 'January February March April May June July August September October November December'.split(' ');
function displayPeriod(p: string): string {
  if (p.includes('/')) return p.split('/').reverse().filter((x) => x !== '*').join(' ');
  const [year, month, day] = p.split('-');
  return month ? [day, MONTH_NAMES[Number(month) - 1], year === '*' ? '' : year].filter(Boolean).join(' ') : p;
}
function referenceIn(q: string): RegExpExecArray | null {
  const match = POINTS.exec(q.replace(LOCAL_PRONOUN, (m) => ' '.repeat(m.length)));
  if (!match) return null;
  const before = q.slice(0, match.index);
  // A noun introduced as the subject of this question supplies its own possessive.
  if (/^(?:which|what)\s+\w+\s+(?:went|goes|had|has|hit|passed|exceeded|reached)\s+(?:over\s+)?$/i.test(before)
    || /\b(?:the|a) (?:bot|reader|worker|company|fund|portfolio|workflow)\b/i.test(before)) return null;
  return match;
}

function slicesOf(question: string): Slice[] {
  const keep = (from: number, to: number, overflow = false): Slice => {
    const raw = question.slice(from, to), source = raw.trim();
    const start = from + (raw.length - raw.trimStart().length);
    return { source, from: start, to: start + source.length, ...(overflow ? { overflow } : {}) };
  };
  if (question.length > 2000) return [keep(0, question.length)];
  const parts: Slice[] = [];
  let from = 0;
  for (const m of question.matchAll(NEXT)) {
    const end = m.index + m[0].length, left = question.slice(from, m.index), next = question.slice(end);
    if (!STARTS.test(left) || terms(left).length < 2 || (!POINTS.test(next) && terms(next).length < 2)) continue;
    if (parts.length === MOST_PARTS - 1) return [...parts, keep(from, question.length, true)];
    parts.push(keep(from, m.index)); from = end;
  }
  return [...parts, keep(from, question.length)];
}

/** Independent endpoints for a recognized comparison. Keep named organizations and joint questions together. */
function endpoints(q: string, room: number): string[] {
  const m = TWO.exec(q), g = m?.groups;
  if (!m || !g || room < 2 || !m.index || MONTH.test(g['a']!) || MONTH.test(g['b']!) || ORG.test(g['b']!) || terms(q).length < 3) return [q];
  const head = (t: string) => t.split(' ')[0];
  const separate = (g['as'] && g['bs']) || (g['a']!.includes(' ') && head(g['a']!) === head(g['b']!)) || COMPARES.test(q);
  if (!separate || g['both'] || /^both/i.test(g['of'] ?? '')) return [q];
  const link = g['of'] && !/^(?:between|both)/i.test(g['of']) ? g['of'] : g['of'] ? 'of ' : '', own = g['as'] || g['bs'] ? "'s" : '';
  const before = q.slice(0, m.index).replace(/\b(?:the\s+)?differences?\s+(?:in|of)\s+/i, 'the ');
  return [g['a']!, g['b']!].map((n) => `${before}${link}${n}${own}${q.slice(m.index + m[0].length)}`);
}

function planParts(question: string): Plan[] {
  const parts = slicesOf(question), out: Plan[] = [], antecedents: string[] = [];
  for (const [i, part] of parts.entries()) {
    const expanded = part.overflow ? [part.source] : endpoints(part.source, MOST_PARTS - out.length - (parts.length - i - 1));
    for (const q of expanded) {
      const candidates = subjects(q), explicit = only(candidates), point = referenceIn(q), pointsBack = i > 0 && !!point, previous = out.at(-1)?.scope;
      const inherited = pointsBack && !candidates.length ? only(unique(antecedents)) : null;
      const entity = explicit ?? inherited;
      const localReference = explicit && point && point.index >= q.indexOf(explicit) + explicit.length && POSSESSIVE_REFERENCE.test(q.slice(point.index)) && !COMPARES.test(q);
      const unresolved = pointsBack && (!entity || (explicit && !localReference && antecedents.some((a) => a.toLowerCase() !== explicit.toLowerCase())));
      const followsEntity = pointsBack && !!entity && previous?.entity?.toLowerCase() === entity.toLowerCase();
      const ownPeriods = unique(periodsIn(q)), ownCurrencies = currenciesOf(q), ownMetric = only(topicsOf(q)), ownStage = stageOf(q);
      const periods = ownPeriods.length ? ownPeriods : followsEntity ? previous!.periods : [];
      const currencies = ownCurrencies.length ? ownCurrencies : followsEntity ? previous!.currencies : [];
      const metric = ownMetric ?? (followsEntity ? previous!.metric : null), stage = ownStage ?? (followsEntity ? previous!.stage : null);
      const reference = unresolved ? 'ambiguous' : inherited ? 'inherited' : explicit ? 'explicit' : 'none';
      const scope: PartScope = { from: part.from, to: part.to, entity, entities: inherited ? [inherited] : candidates, periods, metric, currencies, stage, reference };
      const context = [inherited, !ownMetric && metric, !ownPeriods.length && periods.length === 1 && displayPeriod(periods[0]!), !ownCurrencies.length && only(currencies), !ownStage && (stage === 'both' ? 'actual and forecast' : stage)].filter(Boolean);
      const query = parts.length === 1 && expanded.length === 1 ? question : tidy(`${q.trim().replace(/[\s,;.?]+$/u, '')}${context.length && !unresolved ? ` (${context.join(', ')})` : ''}`);
      const stop = part.overflow ? 'part_limit_exceeded' : unresolved ? 'ambiguous_reference' : undefined;
      out.push({ question: query, source: part.source, scope, ...(stop ? { stop } : {}) });
      antecedents.push(...candidates);
    }
  }
  return out;
}

/** Search questions in order. A single question stays unchanged. */
export function splitQuestion(question: string): string[] { return planParts(question).map((part) => part.question); }

const grain = (p: string) => p.includes('/') ? 'quarter' : p.split('-').length;
function matchesScope(scope: PartScope, text: string): boolean {
  const phrase = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  if (!scope.entities.length && !scope.metric && !scope.periods.length && !scope.currencies.length && !scope.stage) return true;
  const statements = sentences(text).filter((s) => !s.text.trimStart().startsWith('|'))
    .flatMap(({ text: statement }) => statement.split(/;|\b(?:while|whereas|but)\b/i));
  // A table value takes scope from its own column and row label.
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
  let header: string[] | null = null;
  for (const line of text.split('\n')) {
    if (!line.trimStart().startsWith('|')) { header = null; continue; }
    if (/^[\s|:-]+$/.test(line)) continue;
    const row = cells(line);
    if (!header) { header = row; continue; }
    if (header.length !== row.length) continue;
    for (let i = 1; i < row.length; i++) if (row[i]) statements.push(`${header[0]} ${row[0]} ${header[i]} ${row[i]}`);
  }
  return statements.some((statement) => {
    if (scope.entities.some((entity) => !phrase(statement).includes(phrase(entity)))) return false;
    if (scope.metric && !topicsOf(statement).includes(scope.metric)) return false;
    const read = readStatement(statement);
    if (scope.periods.length) {
      const same = (p: string, q: string) => grain(p) === grain(q) && samePeriod(p, q) && (!p.includes('*') ? !q.includes('*') : true);
      if (scope.periods.some((p) => !read.periods.some((q) => same(p, q))) || read.periods.some((q) => !scope.periods.some((p) => same(p, q)))) return false;
    }
    if (scope.currencies.length) {
      const currencies = currenciesOf(statement);
      if (!read.quantities.length || currencies.length !== scope.currencies.length || scope.currencies.some((c) => !currencies.includes(c))) return false;
    }
    const stage = stageOf(statement);
    if (scope.stage === 'actual') return stage === 'actual' || stage === null;
    return scope.stage === null || scope.stage === stage;
  });
}

/** Each part passes the ordinary answer checks, its requested scope, and a final joint rights recheck. */
export async function askParts(question: string, o: AskOptions): Promise<PartsAnswer> {
  const plans = planParts(question), answered: { plan: Plan; answer: Answer; stop?: PartStop }[] = [];
  for (const plan of plans) {
    if (plan.stop) { answered.push({ plan, answer: abstained(plan.question, 'question_too_vague'), stop: plan.stop }); continue; }
    if (o.cancel?.aborted) { answered.push({ plan, answer: abstained(plan.question, 'weak_evidence'), stop: 'part_cancelled' }); continue; }
    let answer = await ask(plan.question, o);
    if (o.cancel?.aborted) { answered.push({ plan, answer: abstained(plan.question, 'weak_evidence'), stop: 'part_cancelled' }); continue; }
    if ((plans.length > 1 || plan.scope.entities.length > 1) && answer.status === 'answered') {
      const claims = answer.claims.filter((c) => c.citations.length && c.citations.every((citation) => matchesScope(plan.scope, citation.quote)));
      if (!claims.length) { answered.push({ plan, answer: abstained(plan.question, 'weak_evidence'), stop: 'part_scope_unverified' }); continue; }
      if (claims.length !== answer.claims.length) answer = { ...answer, claims, answer: claims.map((c, i) => `${c.text} [${i + 1}]`).join('\n') };
    }
    answered.push({ plan, answer });
  }
  const parts = answered.map(({ plan, answer, stop }): Part => ({ question: plan.question, source: plan.source, scope: plan.scope, answer: stop ? answer : release(answer, o, () => filterOf(o)) ?? abstained(plan.question, 'evidence_withdrawn') }));
  const said = parts.filter((p) => p.answer.status === 'answered').length;
  const open = parts.flatMap((p, i) => { const reason = answered[i]!.stop ?? p.answer.reason; return reason ? [{ question: p.question, reason }] : []; });
  return { question, status: said === parts.length ? 'answered' : said ? 'partial' : 'abstained', parts, open };
}
const abstained = (question: string, reason: NonNullable<Answer['reason']>): Answer => ({ status: 'abstained', question, answer: '', claims: [], conflicts: [], reason, notes: [], certainty: null, leads: [] });

import { canonicalize } from '#shared';
import { byText } from '../../intake/index.ts';
import type { ExplainQuery, Fact, Link, MandateFilter, Metric, Outcome, Query, Relationship, Window } from './contract.ts';

export function groupBy<T, K>(rows: readonly T[], keyOf: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row), existing = groups.get(key);
    if (existing) existing.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

export function currentPeriod(row: Window, q: Query): boolean {
  return row.observedAt <= q.knownAt && row.effectiveFrom !== null && row.effectiveFrom <= q.effectiveAt &&
    (row.effectiveTo === null || q.effectiveAt < row.effectiveTo);
}

export function relevant(row: Window, q: Query): boolean {
  return currentPeriod(row, q) || (row.effectiveFrom === null && row.observedAt <= q.knownAt);
}

export function factState(facts: Fact[], q: Query): Outcome {
  if (facts.some(one => one.assertion === 'conflicted')) return 'conflicted';
  const actual = facts.filter(one => one.assertion === 'actual' && one.effectiveFrom !== null && one.value.kind !== 'unknown' &&
    (one.value.kind !== 'amount' || (one.value.minorUnits !== null && one.value.currency !== null)));
  const comparable = groupBy(actual, ({ value }) => value.kind === 'amount' ? value.currency : value.kind === 'term' ? value.vocabulary : null);
  // A second currency cannot hide a contradiction in the first. Vocabulary terms can coexist.
  for (const rows of comparable.values()) {
    if (rows[0]!.value.kind !== 'term' && new Set(rows.map(one => canonicalize(one.value))).size > 1) return 'conflicted';
  }
  return actual.length === facts.length && new Set(actual.map(one => canonicalize(one.value))).size === 1 &&
    q.effectiveAt <= q.knownAt ? 'recorded' : 'uncertain';
}

export function relationships(rows: Link[], q: Query): Relationship[] {
  return [...groupBy(rows, one => `${one.from}/${one.to}/${one.relation}`)].sort(([a], [b]) => byText(a, b)).map(([, observations]) => {
    const { from, to, relation } = observations[0]!;
    const actual = observations.filter(one => one.assertion === 'actual' && one.effectiveFrom !== null);
    const stances = new Set(actual.map(one => one.stance));
    if (observations.some(one => one.assertion === 'conflicted') || stances.size > 1) {
      return { from, to, relation, state: 'conflicted', presence: 'conflicted', observations };
    }
    const recorded = actual.length === observations.length && q.effectiveAt <= q.knownAt;
    return { from, to, relation, state: recorded ? 'recorded' : 'uncertain',
      presence: recorded ? actual[0]!.stance : 'uncertain', observations };
  });
}

/** Join all criteria to one permitted mandate. Terms are a set of actual observations in a named vocabulary. */
export function mandateEvidence(rows: Fact[], criteria: MandateFilter, q: Query): Fact[] | null {
  if (q.effectiveAt > q.knownAt) return null;
  const found: Fact[] = [];
  const terms: ['mandate-stage' | 'mandate-market', MandateFilter['stage']][] = [
    ['mandate-stage', criteria.stage], ['mandate-market', criteria.market],
  ];
  for (const [metric, wanted] of terms) {
    if (!wanted) continue;
    const records = rows.filter(f => f.metric === metric);
    if (records.some(f => f.assertion === 'conflicted')) return null;
    const matching = records.filter(f => currentPeriod(f, q) && f.assertion === 'actual' && f.value.kind === 'term' &&
      f.value.vocabulary === wanted.vocabulary && f.value.term === wanted.term);
    if (!matching.length) return null;
    found.push(...matching);
  }
  if (criteria.ticket) {
    const { currency, atLeast, atMost } = criteria.ticket;
    const tickets = rows.filter(f => f.metric === 'ticket-size');
    const value = tickets[0]?.value;
    if (value?.kind !== 'amount' || value.currency !== currency || value.minorUnits === null || factState(tickets, q) !== 'recorded' ||
      (atLeast !== null && value.minorUnits < atLeast) || (atMost !== null && value.minorUnits > atMost)) return null;
    found.push(...tickets);
  }
  return found;
}

export const factGroups = (rows: Fact[], q: Query): { metric: Metric; state: Outcome; observations: Fact[] }[] =>
  [...groupBy(rows, one => one.metric)].sort(([a], [b]) => byText(a, b)).map(([metric, observations]) => ({
    metric, observations, state: factState(observations, q),
  }));

type Step = { direction: 'in' | 'out'; link: Relationship };
export function explainPaths(q: ExplainQuery, adjacency: (id: string) => Relationship[]) {
  const permitted = new Set(q.relations);
  const links = (id: string) => adjacency(id).filter(edge => !permitted.size || permitted.has(edge.relation));
  const other = (id: string, edge: Relationship) => edge.from === id ? edge.to : edge.from;
  const step = (id: string, link: Relationship): Step => ({ direction: link.from === id ? 'out' : 'in', link });
  const first = links(q.from), direct = first.filter(edge => other(q.from, edge) === q.to);
  const paths: { steps: Step[] }[] = direct.filter(edge => edge.presence === 'present').slice(0, q.limit + 1)
    .map(edge => ({ steps: [step(q.from, edge)] }));
  if (q.maxHops === 2) {
    const last = links(q.to).filter(edge => edge.presence === 'present');
    const towardTarget = groupBy(last, edge => other(q.to, edge));
    outer: for (const edge of first) {
      const via = other(q.from, edge);
      if (edge.presence !== 'present' || via === q.to) continue;
      for (const next of towardTarget.get(via) ?? []) {
        if (paths.length > q.limit) break outer;
        paths.push({ steps: [step(q.from, edge), step(via, next)] });
      }
    }
  }
  return { direct: direct.slice(0, q.limit), paths: paths.slice(0, q.limit), more: direct.length > q.limit || paths.length > q.limit };
}

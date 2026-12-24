/** Two people or agents label the same items without seeing each other. A third settles what they disagree on. */
import { AxalError, digestOf, type Sha256Digest } from '#shared';
import { wilson, type Interval } from './stats.ts';

export interface Grader { id: string; principal: string; session: string; kind: 'human' | 'agent' }
export interface LabelSheet { grader: Grader; itemsDigest: Sha256Digest; labels: Record<string, string>; notes?: Record<string, string> }
export type Independence = 'different_principals' | 'different_sessions' | 'none';

export function independence(a: Grader, b: Grader): Independence {
  if (a.principal !== b.principal) return 'different_principals';
  return a.session !== b.session && a.id !== b.id ? 'different_sessions' : 'none';
}

export interface Agreement {
  items: number;
  agreed: number;
  observed: number;
  interval: Interval | null;
  /** Null when both graders used a single label throughout, because chance agreement is then certain. */
  kappa: number | null;
  disagreements: { item: string; labels: [string, string] }[];
  independence: Exclude<Independence, 'none'>;
}

export function agreement(items: readonly string[], a: LabelSheet, b: LabelSheet, authorSessions: readonly string[] = []): Agreement {
  const digest = digestOf(items);
  if (!items.length) throw new AxalError('NO_ITEMS', 'nothing to compare');
  for (const s of [a, b]) {
    if (s.itemsDigest !== digest) throw new AxalError('SUBJECT_CHANGED', `${s.grader.id} graded a different item list`);
    if (authorSessions.includes(s.grader.session)) throw new AxalError('SELF_REVIEW', `${s.grader.id} is the author of the items`);
    const missing = items.filter((i) => !(i in s.labels));
    if (missing.length || Object.keys(s.labels).length !== items.length) throw new AxalError('INCOMPLETE_LABELS', `${s.grader.id}: ${missing.length} items without a label`);
  }
  const how = independence(a.grader, b.grader);
  if (how === 'none') throw new AxalError('SELF_REVIEW', 'both sheets come from one grader');
  const disagreements = items.filter((i) => a.labels[i] !== b.labels[i]).map((item) => ({ item, labels: [a.labels[item]!, b.labels[item]!] as [string, string] }));
  const n = items.length;
  const agreed = n - disagreements.length;
  const share = (s: LabelSheet, label: string): number => items.filter((i) => s.labels[i] === label).length / n;
  const labels = new Set([...Object.values(a.labels), ...Object.values(b.labels)]);
  const chance = [...labels].reduce((t, l) => t + share(a, l) * share(b, l), 0);
  return { items: n, agreed, observed: agreed / n, interval: wilson(agreed, n), kappa: chance >= 1 ? null : (agreed / n - chance) / (1 - chance), disagreements, independence: how };
}

/** The adjudicator decides every disagreement and nothing else. */
export function adjudicate(items: readonly string[], a: LabelSheet, b: LabelSheet, by: Grader, rulings: Record<string, { label: string; reason: string }>, authorSessions: readonly string[] = []): { final: Record<string, string>; agreement: Agreement } {
  const agreed = agreement(items, a, b, authorSessions);
  if (authorSessions.includes(by.session) || [a, b].some((s) => independence(s.grader, by) === 'none')) throw new AxalError('SELF_REVIEW', 'an adjudicator is neither author nor grader');
  const open = new Set(agreed.disagreements.map((d) => d.item));
  const extra = Object.keys(rulings).filter((i) => !open.has(i));
  if (extra.length) throw new AxalError('OUT_OF_SCOPE', 'a ruling on an item that both graders agreed on');
  const final: Record<string, string> = {};
  for (const i of items) {
    const ruling = rulings[i];
    if (open.has(i) && !ruling?.reason.trim()) throw new AxalError('INCOMPLETE_LABELS', `no reasoned ruling for ${i}`);
    final[i] = ruling ? ruling.label : a.labels[i]!;
  }
  return { final, agreement: agreed };
}

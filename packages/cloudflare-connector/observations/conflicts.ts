import { canonicalize } from '../contracts.ts';
import type { Observation } from './observation.ts';

/**
 * Two observations that cannot both be the whole truth. Nothing is corrected here: a reader has to know that
 * one of them is wrong, late or about something else.
 */
export type Conflict = {
  code:
    | 'READS_DIFFER' // one number for one window, read twice with two results
    | 'LOWER_BOUND_ABOVE_VALUE' // an incomplete read has already seen more than the complete one
    | 'PARTS_ABOVE_TOTAL' // the values of one label add up to more than the total of the same read
    | 'ONLY_LOGS_SHOW_TRAFFIC' // the metric says no request, and the log has events
    | 'ONLY_LOGS_SHOW_ERRORS' // the metric says no error, and the log has some. Handled errors are logged too, so this is a hint
    | 'SAME_ID_DIFFERENT_CONTENT'; // one identifier stands for two records, so nobody knows which one was read
  /** A hint can have a harmless reason. The others cannot. */
  certainty: 'contradiction' | 'hint';
  account: string; resource: string; window: Observation['window']; observations: string[];
};
/** Why a record was compared with nothing. */
export type SetAside = { reason: 'VALUE_INVALID' | 'WINDOW_INVALID' | 'SAMPLING_INVALID' | /** One series in two units or two ways of adding up. Each unit is still compared with itself. */ 'UNITS_MIXED'; observations: string[] };
export type Examined = { conflicts: Conflict[]; /** Records that repeated an earlier one word for word. They are one measurement. */ copies: number; setAside: SetAside[] };

const finite = (n: number | null): boolean => n === null || Number.isFinite(n);
/** The first thing that makes a record unusable, or null. */
function defect({ value, window, sampling }: Observation): SetAside['reason'] | null {
  if (!finite(value.state === 'observed' ? value.value : value.lowerBound)) return 'VALUE_INVALID';
  if (!(Date.parse(window.from) < Date.parse(window.to))) return 'WINDOW_INVALID';
  return sampling.state === 'sampled' && !(Number.isFinite(sampling.interval) && sampling.interval >= 1) ? 'SAMPLING_INVALID' : null;
}
const append = <K, V>(m: Map<K, V[]>, key: K, value: V): void => { const list = m.get(key); if (list) list.push(value); else m.set(key, [value]); };
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Adding fractions leaves a tiny rest, which is no excess. */
const exceeds = (sum: number, total: number): boolean => sum - total > 1e-9 * Math.max(1, Math.abs(total));

type Reading = { o: Observation; id: string; at: string; place: string; labels: string; /** The number, or null. */ value: number | null; /** What was seen at least. */ least: number; exact: boolean };
type Series = { exact: Reading[]; unknown: Reading[]; low: number; high: number };
type Read = { total: Reading[]; /** By label name, then by label value. */ parts: Map<string, Map<string, Reading[]>> };
type Hour = { quiet: Map<string, Reading[]>; logged: Map<string, Reading[]> };
const LOGS = [['ONLY_LOGS_SHOW_TRAFFIC', 'requests', 'log_events', 'contradiction'], ['ONLY_LOGS_SHOW_ERRORS', 'errors', 'error_events', 'hint']] as const;

export const conflictsOf = (observations: readonly Observation[]): Conflict[] => examineReadings(observations).conflicts;

/** Compares readings once each. The answer does not depend on their order or on how often one arrived. */
export function examineReadings(observations: readonly Observation[]): Examined {
  const out: Conflict[] = []; const aside = new Map<SetAside['reason'], string[]>(); let copies = 0;
  const add = (code: Conflict['code'], list: readonly Reading[], certainty: Conflict['certainty'] = 'contradiction'): void => {
    const [first] = list; const ids = [...new Set(list.map((r) => r.id))].sort(compare);
    // Two contents under one identifier have a conflict of their own.
    if (first && (ids.length > 1 || code === 'SAME_ID_DIFFERENT_CONTENT')) out.push({ code, certainty, account: first.o.resource.account, resource: first.o.resource.alias, window: { from: first.o.window.from, to: first.o.window.to }, observations: ids });
  };

  // One entry for each identifier. The text of a record is only needed when its identifier comes back.
  const byId = new Map<string, { list: Observation[]; texts: Set<string> | null }>();
  for (const o of observations) {
    const known = byId.get(o.id);
    if (!known) { byId.set(o.id, { list: [o], texts: null }); continue; }
    known.texts ??= new Set(known.list.map((x) => canonicalize(x))); const text = canonicalize(o);
    if (known.texts.has(text)) copies += 1; else { known.texts.add(text); known.list.push(o); }
  }

  const series = new Map<string, Series>(); const units = new Map<string, Map<string, string[]>>(); const reads = new Map<string, Read>(); const hours = new Map<string, Hour>();
  for (const [id, { list, texts }] of byId) {
    if (list.length > 1 && texts) {
      // The place can differ as well, so the smallest text names it.
      const [first] = [...texts].sort(compare); const o = JSON.parse(first as string) as Observation; add('SAME_ID_DIFFERENT_CONTENT', [{ o, id } as Reading]);
    }
    for (const o of list) {
      const bad = defect(o); if (bad) { append(aside, bad, id); continue; }
      const { resource: r, window: w } = o; const names = Object.keys(o.labels); const place = JSON.stringify([r.account, r.alias, r.environment, r.kind, w.from, w.to]);
      const labels = names.length === 0 ? '[]' : JSON.stringify(Object.entries(o.labels).sort(([a], [b]) => compare(a, b)));
      const value = o.value.state === 'observed' ? o.value.value : null; const least = o.value.state === 'observed' ? o.value.value : o.value.lowerBound ?? 0;
      // An estimate changes from read to read, so two sampled numbers may differ.
      const reading: Reading = { o, id, at: o.freshness.readAt, place, labels, value, least, exact: value !== null && o.sampling.state !== 'sampled' };
      const metric = JSON.stringify([place, o.provenance.template, o.signal, o.metric]); const unit = JSON.stringify([o.unit, o.aggregate]);
      const found = units.get(`${metric} ${labels}`) ?? new Map<string, string[]>(); append(found, unit, id); units.set(`${metric} ${labels}`, found);

      const key = `${metric} ${labels} ${unit}`; const s: Series = series.get(key) ?? { exact: [], unknown: [], low: Infinity, high: -Infinity }; series.set(key, s);
      if (reading.exact) { s.exact.push(reading); s.low = Math.min(s.low, least); s.high = Math.max(s.high, least); } else if (value === null) s.unknown.push(reading);

      if (reading.exact && o.aggregate === 'sum' && names.length < 2) {
        const [name] = names; const one = `${metric} ${unit} ${reading.at}`; const read: Read = reads.get(one) ?? { total: [], parts: new Map() }; reads.set(one, read);
        if (name === undefined) read.total.push(reading); else { const parts = read.parts.get(name) ?? new Map<string, Reading[]>(); read.parts.set(name, parts); append(parts, o.labels[name] as string, reading); }
      }
      if (names.length === 0) for (const [code, ours, theirs] of LOGS) {
        const quiet = o.signal === 'worker.invocations' && o.metric === ours && value === 0; const logged = o.signal === 'worker.log_errors' && o.metric === theirs && least > 0;
        if (!quiet && !logged) continue;
        const hour: Hour = hours.get(place) ?? { quiet: new Map(), logged: new Map() }; hours.set(place, hour); append<string, Reading>(quiet ? hour.quiet : hour.logged, code, reading);
      }
    }
  }

  for (const s of series.values()) {
    if (s.low < s.high) add('READS_DIFFER', s.exact);
    const above = s.exact.length > 0 ? s.unknown.filter((r) => r.least > s.high) : [];
    if (above.length > 0) add('LOWER_BOUND_ABOVE_VALUE', [...above, ...s.exact]);
  }
  for (const { total, parts } of reads.values()) if (total.length > 0) for (const values of parts.values()) {
    // One label value counts once. Where two records disagree, the reading that is kindest to the total decides.
    const smallest = [...values.values()].map((list) => list.reduce((n, r) => Math.min(n, r.least), Infinity)).sort((a, b) => a - b);
    if (exceeds(smallest.reduce((a, b) => a + b, 0), total.reduce((n, r) => Math.max(n, r.least), -Infinity))) add('PARTS_ABOVE_TOTAL', [...total, ...[...values.values()].flat()]);
  }
  for (const { quiet, logged } of hours.values()) for (const [code, , , certainty] of LOGS) {
    const [none, some] = [quiet.get(code), logged.get(code)];
    // A sample can miss everything, so its zero is no proof.
    if (none && some) add(code, [...none, ...some], none.every((r) => r.o.sampling.state === 'sampled') ? 'hint' : certainty);
  }
  for (const found of units.values()) if (found.size > 1) for (const list of found.values()) for (const id of list) append(aside, 'UNITS_MIXED', id);

  const order = (c: Conflict): string => JSON.stringify([c.code, c.observations, c.account, c.resource, c.window.from, c.window.to]);
  return {
    conflicts: out.map((c) => [order(c), c] as const).sort(([a], [b]) => compare(a, b)).map(([, c]) => c), copies,
    setAside: [...aside].sort(([a], [b]) => compare(a, b)).map(([reason, ids]) => ({ reason, observations: [...new Set(ids)].sort(compare) })),
  };
}

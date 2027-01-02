import { createHash, type Hash } from 'node:crypto';
import { AxalError, canonicalize } from '../contracts.ts';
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

type Reading = { o: Observation; id: string; at: string; /** The number, or null. */ value: number | null; /** What was seen at least. */ least: number; exact: boolean };
type Series = { exact: Reading[]; unknown: Reading[]; low: number; high: number };
type Read = { total: Reading[]; /** By label name, then by label value. */ parts: Map<string, Map<string, Reading[]>> };
type Hour = { quiet: Map<string, Reading[]>; logged: Map<string, Reading[]> };
const LOGS = [['ONLY_LOGS_SHOW_TRAFFIC', 'requests', 'log_events', 'contradiction'], ['ONLY_LOGS_SHOW_ERRORS', 'errors', 'error_events', 'hint']] as const;

/** Readings are only ever compared inside one place: one resource of one environment, in one window. */
const placeOf = ({ resource: r, window: w }: Observation): string => JSON.stringify([r.account, r.alias, r.environment, r.kind, w.from, w.to]);

/** What every place adds to. Only identifiers are kept, so a place can be forgotten once it is compared. */
class Findings {
  conflicts: Conflict[] = []; copies = 0; readonly #aside = new Map<SetAside['reason'], string[]>();
  add(code: Conflict['code'], { resource, window }: Observation, list: readonly string[], certainty: Conflict['certainty'] = 'contradiction'): void {
    const ids = [...new Set(list)].sort(compare);
    // Two contents under one identifier have a conflict of their own.
    if (ids.length > 1 || code === 'SAME_ID_DIFFERENT_CONTENT') this.conflicts.push({ code, certainty, account: resource.account, resource: resource.alias, window: { from: window.from, to: window.to }, observations: ids });
  }
  setAside(reason: SetAside['reason'], id: string): void { append(this.#aside, reason, id); }
  /** The smallest text names the place, because the places can differ as well. */
  twoContents(texts: ReadonlySet<string>): void { const o = JSON.parse([...texts].sort(compare)[0] as string) as Observation; this.add('SAME_ID_DIFFERENT_CONTENT', o, [o.id]); }
  /** Forgets what one place said about these identifiers, because all places together name them once. */
  recall(ids: { has(id: string): boolean }): void { this.conflicts = this.conflicts.filter((c) => c.code !== 'SAME_ID_DIFFERENT_CONTENT' || !ids.has(c.observations[0] as string)); }
  done(): Examined {
    const order = (c: Conflict): string => JSON.stringify([c.code, c.observations, c.account, c.resource, c.window.from, c.window.to, c.certainty]);
    return {
      conflicts: this.conflicts.map((c) => [order(c), c] as const).sort(([a], [b]) => compare(a, b)).map(([, c]) => c), copies: this.copies,
      setAside: [...this.#aside].sort(([a], [b]) => compare(a, b)).map(([reason, ids]) => ({ reason, observations: [...new Set(ids)].sort(compare) })),
    };
  }
}

export const conflictsOf = (observations: readonly Observation[]): Conflict[] => examineReadings(observations).conflicts;

/**
 * Compares readings once each. The answer does not depend on their order or on how often one arrived.
 * One place is worked on at a time, so many windows need little more memory than the largest of them.
 */
export function examineReadings(observations: readonly Observation[]): Examined {
  const found = new Findings(); const places = new Map<string, Observation[]>(); const home = new Map<string, Observation[]>(); const twice = new Set<string>();
  for (const o of observations) {
    const place = placeOf(o); let list = places.get(place); if (!list) places.set(place, list = []);
    list.push(o); const first = home.get(o.id); if (!first) home.set(o.id, list); else if (first !== list) twice.add(o.id);
  }
  home.clear();
  for (const [place, list] of places) { places.delete(place); examinePlace(list, found); }
  if (twice.size > 0) { const seen = new Contents(twice); for (const o of observations) seen.take(o); seen.report(found); }
  return found.done();
}

/** Every content of a few identifiers that came back in another place. */
class Contents {
  readonly #texts: Map<string, Set<string>>; size = 0;
  constructor(ids: Iterable<string>) { this.#texts = new Map([...ids].map((id) => [id, new Set()])); }
  take(o: Observation): void { const texts = this.#texts.get(o.id); if (!texts) return; const before = texts.size; texts.add(canonicalize(o)); this.size += texts.size - before; }
  /** False when an identifier no longer has two contents, so the readings changed in between. */
  report(found: Findings): boolean { found.recall(this.#texts); let all = true; for (const texts of this.#texts.values()) if (texts.size > 1) found.twoContents(texts); else all = false; return all; }
}

export type StreamLimits = { /** Readings of one place, and texts of identifiers that came back in another place. */ maxHeld: number; /** Identifiers and places that are remembered to the end. */ maxIndexed: number };
export const STREAM_LIMITS: StreamLimits = { maxHeld: 50_000, maxIndexed: 1_000_000 };
export type StreamStop =
  | 'NOT_GROUPED' // the readings of one place did not follow each other
  | 'TOO_MANY_HELD' | 'TOO_MANY_INDEXED'
  | 'SOURCE_CHANGED'; // the second pass over the source gave something else
/** `partial`: some readings were not compared. What was found is true, and silence about the rest is no good news. */
export type StreamExamined = ({ state: 'complete'; readings: number } & Examined) | { state: 'partial'; reason: StreamStop; /** Readings taken before it stopped. */ readings: number; conflicts: Conflict[] };

/**
 * The answer of `examineReadings` for readings that are not all in memory. All readings of one place have to
 * follow each other. The source is opened a second time only when an identifier came back in another place.
 */
export function examineStream(source: () => Iterable<Observation>, limits: StreamLimits = STREAM_LIMITS): StreamExamined {
  for (const n of [limits.maxHeld, limits.maxIndexed]) if (!Number.isSafeInteger(n) || n < 1) throw new AxalError('LIMIT_INVALID', 'a limit has to be a positive whole number');
  const found = new Findings(); const places = new Set<string>(); const home = new Map<string, number>(); const twice = new Set<string>(); let readings = 0;
  const stop = (reason: StreamStop): StreamExamined => ({ state: 'partial', reason, readings, conflicts: found.done().conflicts });
  let held: Observation[] = []; let open: string | null = null;
  // Reopening can only be necessary for a multi-place source. Use exact serialization in both passes
  // so a same-length change to an unrelated row cannot turn a partial result into a complete one.
  let snapshot: Hash | undefined;
  const addTo = (hash: Hash, o: Observation): void => { hash.update(JSON.stringify(o)).update('\n'); };
  for (const o of source()) {
    const place = placeOf(o);
    if (place !== open) {
      if (open !== null && snapshot === undefined) {
        snapshot = createHash('sha256');
        for (const previous of held) addTo(snapshot, previous);
      }
      examinePlace(held, found); held = [];
      if (places.has(place)) return stop('NOT_GROUPED');
      places.add(place); open = place;
    }
    if (held.length >= limits.maxHeld) return stop('TOO_MANY_HELD');
    const first = home.get(o.id); if (first === undefined) home.set(o.id, places.size); else if (first !== places.size) twice.add(o.id);
    if (home.size + places.size > limits.maxIndexed) return stop('TOO_MANY_INDEXED');
    if (snapshot) addTo(snapshot, o);
    held.push(o); readings += 1;
  }
  examinePlace(held, found); held = [];
  if (snapshot && twice.size > 0) {
    const seen = new Contents(twice); const replay = createHash('sha256'); let again = 0;
    for (const o of source()) {
      if (++again > readings) return stop('SOURCE_CHANGED');
      addTo(replay, o); seen.take(o);
      if (seen.size > limits.maxHeld) return stop('TOO_MANY_HELD');
    }
    if (again !== readings || snapshot.digest('hex') !== replay.digest('hex') || !seen.report(found)) return stop('SOURCE_CHANGED');
  }
  return { state: 'complete', readings, ...found.done() };
}

function examinePlace(observations: readonly Observation[], out: Findings): void {
  const add = (code: Conflict['code'], list: readonly Reading[], certainty?: Conflict['certainty']): void => { const [first] = list; if (first) out.add(code, first.o, list.map((r) => r.id), certainty); };
  // The text of a record is only needed when its identifier comes back.
  const byId = new Map<string, Observation | { list: Observation[]; texts: Set<string> }>();
  for (const o of observations) {
    let known = byId.get(o.id);
    if (!known) { byId.set(o.id, o); continue; }
    if (!('texts' in known)) byId.set(o.id, known = { list: [known], texts: new Set([canonicalize(known)]) });
    const text = canonicalize(o); if (known.texts.has(text)) out.copies += 1; else { known.texts.add(text); known.list.push(o); }
  }

  const series = new Map<string, Series>(); const units = new Map<string, Map<string, string[]>>(); const reads = new Map<string, Read>(); const hour: Hour = { quiet: new Map(), logged: new Map() };
  for (const [id, entry] of byId) {
    if ('texts' in entry && entry.texts.size > 1) out.twoContents(entry.texts);
    for (const o of 'texts' in entry ? entry.list : [entry]) {
      const bad = defect(o); if (bad) { out.setAside(bad, id); continue; }
      const names = Object.keys(o.labels);
      const labels = names.length === 0 ? '[]' : JSON.stringify(Object.entries(o.labels).sort(([a], [b]) => compare(a, b)));
      const value = o.value.state === 'observed' ? o.value.value : null; const least = o.value.state === 'observed' ? o.value.value : o.value.lowerBound ?? 0;
      // An estimate changes from read to read, so two sampled numbers may differ.
      const reading: Reading = { o, id, at: o.freshness.readAt, value, least, exact: value !== null && o.sampling.state === 'unsampled' && o.completeness.state === 'complete' };
      const metric = JSON.stringify([o.provenance.template, o.signal, o.metric]); const unit = JSON.stringify([o.unit, o.aggregate]);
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
        append<string, Reading>(quiet ? hour.quiet : hour.logged, code, reading);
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
  for (const [code, , , certainty] of LOGS) {
    const [none, some] = [hour.quiet.get(code), hour.logged.get(code)];
    // A sample can miss everything, so its zero is no proof.
    if (none && some) add(code, [...none, ...some], none.every((r) => !r.exact) ? 'hint' : certainty);
  }
  for (const found of units.values()) if (found.size > 1) for (const list of found.values()) for (const id of list) out.setAside('UNITS_MIXED', id);
}

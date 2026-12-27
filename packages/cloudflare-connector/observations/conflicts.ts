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
    | 'ONLY_LOGS_SHOW_ERRORS'; // the metric says no error, and the log has some. Handled errors are logged too, so this is a hint
  /** A hint can have a harmless reason. The others cannot. */
  certainty: 'contradiction' | 'hint';
  account: string; resource: string; window: Observation['window']; observations: string[];
};
const place = (o: Observation): string => JSON.stringify([o.resource.account, o.resource.alias, o.resource.environment, o.window.from, o.window.to]);
const labels = (o: Observation): string => JSON.stringify(Object.entries(o.labels).sort());
const seen = (o: Observation): number => (o.value.state === 'observed' ? o.value.value : o.value.lowerBound ?? 0);

export function conflictsOf(observations: readonly Observation[]): Conflict[] {
  const out: Conflict[] = [];
  const add = (code: Conflict['code'], list: Observation[], certainty: Conflict['certainty'] = 'contradiction'): void => { const [o] = list; if (o) out.push({ code, certainty, account: o.resource.account, resource: o.resource.alias, window: o.window, observations: [...new Set(list.map((x) => x.id))].sort() }); };
  const groups = (key: (o: Observation) => string, list: readonly Observation[]): Observation[][] => { const m = new Map<string, Observation[]>(); for (const o of list) m.set(key(o), [...(m.get(key(o)) ?? []), o]); return [...m.values()]; };
  // An estimate changes from read to read, so two sampled numbers may differ.
  for (const same of groups((o) => `${place(o)} ${o.provenance.template} ${o.metric} ${labels(o)}`, observations)) {
    const exact = same.filter((o) => o.value.state === 'observed' && o.sampling.state !== 'sampled'); const values = new Set(exact.map(seen));
    if (values.size > 1) add('READS_DIFFER', exact);
    const above = same.filter((o) => o.value.state === 'unknown' && exact.length > 0 && seen(o) > Math.max(...exact.map(seen)));
    if (above.length > 0) add('LOWER_BOUND_ABOVE_VALUE', [...above, ...exact]);
  }
  for (const read of groups((o) => `${place(o)} ${o.provenance.template} ${o.metric} ${o.freshness.readAt}`, observations.filter((o) => o.aggregate === 'sum' && o.value.state === 'observed' && o.sampling.state !== 'sampled'))) {
    const total = read.find((o) => labels(o) === '[]'); if (!total) continue;
    for (const name of new Set(read.flatMap((o) => Object.keys(o.labels)))) { const parts = read.filter((o) => Object.keys(o.labels).length === 1 && name in o.labels); if (parts.reduce((n, o) => n + seen(o), 0) > seen(total)) add('PARTS_ABOVE_TOTAL', [total, ...parts]); }
  }
  for (const here of groups(place, observations)) {
    const metric = (signal: string, name: string): Observation | undefined => here.find((o) => o.signal === signal && o.metric === name && labels(o) === '[]');
    for (const [code, ours, theirs, certainty] of [['ONLY_LOGS_SHOW_TRAFFIC', 'requests', 'log_events', 'contradiction'], ['ONLY_LOGS_SHOW_ERRORS', 'errors', 'error_events', 'hint']] as const) {
      const [a, b] = [metric('worker.invocations', ours), metric('worker.log_errors', theirs)];
      if (a && b && a.value.state === 'observed' && a.value.value === 0 && seen(b) > 0) add(code, [a, b], certainty);
    }
  }
  return out.sort((a, b) => (`${a.code} ${a.observations.join()}` < `${b.code} ${b.observations.join()}` ? -1 : 1));
}

import { isDeepStrictEqual } from 'node:util';
import { compare, policy, sourceKey, topicPolicy } from './contract.ts';
import type { Datum, Evidence, Request, Source } from './contract.ts';

export type Fact = { key: 'metric' | 'decision'; period: string;
  datum: Extract<Datum, { kind: 'metric' | 'decision' }>; sources: Source[] };
export type Gap = { key: 'metric' | 'decision' | 'goal' | 'availability'; reason: string };
const supportedEvidence = (datum: Datum): datum is Fact['datum'] => datum.kind === 'metric' || datum.kind === 'decision';

export function references(sources: Source[]) {
  return [...new Map(sources.map(({ id, revision, locator }) => [sourceKey({ id, revision, locator }), { id, revision, locator }])).values()]
    .sort((a, b) => compare(sourceKey(a), sourceKey(b)));
}

function head(rows: Evidence[]): Evidence | null {
  const unique = new Map<string, Evidence>();
  for (const row of rows) {
    const duplicate = unique.get(row.id);
    if (duplicate && !isDeepStrictEqual(duplicate, row)) return null;
    unique.set(row.id, row);
  }
  const origins = [...unique.values()].filter(r => r.replaces === null);
  if (origins.length !== 1) return null;
  const successors = new Map<string, Evidence>();
  for (const row of unique.values()) {
    if (row.replaces === null) continue;
    const previous = unique.get(row.replaces);
    if (!previous || previous.knownOn > row.knownOn || successors.has(row.replaces)) return null;
    successors.set(row.replaces, row);
  }
  let current = origins[0]!;
  let visited = 1;
  for (let next = successors.get(current.id); next; next = successors.get(current.id)) {
    current = next;
    visited++;
  }
  return visited === unique.size ? current : null;
}

export function retrieve(rows: Evidence[], query: Request) {
  const facts: Fact[] = [];
  const gaps: Gap[] = [];
  for (const key of ['metric', 'decision'] as const) {
    const streams = new Map<string, Evidence[]>();
    for (const row of rows.filter(r => r.key === key)) {
      const stream = streams.get(row.source.id) ?? [];
      stream.push(row);
      streams.set(row.source.id, stream);
    }
    const heads = [...streams.values()].map(head);
    const active = heads.filter((r): r is Evidence => r !== null && r.datum.kind !== 'withdrawn');
    const fresh = active.filter(r => Date.parse(query.asOf) - Date.parse(r.observedOn) <= policy.evidenceAgeDays * 86_400_000);
    const datum = fresh[0]?.datum;
    const gap = (reason: string) => gaps.push({ key, reason });
    if (heads.includes(null)) gap('Revision history is unresolved.');
    else if (!fresh.length) gap(active.length ? 'The authorized observation is stale.' : 'No current evidence was available within scope.');
    else if (fresh.some(r => r.datum.kind === 'unreadable')) gap('An authorized source could not be read.');
    else if (!datum || !supportedEvidence(datum) || datum.kind !== key || (datum.kind === 'metric'
      && (datum.name !== topicPolicy[query.topic].metric || (datum.name === 'completion-bps' && datum.value > 10_000)))) gap('The observation does not match the requested measure.');
    else if (fresh.some(r => !isDeepStrictEqual(r.datum, datum))) gap('Current authorized observations disagree.');
    else facts.push({ key, period: query.period, datum, sources: references(fresh.map(r => r.source)) });
  }
  return { facts, gaps };
}

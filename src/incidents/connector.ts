/** Host-side adapter. The reusable connector keeps its own observation and operation engines. */
import { AxalError, digestOf } from '#shared';
import { handOver, type ReleaseLink, type Verdict } from '../../packages/cloudflare-connector/automation/index.ts';
import { sameResource, type ReleaseHistory, type ResourceRef } from '../../packages/cloudflare-connector/observations/index.ts';
import { admitResourceObservation, type ResourceObservation } from './resource.ts';

export interface ConnectorImport {
  observations: ResourceObservation[];
  dropped: Record<string, number>;
  refused: Record<string, number>;
  unlinked: Record<string, number>;
  contested: number;
}

export function importConnectorObservations(verdicts: readonly Verdict[], input: {
  project: string; repository: string; histories: readonly ReleaseHistory[]; commits: Readonly<Record<string, ReleaseLink>>;
}): ConnectorImport {
  const out: ConnectorImport = { observations: [], dropped: {}, refused: {}, unlinked: {}, contested: 0 };
  const counts = (bucket: Record<string, number>, entries: Record<string, number>): void => {
    for (const [code, n] of Object.entries(entries)) bucket[code] = (bucket[code] ?? 0) + n;
  };
  const commits = Object.fromEntries(Object.entries(input.commits).filter(([, link]) => link.repository === input.repository));
  for (const verdict of verdicts) {
    const target: ResourceRef = { kind: verdict.resourceKind, alias: verdict.resource, account: verdict.account, environment: verdict.environment };
    const matches = input.histories.filter((history) => history.state === 'read' && history.resource && sameResource(history.resource, target));
    const exact = [...new Map(matches.map((history) => [digestOf(history), history])).values()];
    const histories = exact.length === 1 ? { [`${target.account}/${target.alias}`]: exact[0]! } : {};
    const contested = verdict.contested.length > 0;
    if (contested) out.contested += 1;
    const seen = contested ? { ...verdict, state: 'unknown' as const, reason: 'CONFLICTING' } : verdict;
    const report = handOver([seen], input.project, { releases: histories, commits }, { admit: (value) => {
      const row = admitResourceObservation(value);
      if (!row.ok) throw new AxalError(row.issues[0]!.code, 'connector metadata refused');
      out.observations.push(row.observation);
    } });
    counts(out.dropped, report.dropped);
    counts(out.refused, report.refused);
    counts(out.unlinked, report.unlinked);
  }
  return out;
}

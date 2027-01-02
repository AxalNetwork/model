/**
 * One synthetic incident from the first bad window to recovery, through the real record and engine of #29.
 * The receipt names what happened and which evidence it came from. It proves that the parts fit together, and
 * nothing about a real service.
 *
 *   node --disable-warning=ExperimentalWarning packages/cloudflare-connector/testing/incident-receipt.ts
 */
import { AxalError, digestOf, ManualClock, toUtc } from '#shared';
import { admitResourceObservation, IncidentEngine, type IncidentScope } from '../../../src/incidents/index.ts';
import { correlate, handOver, healthOf, type Correlation, type Health, type ReleaseLink, type ResourceObservation, type Verdict } from '../automation/index.ts';
import { freshness, seal, type ReleaseHistory } from '../observations/index.ts';
import { look, NOW, point, SCENARIOS } from './scenarios.ts';

const HOUR = 3_600_000;
export type IncidentReceipt = {
  schemaVersion: 'axal.cloudflare.incident-receipt/1'; evidence: 'synthetic';
  incident: string; class: string; subject: { account: string; resource: string; environment: string };
  steps: { at: string; health: Health['state']; engine: string; observations: string[] }[];
  correlation: Correlation; release: ReleaseLink | null;
  /** What a synthetic run can never give. */
  pending: readonly ['external-incident', 'independent-reviewer'];
  digest: string;
};
/** Bad, then unread, then good twice. The unread hour must neither close the incident nor make the service healthy. */
export function incidentReceipt(): IncidentReceipt {
  const scenario = SCENARIOS.find((s) => s.id === 'reg-1'); if (!scenario?.releases) throw new AxalError('SCENARIO_MISSING', 'the scenario is gone');
  const base = scenario.releases['dev-account/site-dev']; const resource = scenario.observations[0]?.resource;
  if (base?.state !== 'read' || !resource) throw new AxalError('SCENARIO_MISSING', 'the history is gone');
  const history: ReleaseHistory = { ...base, resource };
  const releases = { ...scenario.releases, 'dev-account/site-dev': history };
  const commits = { ver_b: { repository: 'AxalNetwork/StudioOS', releaseSha: 'b'.repeat(40), evidenceDigest: digestOf('synthetic deployment record') } };
  const admit = (o: ResourceObservation): void => { const r = admitResourceObservation(o); if (!r.ok) throw new AxalError(r.issues[0]?.code ?? 'INVALID', 'the shared record was refused'); };
  const required = ['worker.error_share', 'worker.exceeded_resources'].map((rule) => ({ account: 'dev-account', resource: 'site-dev', environment: 'development' as const, rule }));
  const clock = new ManualClock(NOW); let engine: IncidentEngine | null = null; const steps: IncidentReceipt['steps'] = [];
  const step = (verdicts: Verdict[], hour: number): ResourceObservation[] => {
    const { sent, refused, dropped } = handOver(verdicts, 'p', { releases, commits }, { admit }); if (Object.keys({ ...refused, ...dropped }).length > 0) throw new AxalError('OBSERVATION_LOST', 'a reading was not sent');
    engine ??= new IncidentEngine({ clock, scope: { repository: 'AxalNetwork/StudioOS', services: {}, resources: [{ kind: 'resource', project: 'p', account: 'dev-account', resource: 'site-dev', resourceKind: 'worker', environment: 'development' }] } satisfies IncidentScope });
    engine.ingest(sent.map((o) => { const r = admitResourceObservation(o); if (!r.ok) throw new AxalError('OBSERVATION_LOST', 'a reading was not sent'); return r.observation; }));
    steps.push({ at: toUtc(NOW + hour * HOUR), health: healthOf(required, verdicts).state, engine: engine.resources().map((r) => r.state).sort().join(','), observations: sent.map((o) => o.evidenceDigest).sort() });
    return sent;
  };
  const hour = (h: number, errors: number | null): Verdict[] => { clock.advance(HOUR); const at = (metric: string, value: number, labels = {}) => point({ signal: 'worker.invocations', metric, resource: 'site-dev', value: errors === null ? { state: 'unknown', reason: 'gaps', lowerBound: null } : value, labels }, NOW + h * HOUR); return look({ observations: [at('requests', 5_000), at('errors', errors ?? 0), at('requests', 0, { status: 'exceededResources' })] }, NOW + h * HOUR).verdicts; };

  const { verdicts, incidents } = look(scenario); const [incident] = incidents; if (!incident) throw new AxalError('SCENARIO_MISSING', 'the scenario has no incident');
  const earlier = [2, 3, 4].flatMap((h) => {
    const cutoff = NOW - (h - 1) * HOUR;
    const observations = scenario.observations.filter((o) => o.window.to <= toUtc(cutoff)).map((o) =>
      seal({ ...o, freshness: freshness(Date.parse(o.window.to), o.window.to, HOUR) }));
    return look({ observations }, cutoff).verdicts;
  });
  const first = step(verdicts, 0); step(hour(1, null), 1); step(hour(2, 5), 2); step(hour(3, 4), 3);
  const body = { schemaVersion: 'axal.cloudflare.incident-receipt/1' as const, evidence: 'synthetic' as const, incident: incident.id, class: incident.class, subject: { account: incident.account, resource: incident.resource, environment: incident.environment }, steps, correlation: correlate(incident, history, earlier), release: first.find((o) => o.signal === 'worker-errors')?.release ?? null, pending: ['external-incident', 'independent-reviewer'] as const };
  return { ...body, digest: digestOf(body) };
}
if (import.meta.main) console.log(JSON.stringify(incidentReceipt(), null, 1));

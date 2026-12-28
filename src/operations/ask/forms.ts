/**
 * Questions about one request, one file or one failure. Each form is fixed, so the same words always run the same rule.
 * Nothing here is a model, and no sentence is made from the text of the repository.
 */
import { answerQuestion, type EngineeringAnswer } from '../../graph/index.ts';
import { IncidentEngine, type IncidentScope } from '../../incidents/index.ts';
import { readPrivate } from '../../intake/index.ts';
import type { SourceRef } from '../../mirror/index.ts';
import { ventureAnalysis, type PermissionQuestion } from '../../planner/index.ts';
import { routeChecks, traceWorkflow, type WorkflowTrace } from '../../workflows/map/index.ts';
import { Abstain, type Host } from './host.ts';
import type { Claim, Place, QuestionAnswer, ReasonCode } from './result.ts';

export type Found = Pick<QuestionAnswer, 'claims' | 'unresolved' | 'limitations'> & { reasons: ReasonCode[]; observedAt: string | null };
type Form = { id: string; example: string; pattern: RegExp; run(host: Host, match: string[]): Promise<Found> };

const REQUEST = '(GET|POST|PUT|PATCH|DELETE)\\s+(/\\S*)';
const place = (r: SourceRef): Place => ({ kind: 'source', path: r.path, startLine: r.startLine, endLine: r.endLine, commit: r.commit, blob: r.blob });
const fact = (text: string, ...refs: SourceRef[]): Claim => ({ text, kind: 'source_fact', evidenceState: 'observed', places: refs.map(place) });
const found = (claims: Claim[], unresolved: Found['unresolved'] = [], limitations: string[] = []): Found => ({ claims, unresolved, limitations, reasons: [], observedAt: null });
const unknowns = (t: WorkflowTrace): Found['unresolved'] => t.unknowns.map((u) => ({ what: u.what, count: u.count }));
const SOURCE_ONLY = 'This is read from source at one commit. It does not show what is deployed, or that a request was made.';

async function traced(host: Host, method: string, path: string, make: (t: WorkflowTrace, request: string) => Found): Promise<Found> {
  const entry = { method: method.toUpperCase(), path };
  let trace: WorkflowTrace;
  try { trace = await traceWorkflow(entry, { graph: host.graph, source: host.source }); } catch (error) {
    if ((error as { code?: string }).code !== 'WORKFLOW_ROUTE_UNKNOWN') throw error;
    const { gaps } = host.graph.route(entry.method, path);
    return found([], gaps.map((g) => ({ what: g.reason, count: g.count })));
  }
  return make(trace, `${entry.method} ${trace.route.path}`);
}

const ASKS: Record<PermissionQuestion, string> = { session: 'a signed-in session', role: 'the role', person: 'the person', project: 'membership of the project or venture', sponsor: 'the sponsor' };

export const FORMS: readonly Form[] = [
  {
    id: 'request-worker', example: 'Which Worker handles POST /api/ventures/1/stage?', pattern: new RegExp(`^which worker (?:handles|serves|answers|receives) (?:the )?(?:frontend )?(?:request )?${REQUEST}$`, 'i'),
    run: (host, [method, path]) => traced(host, method!, path!, (t, request) => {
      const app = host.graph.endpoints(t.route.path).results.find((e) => e.route === t.route.id)?.app.split('#')[0];
      // A Worker configuration that names this module as its entry.
      const configs = host.manifest.entries.filter((e) => e.language === 'toml' && e.exclusion === null).flatMap((e) => host.graph.outgoing(e.path, ['binds']).results.filter((b) => b.reason === 'Worker entry module' && b.to === app).map((b) => ({ b, unit: e.unit })));
      return found([
        ...configs.map(({ b, unit }) => fact(`${b.from}${unit ? ` (deployable unit ${unit})` : ''} declares the Worker that holds this route: ${b.label}`, b.ref)),
        fact(`${request} is answered by ${t.route.id}`, t.route.ref),
        ...t.frontend.map((s) => fact(s.distance === 0 ? `${s.symbol} sends this request` : `${s.symbol} leads to it, ${s.distance} step${s.distance === 1 ? '' : 's'} away`, s.ref)),
      ], [...(configs.length === 1 ? [] : [{ what: `${configs.length} Worker configurations name this application`, count: 1 }]), ...host.graph.route(method!, path!).gaps.map((g) => ({ what: g.reason, count: g.count }))], [SOURCE_ONLY]);
    }),
  },
  {
    id: 'request-tables', example: 'Which D1 tables are involved in POST /api/ventures/1/stage?', pattern: new RegExp(`^(?:which|what) (?:d1 )?tables (?:are involved in|are used by|does|do) ${REQUEST}?(?: (?:use|read|write|touch|change))?$`, 'i'),
    run: (host, [method, path]) => traced(host, method!, path!, (t, request) => found(
      t.effects.filter((e) => (e.kind === 'read' || e.kind === 'write') && e.target !== null).map((e) => fact(`${request} ${e.kind === 'write' ? `writes (${e.op})` : 'reads'} table ${e.target}${e.kind === 'write' && e.set.length ? `, columns ${e.set.join(', ')}` : ''}${e.conditional ? ', only in some cases' : ''}, in ${e.in}`, e.ref)),
      [...t.effects.filter((e) => (e.kind === 'read' || e.kind === 'write') && e.target === null).map(() => ({ what: 'a statement builds its table name at run time', count: 1 })), ...unknowns(t)], [SOURCE_ONLY]))
  },
  {
    id: 'request-permissions', example: 'Which permissions protect POST /api/ventures/1/stage?', pattern: new RegExp(`^(?:which|what) (?:permissions?|checks|guards) (?:protects?|guards?|cover|apply to) (?:the )?(?:venture )?(?:workflow )?${REQUEST}$`, 'i'),
    run: (host, [method, path]) => traced(host, method!, path!, (t, request) => {
      const a = ventureAnalysis({ request: t.entry, repository: t.repository, commit: t.commit, trace: t, plan: null, knowledge: [], project: host.config.project });
      const refs = new Map(t.guards.map((g) => [`${g.ref.path}:${g.ref.startLine}`, g.ref]));
      return found([
        ...a.permissions.filter((p) => p.places.length).map((p) => fact(`${request}: ${ASKS[p.question]} is ${p.state === 'checked' ? 'checked' : 'looked at, but the check is not proven for every request'}. ${p.why[0]!.toUpperCase()}${p.why.slice(1)}${p.compares.length ? `. It compares ${p.compares.join('; ')}` : ''}`, ...p.places.map((x) => refs.get(`${x.path}:${x.line}`)!))),
        ...t.guards.map((g) => fact(`${g.in} refuses with ${g.status}${g.code ? ` ${g.code}` : ''} (${g.kind})`, g.ref)),
      ], [...a.permissions.filter((p) => p.state === 'not_seen').map((p) => ({ what: `no check of ${ASKS[p.question]} was found`, count: 1 })), ...a.uncertain.map((what) => ({ what: what.replace(/ \(1\)$/, ''), count: 1 }))],
      [SOURCE_ONLY, 'It says which checks the code holds. It does not say that somebody has or lacks access.']);
    }),
  },
  {
    id: 'request-tests', example: 'Which tests should an engineer inspect for POST /api/ventures/1/stage?', pattern: new RegExp(`^(?:which|what) tests should (?:an engineer|i|we|someone) (?:inspect|read|run|look at) for ${REQUEST}$`, 'i'),
    run: (host, [method, path]) => traced(host, method!, path!, (t, request) => found(
      t.tests.map((x) => fact(`${x.path} reaches ${request} ${x.relation === 'direct' ? 'directly' : 'through other files'}`, x.ref)),
      t.tests.length ? [] : [{ what: 'no test reaches this route by its imports', count: 1 }], [SOURCE_ONLY, 'A test that is listed may still not check this behaviour. No test was run.']))
  },
  { id: 'failure', example: 'What evidence explains the failure of example-studio?', pattern: /^what (?:evidence )?explains (?:the|this) (?:last |latest )?(?:operational )?(?:failure|incident) (?:of|in|on) ([a-z0-9][a-z0-9-]{0,62})$/i, run: (host, [service]) => Promise.resolve(failure(host, service!.toLowerCase())) },
];

/** Reads observations that a connector saved and the host admitted. Every record passes the checks of the incident module again. */
function failure(host: Host, service: string): Found {
  if (host.config.operations === null || !host.filter().reader.lanes.includes('live')) throw new Abstain('NEEDS_LIVE_OBSERVATION');
  let file: { scope: IncidentScope; observations: unknown[] };
  try { file = JSON.parse(readPrivate(host.config.operations).toString('utf8')) as typeof file; if (!Array.isArray(file.observations) || !file.scope?.services) throw new Error('shape'); } catch { throw new Abstain('NEEDS_LIVE_OBSERVATION'); }
  if (file.scope.repository !== host.config.repository) throw new Abstain('PROJECT_MISMATCH');
  const engine = new IncidentEngine({ scope: file.scope, clock: host.clock, maxBatch: 50_000 }), report = engine.ingest(file.observations);
  // A record that was refused could be the one that matters.
  if (report.refused.length || report.deferred) throw new Abstain('OBSERVATION_REFUSED');
  const incidents = engine.releases().filter((i) => i.subject.service === service);
  if (!incidents.length) throw new Abstain('NEEDS_LIVE_OBSERVATION');
  const fresh = incidents.filter((i) => host.clock.nowMs() - Date.parse(i.lastSeenAt) <= host.config.observationMaxAgeMs);
  if (!fresh.length) throw new Abstain('OBSERVATION_STALE');
  const claims = fresh.flatMap((i) => i.tracks.filter((t) => t.original).map((t): Claim => {
    const e = t.original!, end = t.recoveredBy;
    return {
      kind: 'observation', evidenceState: 'observed',
      text: `${i.subject.service} in ${i.subject.environment}, release ${i.subject.releaseSha}: ${e.stage} ${e.kind} ${e.status}${e.reason ? `, reported reason ${e.reason}` : ''}${e.runId ? `, run ${e.runId} attempt ${e.attempt}` : ''}. Now ${t.state}`,
      places: [e, ...(end ? [end] : [])].map((x) => ({ kind: 'observation', id: x.id, observedAt: x.at, source: x.source, digest: x.digest })),
    };
  }));
  return {
    claims, reasons: [], observedAt: fresh.map((i) => i.lastSeenAt).sort().at(-1)!,
    unresolved: fresh.flatMap((i) => [...i.uncertainty.map((what) => ({ what: `incident ${i.id}: ${what}`, count: 1 })), ...(i.subject.releaseSha === host.config.commit ? [] : [{ what: `incident ${i.id} is about another release than the pinned source`, count: 1 }])]),
    limitations: ['What failed first is where to start reading. It is not proof of the cause.'],
  };
}

/** The questions that the graph module answers by itself, such as `who calls requireAuth`. Null: no form takes it. */
export async function graphForm(host: Host, question: string): Promise<{ form: string; found: Found } | null> {
  const a: EngineeringAnswer = await answerQuestion(host.graph, question, { checks: routeChecks(host.graph, host.source) });
  if (a.form === null) return null;
  return { form: a.form, found: { ...found(a.statements.map((s) => fact(s.text, s.evidence)), [...a.completeness.missing.map((m) => ({ what: m.reason, count: m.count })), ...(a.completeness.truncated ? [{ what: 'the list was cut', count: 1 }] : [])], [SOURCE_ONLY]), reasons: a.status === 'ambiguous' ? ['AMBIGUOUS'] : [] } };
}

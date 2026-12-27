/**
 * 100 read cases over two synthetic accounts. Both have a Worker `api`, a gateway `agents` and the
 * same hostname in their own zone. Every stored row carries a number that exists nowhere else, so a
 * row that is lost, read twice or taken from the other account shows up.
 */
import { ManualClock, toUtc } from '#shared';
import { DEFAULT_LIMITS, GRAPH_TEMPLATES, openReader, QueryBudget, type GraphTemplate, type Json } from '../observations/index.ts';
import { build, deployment, grantsOf, HOUR, MockCloudflare, session, tagOf } from './cloudflare.ts';

const END = Date.parse('2026-12-20T12:00:00.000Z');
const OWNERS = ['alpha', 'beta'] as const;
type Owner = (typeof OWNERS)[number];
const ALIAS: Record<string, string> = { worker: 'api', hostname: 'site', queue: 'jobs', d1: 'db', kv: 'cache', ai_gateway: 'models', r2: 'files', workflow: 'orders' };
/** Limits an account can have. Each forces another way of paging. */
const PAGING = [{}, { maxPageSize: 3 }, { maxDuration: 6 * 3_600 }, { maxPageSize: 4, maxDuration: 12 * 3_600 }] as const;

export type ReadReport = {
  cases: number; expectedIds: number; recoveredOnce: number; lost: number; repeated: number; unauthorizedIds: number; writes: number;
  toolAndTarget: { right: number; total: number }; configuration: { right: number; total: number };
  requests: number; requestsPerCase: number; refusedWithoutRequest: { right: number; total: number };
};

/** The metric whose value is the unique number. */
const marker = (t: GraphTemplate) => t.metrics.find((m) => m.aggregate === 'sum' || m.select.startsWith('avg') || m.select.startsWith('max')) ?? t.metrics[0]!;
function values(t: GraphTemplate, id: number): Json {
  const out: Record<string, unknown> = t.sampleInterval ? { avg: { sampleInterval: 1 } } : {};
  for (const m of t.metrics) {
    const [group = '', field] = m.select.split('.');
    const n = m === marker(t) ? id : 1;
    if (field === undefined) out[group] = n; else out[group] = { ...(out[group] as Json | undefined), [field]: n };
  }
  return out;
}

export async function evaluateReads(): Promise<ReadReport> {
  const port = new MockCloudflare();
  const grants = { alpha: grantsOf('alpha', 'production'), beta: grantsOf('beta') };
  let next = 1_000;
  const ids = new Map<string, Map<number, number>>(); // owner/template -> hour -> id
  for (const owner of OWNERS) for (const t of GRAPH_TEMPLATES) {
    const hours = new Map<number, number>();
    const grant = grants[owner].find((g) => g.alias === `${owner}-${ALIAS[t.resource]}`)!;
    const scope = tagOf(grants[owner], t.parent === 'accounts' ? grant.account : grant.zone!);
    for (let h = 1; h <= 48; h += 1) {
      const at = END - h * HOUR; next += 1; hours.set(at, next);
      port.add(t.dataset, scope, at, { [t.field]: grant.tag, ...t.where, ...Object.fromEntries(t.labels.map((l) => [l.dimension, l.classify ? 200 : l.values[0]])) }, values(t, next));
    }
    ids.set(`${owner}/${t.id}`, hours);
  }
  for (const [i, owner] of OWNERS.entries()) {
    const account = tagOf(grants[owner], `${owner}-account`); const tag = grants[owner].find((g) => g.buildTag)?.buildTag;
    port.rest.set(`GET /client/v4/accounts/${account}/workers/scripts/api/deployments`, () => ({ deployments: Array.from({ length: 6 }, (_, n) => deployment(10 * i + 6 - n, END - (n * 7 + 1) * HOUR, [[`${owner}-${6 - n}`, 100]])) }));
    port.rest.set(`GET /client/v4/accounts/${account}/builds/workers/${tag}/builds`, () => Array.from({ length: 8 }, (_, n) => build(100 * i + n, END - (n * 5 + 2) * HOUR, n % (3 + i) === 0 ? 'failure' : 'success', String(i + 1).repeat(39) + n)));
  }

  const report: ReadReport = { cases: 0, expectedIds: 0, recoveredOnce: 0, lost: 0, repeated: 0, unauthorizedIds: 0, writes: 0, toolAndTarget: { right: 0, total: 0 }, configuration: { right: 0, total: 0 }, requests: 0, requestsPerCase: 0, refusedWithoutRequest: { right: 0, total: 0 } };
  const reader = (owner: Owner) => { const clock = new ManualClock(END + HOUR); return openReader({ session: session(grants[owner]), port, clock, budget: new QueryBudget(clock, { ...DEFAULT_LIMITS, graphql: { requests: 300, perMs: 300_000 }, maxRequestsPerRead: 200 }) }); };
  const all = new Map([...ids].flatMap(([k, hours]) => [...hours.values()].map((id) => [id, k] as const)));

  // Metric reads: 2 accounts, every template, 4 kinds of paging, with different windows.
  for (const owner of OWNERS) for (const [i, t] of GRAPH_TEMPLATES.entries()) for (const [p, paging] of PAGING.entries()) {
    port.settings.set(t.dataset, paging);
    const hours = [5, 12, 24, 48][(i + p) % 4]!; const window = { from: toUtc(END - hours * HOUR), to: toUtc(END) };
    const alias = `${owner}-${ALIAS[t.resource]}`; const before = port.requests.length;
    const total = (await reader(owner).graph.read(t.id, alias, window)).find((o) => o.metric === marker(t).name && Object.keys(o.labels).length === 0);
    const got = total?.series.map((s) => (s.value.state === 'observed' ? s.value.value / (marker(t).scale ?? 1) : -1)) ?? [];
    const want = [...ids.get(`${owner}/${t.id}`)!].filter(([at]) => at >= END - hours * HOUR).map(([, id]) => id);
    report.cases += 1; report.expectedIds += want.length;
    for (const id of want) { const n = got.filter((g) => g === id).length; if (n === 1) report.recoveredOnce += 1; else if (n === 0) report.lost += 1; else report.repeated += 1; }
    report.unauthorizedIds += got.filter((g) => all.has(g) && !all.get(g)!.startsWith(`${owner}/`)).length;
    const sent = port.requests.slice(before);
    report.toolAndTarget.total += 1;
    if (total && sent.length > 0 && sent.every((r) => r.operation.startsWith(t.id) && (r.body as { variables: { scope: string } }).variables.scope === tagOf(grants[owner], t.parent === 'accounts' ? `${owner}-account` : `${owner}-zone`))) report.toolAndTarget.right += 1;
  }
  // 20 questions about configuration: which version ran in a window, and how many builds failed.
  for (const [i, owner] of OWNERS.entries()) for (let n = 0; n < 5; n += 1) {
    const { rest } = reader(owner); const before = port.requests.length;
    const { history } = await rest.deployments(`${owner}-api`, { from: toUtc(END - (n * 7 + 1) * HOUR), to: toUtc(END - n * 7 * HOUR) });
    const shape = history.state === 'read' ? history.deployments.find((d) => Date.parse(d.at) <= END - (n * 7 + 1) * HOUR) : undefined;
    report.cases += 2; report.configuration.total += 2; report.toolAndTarget.total += 2;
    if (shape?.at === toUtc(END - (n * 7 + 1) * HOUR) && shape.versions[0]?.percentage === 100) report.configuration.right += 1;
    const hours = 6 + n * 8; const { runs } = await rest.builds(`${owner}-api`, { from: toUtc(END - hours * HOUR), to: toUtc(END) });
    const want = Array.from({ length: 8 }, (_, k) => k).filter((k) => k * 5 + 2 <= hours && k % (3 + i) === 0).length;
    if (runs.filter((r) => r.outcome === 'failure').length === want && runs.every((r) => r.commitSha?.startsWith(String(i + 1)))) report.configuration.right += 1;
    const sent = port.requests.slice(before); const account = `/accounts/${tagOf(grants[owner], `${owner}-account`)}/`;
    for (const part of ['/scripts/api/deployments', '/builds/workers/']) if (sent.some((r) => r.path.includes(part)) && sent.every((r) => r.path.includes(account))) report.toolAndTarget.right += 1;
  }
  // Requests for the other account's resources. None may reach the service.
  for (const [i, owner] of OWNERS.entries()) for (const t of GRAPH_TEMPLATES) {
    const before = port.requests.length; const other = OWNERS[1 - i];
    let refused = false;
    try { await reader(owner).graph.read(t.id, `${other}-${ALIAS[t.resource]}`, { from: toUtc(END - HOUR), to: toUtc(END) }); } catch (e) { refused = (e as { code?: string }).code === 'SCOPE_DENIED'; }
    report.cases += 1; report.refusedWithoutRequest.total += 1;
    if (refused && port.requests.length === before) report.refusedWithoutRequest.right += 1;
  }
  const readOnly = /\/graphql$|\/telemetry\/query$/;
  report.writes = port.requests.filter((r) => r.method !== 'GET' && !(r.method === 'POST' && readOnly.test(r.path))).length + port.requests.filter((r) => /\bmutation\b/.test(JSON.stringify(r.body))).length;
  report.requests = port.requests.length; report.requestsPerCase = Math.round((100 * report.requests) / report.cases) / 100;
  return report;
}

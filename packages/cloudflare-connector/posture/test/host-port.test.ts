import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { scanValue } from '#shared';
import { checkPosture, openHostPosture, POSTURE_CAPABILITY, readHostCapture, type Baseline, type Capture } from '../index.ts';
import { tagOf } from '../../testing/cloudflare.ts';
import { json, type Fault } from '../../testing/mock-cloudflare.ts';
import { serve } from '../../testing/posture-api.ts';
import { ConnectorWorld } from '../../testing/world.ts';

const base = JSON.parse(readFileSync(new URL('../cases/base-3.json', import.meta.url), 'utf8')) as { capture: Capture; baseline: Baseline };
const ZONE = 'f'.repeat(32);
type Change = (path: string, query: Record<string, string>) => ReturnType<Exclude<Fault, null>>;
/** The posture answers of the case, behind the real host reader, policy engine and response checks of the connector. */
function open(edit: (c: Capture) => void = () => {}, setup: { accountWide?: false; operations?: string[] } = {}) {
  const capture = structuredClone(base.capture); edit(capture); const w = new ConnectorWorld(); const { port, grants } = serve(capture); const at = Date.parse(capture.readAt); if (w.clock.nowMs() < at) w.clock.advance(at - w.clock.nowMs());
  const workers = capture.workers.state === 'read' ? capture.workers.value.map((x) => ({ name: x.script, id: x.script })) : []; let change: Change = () => undefined; const sent: string[] = [];
  const { reader, profile } = w.hostReader({ ...(setup.operations ? { operations: setup.operations } : {}), targets: (a) => [{ alias: 'main', accountId: a.id, environment: 'production', credentialRef: 'alpha-posture', ...(setup.accountWide === false ? {} : { accountWide: true as const }), resources: { zone: [{ name: capture.zone, id: ZONE }], worker: workers } }] });
  w.mock.fault = async (r) => {
    const graphql = r.protocol === 'graphql'; const path = graphql ? '/graphql' : r.path; const query = graphql ? {} : r.query; sent.push(path); const other = await change(path, query); if (other) return other;
    const own = `/client/v4${path}`.replace(ZONE, tagOf(grants, 'alpha-zone')).replace(w.alpha.id, tagOf(grants, 'alpha-account')); const paged = query['page'] !== undefined; const per = Number(query['per_page'] ?? 100);
    // The case serves pages of 100. The list is cut again, to the size that was asked for.
    const a = await port.exchange({ operation: '', method: graphql ? 'POST' : 'GET', path: own, query: paged ? { page: '1' } : {}, body: null, timeoutMs: 1, maxBytes: 1 }); const body = a.body as { result?: unknown }; if (a.status !== 200) return json(body, a.status);
    if (path === `/zones/${ZONE}`) Object.assign(body.result as object, { id: ZONE, account: { id: w.alpha.id } });
    if (/\/settings\/[a-z_]+$/.test(path) && path.startsWith('/zones/') && !path.includes('schema_validation')) Object.assign(body.result as object, { id: path.split('/').at(-1) });
    if (!paged) return json(body); const all = [...body.result as unknown[]];
    for (let p = 2; all.length === (p - 1) * 100; p += 1) all.push(...((await port.exchange({ operation: '', method: 'GET', path: own, query: { page: String(p) }, body: null, timeoutMs: 1, maxBytes: 1 })).body as { result: unknown[] }).result);
    const n = Number(query['page']);
    return json({ ...body, result: all.slice((n - 1) * per, n * per), result_info: { page: n, per_page: per, count: Math.min(per, all.length), total_count: all.length, total_pages: Math.max(1, Math.ceil(all.length / per)) } });
  };
  const read = () => readHostCapture(reader, profile, { target: 'main', zone: capture.zone, clock: w.clock, isCurrent: () => true }); const host = openHostPosture({ read, baseline: base.baseline, clock: w.clock });
  return { w, sent, reader, profile, capture, read, check: () => host.check({ type: 'host', capabilities: [POSTURE_CAPABILITY] }), set: (c: Change) => { change = c; } };
}
const state = (r: Awaited<ReturnType<ReturnType<typeof open>['check']>>, control: string) => r.results.find((x) => x.control === control)?.state;

test('the host-only reads of the connector give the same verdict as the configuration itself', async () => {
  const o = open(); const report = await o.check(); assert.deepEqual(report.results, checkPosture(o.capture, base.baseline).results); assert.deepEqual(o.w.mock.writes, []);
  const bad = open((c) => { if (c.dns.state === 'read') c.dns.value.records[1]!.proxied = false; if (c.settings.state === 'read') c.settings.value.ssl = 'off'; if (c.rulesets.state === 'read') c.rulesets.value = c.rulesets.value.filter((s) => s.phase !== 'http_ratelimit'); });
  const found = await bad.check(); assert.deepEqual(found.results, checkPosture(bad.capture, base.baseline).results); assert.ok(found.findings.length >= 3); assert.deepEqual(scanValue(found), []);
  const audit = JSON.stringify(bad.w.security.engine.audit.entries()); assert.ok(!audit.includes(bad.capture.zone) && !JSON.stringify(found).includes('203.0.113'));
});
test('long lists are read to the end, 50 at a time', async () => {
  const o = open((c) => { if (c.apiShield.state === 'read') for (let i = 0; i < 120; i += 1) c.apiShield.value.operations.push({ method: 'GET', host: c.zone, endpoint: `/extra/${i}` }); }); const c = await o.read();
  assert.ok(o.capture.apiShield.state === 'read' && c.apiShield.state === 'read'); assert.equal(c.apiShield.value.operations.length, o.capture.apiShield.value.operations.length); assert.equal(c.apiShield.complete, true); assert.equal(o.sent.filter((p) => p.endsWith('/api_gateway/operations')).length, 3);
});
test('a refused, missing, broken or shortened answer leaves the control unknown, and never passes it', async () => {
  const answers: [string, string, ReturnType<typeof json>][] = [['/dns_records', 'dns.origin_exposed', json({ success: false, errors: [{ code: 10000, message: 'x' }] }, 403)], ['/dns_records', 'dns.origin_exposed', json({ success: false, errors: [] }, 500)], ['/dns_records', 'dns.origin_exposed', json({ success: true, errors: [], result: 'x' })],
    ['/http_request_firewall_managed/entrypoint', 'waf.managed_rules_missing', json({ success: false, errors: [] }, 403)], ['/http_request_firewall_custom/entrypoint', 'waf.skip_everything', json({ success: true, errors: [], result: { phase: 'http_request_firewall_custom', rules: [{ id: 'a', ref: 'a', action: 'log', enabled: true, expression: `http.host eq "${'x'.repeat(9_000)}"` }] } })]];
  // An error about the rules is not the answer "there are no rules": then a missing limit would look like a finding, and a harmful rule like nothing.
  const rules = '/http_request_firewall_custom/entrypoint'; for (const [status, code] of [[500, 0], [403, 1015], [400, 7003]] as const) answers.push([rules, 'waf.skip_everything', json({ success: false, errors: code ? [{ code, message: 'plan' }] : [] }, status)]);
  for (const [end, control, answer] of answers) { const o = open(); assert.equal(state(await o.check(), control), 'passed', control); o.w.clock.advance(120_000); o.set((p) => (p.endsWith(end) ? answer : undefined)); assert.equal(state(await o.check(), control), 'unknown', `${end} ${answer.status}`); }
});
test('without the right to the whole account, or without one read, those controls are unknown', async () => {
  const narrow = open(() => {}, { accountWide: false }); const c = await narrow.read(); for (const s of ['access', 'tokens', 'rulesets', 'dns'] as const) assert.deepEqual(c[s], { state: 'unknown', reason: 'permission_denied' }, s); assert.equal(c.settings.state, 'read'); assert.ok(!narrow.sent.some((p) => /access|tokens|dns_settings/.test(p)));
  const less = open(() => {}, { operations: ['posture.zone.get', 'posture.zone.settings.get'] }); assert.deepEqual((await less.read()).workers, { state: 'unknown', reason: 'permission_denied' });
});
test('another zone or another project is refused before anything is sent', async () => {
  const o = open(); const at = { target: 'main', zone: 'other.test', clock: o.w.clock, isCurrent: () => true }; await assert.rejects(readHostCapture(o.reader, o.profile, at), { code: 'SCOPE_INVALID' }); await assert.rejects(readHostCapture(o.reader, { ...o.profile, project: 'project-b' }, { ...at, zone: o.capture.zone }), { code: 'SCOPE_INVALID' });
  await assert.rejects(readHostCapture(o.reader, o.profile, { ...at, zone: o.capture.zone, isCurrent: () => false }), { code: 'SCOPE_REVOKED' }); assert.deepEqual(o.sent, []);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ManualClock, scanValue } from '#shared';
import { DEFAULT_LIMITS, QueryBudget, Scope } from '../../observations/index.ts';
import { limited, ok, session } from '../../testing/cloudflare.ts';
import { serve } from '../../testing/posture-api.ts';
import { checkPosture, collect, CONTROLS, sectionDigest, type Baseline, type Capture, type PostureReport } from '../index.ts';
import { CHECKS } from '../checks.ts';
import { reach, testsFlag } from '../expressions.ts';

const base = JSON.parse(readFileSync(new URL('../cases/base.json', import.meta.url), 'utf8')) as { capture: Capture; baseline: Baseline };
const fresh = () => structuredClone(base);
const run = (edit: (c: any, b: any) => void): PostureReport => { const { capture, baseline } = fresh(); edit(capture, baseline); return checkPosture(capture, baseline); };
const state = (r: PostureReport, id: string) => r.results.find((x) => x.control === id)?.state;
const violated = (r: PostureReport) => r.results.filter((x) => x.state === 'violated').map((x) => x.control).sort();

test('the approved configuration is clean, and every control has one check', () => {
  const r = run(() => {});
  assert.equal(r.clean, true); assert.equal(r.counts.passed, CONTROLS.length);
  assert.deepEqual([...Object.keys(CHECKS), 'drift.changed'].sort(), CONTROLS.map((c) => c.id).sort());
});

test('a section that cannot be read makes its controls unknown and the report not clean', () => {
  for (const name of ['dns', 'settings', 'rulesets', 'access', 'apiShield', 'workers', 'tokens', 'events'] as const) {
    const r = run((c) => { c[name] = { state: 'unknown', reason: 'permission_denied' }; });
    assert.equal(r.clean, false, name); assert.deepEqual(violated(r), [], name);
    for (const c of CONTROLS.filter((x) => x.needs.includes(name))) if (!(name === 'apiShield' && c.id === 'api.schema_not_enforced')) assert.equal(state(r, c.id), 'unknown', c.id);
  }
  // A visible rule that blocks violations is enough, whatever the unread section says.
  const both = run((c) => { c.apiShield = { state: 'unknown', reason: 'not_on_plan' }; c.rulesets.value[2].rules.splice(1, 1); });
  assert.equal(state(both, 'api.schema_not_enforced'), 'unknown');
});

test('an incomplete section can show a problem but never prove an absence', () => {
  const bad = run((c) => { c.dns.complete = false; c.dns.value.records[1].proxied = false; });
  assert.equal(state(bad, 'dns.origin_exposed'), 'violated'); assert.equal(state(bad, 'dns.unlisted_host'), 'unknown');
  const app = run((c) => { c.access.complete = false; c.access.value.splice(0, 1); });
  assert.equal(state(app, 'access.app_missing'), 'unknown');
});

test('expressions: which requests of the zone a rule can match', () => {
  const facts = { zone: 'example.test', plan: 'enterprise' };
  for (const [text, want] of [
    ['true', 'all'], ['(true)', 'all'], ['false', 'none'], ['cf.zone.plan eq "ENT"', 'all'], ['(cf.zone.name eq "example.test") and cf.zone.plan eq "ENT"', 'all'], ['cf.zone.name eq "other.test" and cf.zone.plan eq "ENT"', 'none'],
    ['cf.zone.name in {"a.test" "example.test"}', 'all'], ['cf.zone.name ne "example.test"', 'none'], ['not cf.zone.name eq "other.test"', 'all'], ['http.host eq "x"', 'some'], ['http.host eq "x" or true', 'all'], ['http.request.uri.path contains " or true"', 'some'],
    ['(http.host eq "a") and (cf.zone.name eq "other.test")', 'none'], ['http.user_agent eq "a\\" or true or \\""', 'some'],
  ] as const) assert.equal(reach(text, facts), want, text);
  for (const [text, want] of [['ssl or not ssl', 'all'], ['ssl and not ssl', 'none'], ['http.host eq "a" or http.host ne "a"', 'all'], ['(ssl and cf.x) or not (cf.x and ssl)', 'all'], ['http.host in $hosts', 'undecided'], ['ip.src in $office', 'some'], ['cf.zone.name in $zones', 'undecided'], ['http.host in $hosts or true', 'all'], ['http.host in $hosts and false', 'none'], [Array.from({ length: 13 }, (_, i) => `cf.a${i}`).join(' or '), 'undecided']] as const) assert.equal(reach(text, facts), want, text);
  assert.equal(reach('cf.zone.plan eq "ENT"', { ...facts, plan: null }), 'undecided');
  assert.equal(reach('cf.zone.plan eq "ENT" and false', { ...facts, plan: null }), 'none');
  assert.equal(testsFlag('not cf.x', 'cf.x', 'h'), false); assert.equal(testsFlag('(cf.x and http.host eq "other")', 'cf.x', 'h'), false); assert.equal(testsFlag('cf.x or http.host eq "z"', 'cf.x', 'h'), true);
});

test('findings show no identity, address, expression, token or hostname', () => {
  const r = run((c, b) => {
    c.dns.value.records.push({ id: 'r9', type: 'A', name: 'forgotten.example.test', content: '203.0.113.9', proxied: false }); c.dns.value.records[2].proxied = false; c.settings.value.ssl = 'flexible';
    c.rulesets.value[2].rules.push({ id: 'z', ref: 'hex-reference', action: 'skip', enabled: true, expression: 'ip.src in {203.0.113.77}', action_parameters: { phases: ['http_request_firewall_managed'] } });
    c.access.value[0].policies[0].include = [{ everyone: {} }, { email: { email: 'someone@example.invalid' } }]; c.access.value[0].policies[0].require = [];
    c.tokens.value[0].expires_on = null; c.workers.value[0].bindings.push({ type: 'plain_text', name: 'PAYMENT_SECRET', text: 'synthetic-value-1234' }); b.exceptions = [];
  });
  assert.ok(r.findings.length >= 8);
  const out = JSON.stringify(r);
  for (const secret of ['203.0.113', '192.0.2', 'forgotten.example', 'example.test', 'hex-reference', 'someone@', 'synthetic-value', '"t1"', 'ip.src']) assert.ok(!out.includes(secret), secret);
  assert.deepEqual(scanValue(r), []);
  for (const f of r.findings) assert.ok(f.remediation && f.validation && f.evidence.section && f.confidence);
  assert.equal(r.findings[0]?.severity, 'critical', 'the worst comes first');
});

test('an exception needs a person, an open date and the exact resource', () => {
  const exception = { control: 'dns.origin_exposed', resource: 'app', reason: 'migration', approvedBy: 'human:owner-1', expiresAt: '2027-01-01T00:00:00.000Z' };
  const with_ = (over: object) => run((c, b) => { c.dns.value.records[1].proxied = false; b.exceptions = [{ ...exception, ...over }]; });
  assert.equal(state(with_({}), 'dns.origin_exposed'), 'excepted'); assert.equal(with_({}).exceptions.length, 1);
  for (const over of [{ approvedBy: 'agent:x' }, { expiresAt: '2026-12-20T12:00:00.000Z' }, { resource: 'admin' }, { control: 'dns.unlisted_host' }]) assert.equal(state(with_(over), 'dns.origin_exposed'), 'violated', JSON.stringify(over));
  assert.throws(() => run((_c, b) => { b.approvedBy = 'agent:x'; }), (e: any) => e.code === 'BASELINE_NOT_APPROVED');
});

test('drift compares with the approved digest, and ignores list order and time of use', () => {
  const approve = (c: Capture, b: Baseline) => { for (const n of ['dns', 'tokens', 'rulesets'] as const) { const s = c[n]; if (s.state === 'read') b.approved[n] = sectionDigest(n, s.value); } };
  assert.equal(state(run((c, b) => { approve(c, b); c.dns.value.records.reverse(); c.tokens.value[0].last_used_on = '2026-12-20T01:00:00.000Z'; }), 'drift.changed'), 'passed');
  assert.equal(state(run((c, b) => { approve(c, b); c.dns.value.records.pop(); }), 'drift.changed'), 'violated');
  assert.equal(state(run((c, b) => { approve(c, b); c.rulesets.value[2].rules.reverse(); }), 'drift.changed'), 'violated', 'rule order is configuration');
  assert.equal(state(run((c, b) => { approve(c, b); c.dns.complete = false; }), 'drift.changed'), 'unknown');
});

test('the same input gives the same report', () => assert.deepEqual(run((c) => { c.settings.value.ssl = 'off'; }), run((c) => { c.settings.value.ssl = 'off'; })));

function open(capture: Capture) {
  const { port, grants } = serve(capture); const clock = new ManualClock(capture.readAt);
  return { port, at: { scope: new Scope(session(grants)), port, clock, budget: new QueryBudget(clock, DEFAULT_LIMITS) }, target: { zone: 'alpha-zone', workers: grants.filter((g) => g.kind === 'worker').map((g) => g.alias) } };
}
test('the collector turns API answers into the same verdict, with reads only', async () => {
  const { port, at, target } = open(base.capture);
  const capture = await collect(at, target);
  assert.deepEqual(checkPosture(capture, base.baseline).results, checkPosture(base.capture, base.baseline).results);
  assert.ok(port.requests.every((r) => r.method === 'GET' || r.path === '/client/v4/graphql'));
  assert.doesNotMatch(JSON.stringify(capture), /private|example\.invalid/);
  assert.ok(port.requests.length <= 40, `${port.requests.length} requests`);
});

test('the collector pages through long lists, and says when it could not finish', async () => {
  const { capture } = fresh(); if (capture.dns.state !== 'read') return;
  for (let i = 0; i < 250; i += 1) capture.dns.value.records.push({ id: `x${i}`, type: 'TXT', name: `t${i}.example.test`, content: '-', proxied: false });
  capture.dns.value.records.push({ id: 'last', type: 'A', name: 'late.example.test', content: '203.0.113.1', proxied: true });
  const all = open(capture); const got = await collect(all.at, all.target);
  assert.equal(state(checkPosture(got, base.baseline), 'dns.unlisted_host'), 'violated');
  const cut = open(capture); const events = cut.port.fault; cut.port.fault = (r) => (r.path.endsWith('/dns_records') && r.query['page'] === '3' ? 'drop' : events(r));
  const partial = await collect(cut.at, cut.target);
  assert.equal(partial.dns.state === 'read' && partial.dns.complete, false); assert.equal(state(checkPosture(partial, base.baseline), 'dns.unlisted_host'), 'unknown');
});

test('each refused endpoint becomes an unknown section, and a rate limit stops the rest', async () => {
  for (const [part, section, reason] of [['/dns_records', 'dns', 'permission_denied'], ['/access/apps', 'access', 'permission_denied'], ['/tokens', 'tokens', 'permission_denied']] as const) {
    const o = open(base.capture); const events = o.port.fault; o.port.fault = (r) => (r.path.endsWith(part) ? { status: 403, retryAfterMs: null, body: { success: false, errors: [{ code: 10000 }] } } : events(r));
    assert.deepEqual((await collect(o.at, o.target))[section], { state: 'unknown', reason });
  }
  const o = open(base.capture); o.port.fault = () => (o.port.requests.length > 5 ? limited() : null);
  const c = await collect(o.at, o.target);
  assert.equal(o.port.requests.length, 6); assert.deepEqual(c.tokens, { state: 'unknown', reason: 'rate_limited' });
});

test('a rule that runs a custom ruleset hides rules, so absence is not proven', async () => {
  const { capture } = fresh(); if (capture.rulesets.state !== 'read') return;
  capture.rulesets.value[2]?.rules.splice(1, 2, { id: 'e', ref: 'e', action: 'execute', enabled: true, expression: 'true', action_parameters: { id: 'abc' } });
  const { at, target } = open(capture);
  assert.equal(state(checkPosture(await collect(at, target), base.baseline), 'api.schema_not_enforced'), 'unknown');
});

test('an earlier block of everybody makes a later open policy harmless', () => {
  const policies = (first: number) => run((c) => { c.access.value[0].policies = [{ id: 'd', decision: 'deny', precedence: first, include: [{ everyone: {} }], exclude: [], require: [] }, { id: 'a', decision: 'allow', precedence: 5, include: [{ everyone: {} }], exclude: [], require: [] }]; });
  assert.equal(state(policies(1), 'access.anyone_can_log_in'), 'passed'); assert.equal(state(policies(9), 'access.anyone_can_log_in'), 'violated');
});

test('a list that is shorter than its own total is incomplete', async () => {
  const o = open(base.capture); const events = o.port.fault;
  o.port.fault = (r) => (r.path.endsWith('/access/apps') ? ok({ success: true, errors: [], result: [], result_info: { total_count: 4 } }) : events(r));
  const c = await collect(o.at, o.target);
  assert.equal(c.access.state === 'read' && c.access.complete, false); assert.equal(state(checkPosture(c, base.baseline), 'access.app_missing'), 'unknown');
});

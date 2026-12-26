/** Serves a posture capture in the form of Cloudflare's own endpoints. */
import type { Json } from '../observations/index.ts';
import type { Capture } from '../posture/index.ts';
import { grantsOf, MockCloudflare, ok, tagOf } from './cloudflare.ts';

const value = <T>(s: { state: string; value?: T }): T => s.value as T;
export function serve(capture: Capture): { port: MockCloudflare; grants: ReturnType<typeof grantsOf> } {
  const port = new MockCloudflare();
  const grants = [...grantsOf('alpha').filter((g) => g.kind !== 'worker'), ...value(capture.workers).map((w) => ({ alias: `w-${w.script}`, kind: 'worker' as const, environment: 'production' as const, account: 'alpha-account', tag: w.script }))];
  const zone = `/client/v4/zones/${tagOf(grants, 'alpha-zone')}`; const account = `/client/v4/accounts/${tagOf(grants, 'alpha-account')}`;
  const set = (path: string, result: unknown) => port.rest.set(`GET ${path}`, () => result);
  const list = (path: string, items: Json[]) => port.rest.set(`GET ${path}`, (r) => { const page = Number(r.query['page']); return items.slice((page - 1) * 100, page * 100); });
  set(zone, { name: capture.zone, plan: { legacy_id: value(capture.plan) }, owner: { email: 'someone@example.invalid' } });
  const dns = value(capture.dns);
  list(`${zone}/dns_records`, dns.records.map((r) => ({ ...r, comment: 'private comment' })));
  set(`${zone}/dnssec`, { status: dns.dnssec }); set(`${account}/dns_settings`, { enforce_dns_only: dns.enforceDnsOnly });
  const s = value(capture.settings);
  set(`${zone}/settings/ssl`, { value: s.ssl }); set(`${zone}/settings/min_tls_version`, { value: s.min_tls_version }); set(`${zone}/settings/always_use_https`, { value: s.always_use_https }); set(`${zone}/settings/security_header`, { value: { strict_transport_security: s.hsts } });
  for (const r of value(capture.rulesets)) set(`${r.kind === 'root' ? account : zone}/rulesets/phases/${r.phase}/entrypoint`, { kind: r.kind, phase: r.phase, rules: r.rules.map((x) => ({ ...x, description: 'private description' })) });
  list(`${account}/access/apps`, value(capture.access).map((a) => ({ ...a, name: 'private name', aud: 'private' })));
  const api = value(capture.apiShield);
  list(`${zone}/api_gateway/operations`, api.operations); list(`${zone}/schema_validation/schemas`, api.schemas.map((x) => ({ schema_id: x.id, validation_enabled: x.validation_enabled, name: 'private' }))); set(`${zone}/schema_validation/settings`, { validation_default_mitigation_action: api.defaultAction });
  for (const w of value(capture.workers)) {
    set(`${account}/workers/scripts/${w.script}/settings`, { observability: { enabled: w.observability }, bindings: w.bindings.map(({ id, ...b }) => ({ ...b, ...(id === undefined ? {} : b.type === 'd1' ? { database_id: id } : { namespace_id: id }) })) });
    set(`${account}/workers/scripts/${w.script}/subdomain`, { enabled: w.workers_dev, previews_enabled: w.preview_urls });
  }
  list(`${account}/tokens`, value(capture.tokens).map((t) => ({ ...t, name: 'private token name', creator_email_at_creation: 'someone@example.invalid' })));
  port.fault = (r) => (r.path.endsWith('/graphql') ? ok({ data: { viewer: { zones: [{ rows: value(capture.events).map((e) => ({ count: e.count, avg: { sampleInterval: e.sampleInterval }, dimensions: { action: e.action, source: e.source } })) }] } } }) : null);
  return { port, grants };
}

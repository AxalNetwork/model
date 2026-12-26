/**
 * Reads the configuration through the host-only reader of the connector (#33). That reader checks
 * authority, credential, scope and pace, and keeps the audit log. This file only translates.
 * Its answers hold rules, addresses and token metadata, so they belong into `openHostPosture` and nowhere else.
 */
import { AxalError, type Clock } from '../contracts.ts';
import { parseProfile, type HostReader, type Item, type ProjectProfile } from '../index.ts';
import { asRecord, DEFAULT_LIMITS, QueryBudget, Scope, sessionOf, type Json, type ReadPort, type WireRequest, type WireResponse } from '../observations/index.ts';
import { collect } from './collect.ts';
import type { Capture } from './contract.ts';

const NONE = { retryAfterMs: null, body: null };
const rest = (result: unknown): WireResponse => ({ status: 200, retryAfterMs: null, body: { success: true, errors: [], result } });

function hostPort(reader: HostReader, target: string, zone: string): ReadPort {
  const cursors = new Map<string, string>();
  async function read(operation: string, input: Json, make: (items: Item[]) => WireResponse, next: (cursor: string | null) => void = () => {}): Promise<WireResponse> {
    const answer = await reader.read(operation, { target, ...input });
    if (answer.ok) {
      // A shortened value could hide the part that matters.
      if (answer.flags.includes('TRUNCATED')) return { status: 200, retryAfterMs: null, body: { errors: [{ code: 0 }] } };
      next(answer.page.nextCursor); return answer.records.use(make);
    }
    switch (answer.code) {
      case 'RATE_LIMITED': case 'BUSY': return { ...NONE, status: 429, retryAfterMs: answer.retryAfterMs };
      // For rules this means that there are none. So no other failure may give it.
      case 'NOT_FOUND': return { ...NONE, status: 404 };
      case 'PROVIDER_AUTH': case 'CREDENTIAL_SCOPE': case 'CREDENTIAL_UNAVAILABLE': case 'AUTHORITY_ENDED': case 'NOT_AVAILABLE': case 'APPROVAL_REQUIRED': case 'OPERATION_UNKNOWN': case 'NOT_ENTITLED': return { ...NONE, status: 403 };
      default: return { ...NONE, status: 500 };
    }
  }
  const page = async (operation: string, r: WireRequest, input: Json, make: (item: Item) => Json): Promise<WireResponse> => {
    const n = Number(r.query['page'] ?? 1); const cursor = cursors.get(`${operation}#${n}`);
    if (n > 1 && cursor === undefined) return rest([]);
    return read(operation, { ...input, pageSize: Number(r.query['per_page'] ?? 50), ...(n === 1 ? {} : { cursor }) }, (items) => rest(items.map(make)), (next) => { if (next === null) cursors.delete(`${operation}#${n + 1}`); else cursors.set(`${operation}#${n + 1}`, next); });
  };
  const ofZone = { zone };
  return { async exchange(r) {
    if (r.path.endsWith('/graphql')) {
      const v = asRecord(asRecord(r.body)['variables']);
      return read('posture.events.count', { ...ofZone, from: v['from'], to: v['to'] }, (rows) => ({ status: 200, retryAfterMs: null, body: { data: { viewer: { zones: [{ rows: rows.map((e) => ({ count: e['count'], avg: { sampleInterval: e['sampleInterval'] }, dimensions: { action: e['action'], source: e['source'] } })) }] } }, errors: null } }));
    }
    const [, , , parent, , ...parts] = r.path.split('/'); const path = parts.join('/'); const last = parts.at(-1) ?? '';
    const phase = /^rulesets\/phases\/([a-z_]+)\/entrypoint$/.exec(path)?.[1];
    if (phase) return read(parent === 'zones' ? 'posture.zone.rules.get' : 'posture.account.rules.get', { ...(parent === 'zones' ? ofZone : {}), phase }, ([s]) => rest({ rules: (s?.['rules'] as Item[] | null | undefined)?.map(({ parameters, ...rule }) => ({ ...rule, ...(parameters === null || parameters === undefined ? {} : { action_parameters: parameters }) })) }));
    if (parent === 'zones') {
      if (path === '') return read('posture.zone.get', ofZone, ([z]) => rest({ name: z?.['name'], plan: { legacy_id: z?.['plan'] } }));
      if (path === 'dns_records') return page('posture.dns.records.list', r, ofZone, (d) => d);
      if (path === 'dnssec') return read('posture.dnssec.get', ofZone, ([d]) => rest(d));
      if (parts[0] === 'settings') return read('posture.zone.settings.get', { ...ofZone, setting: last }, ([s]) => rest({ value: s?.['value'] }));
      if (path === 'api_gateway/operations') return page('posture.api.operations.list', r, ofZone, (o) => o);
      if (path === 'schema_validation/schemas') return page('posture.api.schemas.list', r, ofZone, (s) => ({ schema_id: s['id'], validation_enabled: s['validates'] }));
      if (path === 'schema_validation/settings') return read('posture.api.settings.get', ofZone, ([s]) => rest({ validation_default_mitigation_action: s?.['action'] }));
    } else {
      if (path === 'dns_settings') return read('posture.dns.settings.get', {}, ([d]) => rest({ enforce_dns_only: d?.['enforceDnsOnly'] }));
      if (path === 'access/apps') return page('posture.access.apps.list', r, {}, (a) => ({ id: a['id'], domain: a['domain'], session_duration: a['sessionDuration'], policies: a['policies'] }));
      if (path === 'tokens') return page('posture.tokens.list', r, {}, (t) => ({ id: t['id'], status: t['status'], issued_on: t['issuedOn'], expires_on: t['expiresOn'], last_used_on: t['lastUsedOn'], policies: t['policies'], condition: t['condition'] }));
      if (parts[0] === 'workers' && last === 'settings') return read('posture.worker.settings.get', { worker: parts[2] }, ([s]) => rest(s));
      if (parts[0] === 'workers' && last === 'subdomain') return read('posture.worker.subdomain.get', { worker: parts[2] }, ([s]) => rest({ enabled: s?.['enabled'], previews_enabled: s?.['previews'] }));
    }
    return { ...NONE, status: 403 };
  } };
}

/** The configuration of one zone of a target, with every Worker that the profile names. Give it to `openHostPosture` as `read`. */
export async function readHostCapture(reader: HostReader, profile: ProjectProfile, at: { target: string; zone: string; clock: Clock; isCurrent: () => boolean }): Promise<Capture> {
  const target = parseProfile(profile).targets.find((t) => t.alias === at.target); const zones = target?.resources.zone;
  const zone = Array.isArray(zones) ? (zones as readonly { name: string; id: string }[]).find((z) => z.name === at.zone) : undefined;
  if (!zone || reader.project !== profile.project) throw new AxalError('SCOPE_INVALID', 'the profile names no such zone for this reader');
  const session = sessionOf(profile, at.target, { isCurrent: at.isCurrent }); const grants = session.grants();
  return collect({ scope: new Scope(session), port: hostPort(reader, at.target, at.zone), clock: at.clock, budget: new QueryBudget(at.clock, DEFAULT_LIMITS) }, { zone: grants.find((g) => g.kind === 'zone' && g.tag === zone.id)?.alias ?? '', workers: grants.filter((g) => g.kind === 'worker').map((g) => g.alias) });
}

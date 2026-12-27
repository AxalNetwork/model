/** A local mock MCP server and a signed synthetic catalogue. Nothing here opens a socket. */
import { digestOf, nowUtc, toUtc, type Database } from '#shared';
import { withDigest, type CapabilityGrant, type Resource } from '../../security/index.ts';
import { classify as classifyDefault, HOUR, World } from '../../security/testing.ts';
import { catalogTemplates, ToolBroker, toolRequestId, ToolRegistry, type Connection, type ConnectionPort, type Exchange, type ExchangeResponse, type SignedRegistration, type ToolCall, type ToolRegistration, type ToolTransport } from './index.ts';

export const SPONSOR = 'human:approver-1';
/** Looks like a secret on purpose, so a test can prove that it never comes back out. */
export const CREDENTIAL = 'synthetic-credential-that-must-not-leak';

export type Behaviour = (request: { method: string; id: string; name: string | null; args: Record<string, unknown> }, exchange: Exchange) => Promise<Partial<ExchangeResponse> | null> | Partial<ExchangeResponse> | null;
export const bytes = async function* (...chunks: (string | Uint8Array)[]): AsyncIterable<Uint8Array> { for (const c of chunks) yield typeof c === 'string' ? Buffer.from(c) : c; };
export const json = (value: unknown): Partial<ExchangeResponse> => ({ body: bytes(JSON.stringify(value)) });

/** Answers JSON-RPC from the registered catalogue. `behaviour` can replace any answer; returning null keeps the normal one. */
export class MockMcpServer implements ToolTransport {
  readonly exchanges: { origin: string; method: string; credential: string; body: string }[] = [];
  /** Real effects of the write tool, by idempotency key. */
  readonly effects: string[] = [];
  readonly tools: Map<string, ToolRegistration>;
  behaviour: Behaviour = () => null;
  outputs: Record<string, unknown> = {};
  constructor(registrations: ToolRegistration[]) { this.tools = new Map(registrations.map((r) => [r.server.origin, r])); }
  calls(method?: string): number { return this.exchanges.filter((e) => !method || e.method === method).length; }

  async exchange(x: Exchange): Promise<ExchangeResponse> {
    this.exchanges.push({ origin: x.origin, method: x.method, credential: x.credential, body: x.body });
    const message = JSON.parse(x.body) as { id: string; params: { name?: string; arguments?: Record<string, unknown>; _meta?: { idempotencyKey: string } } };
    const base = { status: 200, origin: x.origin, contentType: 'application/json' };
    const custom = await this.behaviour({ method: x.method, id: message.id, name: message.params.name ?? null, args: message.params.arguments ?? {} }, x);
    if (custom) return { ...base, body: bytes('{}'), ...custom };
    const r = this.tools.get(x.origin);
    const result = x.method === 'tools/list' ? { tools: r ? [{ ...r.tool }] : [] } : { structuredContent: this.outputs[r?.id ?? ''] ?? null };
    if (x.method === 'tools/call' && r?.effect === 'write') this.effects.push(message.params._meta?.idempotencyKey ?? '');
    return { ...base, body: bytes(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })) };
  }
}

export class SyntheticConnections implements ConnectionPort {
  readonly byId = new Map<string, Connection>();
  read(id: string): Connection | null { return this.byId.get(id) ?? null; }
  /** A vault that does not answer at once. */
  vault: () => Promise<void> | null = () => null;
  async withCredential<T>(_id: string, use: (credential: string) => Promise<T>): Promise<T> { const wait = this.vault(); if (wait) await wait; return use(CREDENTIAL); }
}

export const SAMPLES: Record<string, { args: Record<string, unknown>; output: Record<string, unknown> }> = {
  'repo.read_file': { args: { commit: 'a'.repeat(40), path: 'wrangler.toml', start: 1, lines: 10 }, output: { path: 'wrangler.toml', digest: digestOf('x'), text: 'name = "synthetic"' } },
  'research.read_passage': { args: { source: 'src_00000001', passage: 3 }, output: { source: 'src_00000001', passage: 3, digest: digestOf('p'), text: 'A synthetic passage about queues.' } },
  'github.read_pull': { args: { number: 7 }, output: { number: 7, title: 'Synthetic change', state: 'open', headSha: 'b'.repeat(40), baseSha: 'a'.repeat(40) } },
  'ci.read_checks': { args: { commit: 'a'.repeat(40) }, output: { commit: 'a'.repeat(40), checks: [{ name: 'worker (typecheck)', app: 15368, status: 'completed', conclusion: 'success' }] } },
  'reference.read_reference': { args: { page: 'd1-limits' }, output: { page: 'd1-limits', digest: digestOf('d'), text: 'A synthetic reference page.' } },
  'advisory.find_advisories': { args: { ecosystem: 'npm', name: 'example', version: '1.0.0' }, output: { advisories: [] } },
  'test.request_run': { args: { workspace: 'ws_00000001', commandId: 'node.test' }, output: { workspace: 'ws_00000001', queued: true } },
};

export class ToolWorld {
  readonly world: World;
  readonly registry: ToolRegistry;
  readonly connections = new SyntheticConnections();
  readonly server: MockMcpServer;
  readonly broker: ToolBroker;
  readonly registrations = new Map<string, ToolRegistration>();
  readonly grants = new Map<string, CapabilityGrant>();
  #sequence = 0;

  constructor(change: (template: Omit<ToolRegistration, 'digest'>) => Omit<ToolRegistration, 'digest'> = (t) => t, db?: Database) {
    let registry: ToolRegistry | null = null;
    this.world = new World({ ...(db ? { db } : {}), classify: (r: Resource) => (r.type === 'tool' ? registry?.classify(r) ?? null : classifyDefault(r)) });
    const w = this.world;
    registry = this.registry = new ToolRegistry(w.db, w.engine);
    for (const template of catalogTemplates(SPONSOR)) {
      const signed = this.sign(change(template));
      this.registry.register(signed);
      this.registrations.set(signed.registration.id, signed.registration);
      this.connect(signed.registration);
    }
    this.server = new MockMcpServer([...this.registrations.values()]);
    for (const [id, sample] of Object.entries(SAMPLES)) this.server.outputs[id] = sample.output;
    this.broker = new ToolBroker({ db: w.db, clock: w.clock, engine: w.engine, registry: this.registry, connections: this.connections, transport: this.server });
    const ids = [...this.registrations.keys()];
    const grant = (who: string, tools: string[]) => this.grants.set(who, w.issue(who, { capabilities: [...new Set(tools.map((id) => this.registration(id).capability))], resources: tools.map((id) => ({ type: 'tool', id })), dataClasses: [...new Set(tools.map((id) => this.registration(id).dataClass))], maxUses: 1000 }).grant);
    grant('agent:reader-1', ids.filter((id) => id !== 'test.request_run'));
    grant('agent:writer-1', ['repo.read_file', 'test.request_run']);
  }
  registration(id: string): ToolRegistration { const r = this.registrations.get(id); if (!r) throw new Error(`no synthetic tool ${id}`); return r; }
  sign(template: Omit<ToolRegistration, 'digest'>, by = template.sponsorId): SignedRegistration {
    const registration = withDigest(template) as ToolRegistration;
    return { registration, attestation: this.world.sign(by, 'tool_registration', registration.digest) };
  }
  connect(r: ToolRegistration): void {
    const now = this.world.clock.nowMs();
    this.connections.byId.set(r.connectionId, { id: r.connectionId, sponsorId: r.sponsorId, serverId: r.server.id, origin: r.server.origin, state: 'connected',
      claims: { issuer: r.server.issuer, subject: r.sponsorId, audience: r.server.audience, clientId: r.server.clientId, scopes: [...r.server.scopes], issuedAt: toUtc(now), expiresAt: toUtc(now + HOUR), consentExpiresAt: toUtc(now + 24 * HOUR) } });
  }
  call(toolId: string, over: { args?: Record<string, unknown>; key?: string; who?: string } = {}): ToolCall {
    const who = over.who ?? (toolId === 'test.request_run' ? 'agent:writer-1' : 'agent:reader-1');
    const r = this.registration(toolId);
    const args = over.args ?? SAMPLES[toolId]?.args ?? {};
    const key = over.key ?? `synthetic:${String(++this.#sequence).padStart(4, '0')}`;
    const issuedAt = nowUtc(this.world.clock);
    const grant = this.grants.get(who);
    if (!grant) throw new Error(`no synthetic grant for ${who}`);
    const signed = this.world.signed(grant, r.capability, { type: 'tool', id: toolId, dataClass: r.dataClass }, { id: toolRequestId(r, args, key, issuedAt), fence: r.effect === 'write' ? 1 : null, cost: { currency: r.cost.currency, micros: r.cost.micros * r.limits.maxAttempts }, issuedAt });
    return { toolId, args, idempotencyKey: key, signed };
  }
}

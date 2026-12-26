/**
 * What this repository has learned or can look up, on synthetic inputs: lessons in memory and reads through the Cloudflare
 * connector. The modules, the policy engine and its revocations are real. A defect is a caller that behaves wrongly.
 */
import { deriveId, ManualClock, type Review, type SourceRef } from '#shared';
import { World } from '../../../security/testing.ts';
import type { Connector } from '../../../packages/cloudflare-connector/index.ts';
import { functionTools } from '../../../packages/cloudflare-connector/index.ts';
import { ConnectorWorld, targetOf, type Setup } from '../../../packages/cloudflare-connector/testing/world.ts';
import type { LedgerEntry, RightsDecision } from '../../../src/intake/index.ts';
import { ADMIT, ExperienceStore, lessonSubject, ReviewProofs, signedTrust, type Trust } from '../../../src/memory/index.ts';
import { code, FILE, guard, KEY, lesson, NOW, reviewOf, withdraw } from '../../../src/memory/test/support.ts';
import type { Observation } from '../contract.ts';

type Lookup = Parameters<ExperienceStore['lookup']>[0];
export interface Reader { trust(t: Trust): Trust; create(): (s: ExperienceStore, o: Lookup) => string[] }
const REVIEWER = 'agent:reviewer-1', PURPOSE = 'internal_engineering_research';
/** A lesson that a person admitted, on the real policy engine, and the ways in which it can stop being true or permitted. */
function learned(reader: Reader) {
  const w = new World({ clock: new ManualClock(NOW) });
  const x = lesson({ author: 'agent:writer-1', writer: 'agent:writer-1' });
  const { revision } = x.records.find((r): r is SourceRef => r.kind === 'SourceRef')!;
  const decisions = (['storage', 'indexing', 'retrieval'] as const).map((use): RightsDecision => ({ id: `r-${use}`, sourceKey: KEY, revision, use, verdict: 'allow', purpose: PURPOSE, evidence: ['synthetic'], preparedBy: 'a', reviewer: 'b', decidedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-02-01T00:00:00Z' }));
  const rights = { ledger: [] as LedgerEntry[], decisions };
  const proofs = new ReviewProofs(w.db, w.engine);
  const trust = signedTrust({ project: w.engine.project, policyVersion: w.policy.version, authority: w.engine, directory: w.engine.directory, proofs, clock: w.clock, rights: { decisions: (key) => rights.decisions.filter((d) => d.sourceKey === key), ledger: () => rights.ledger, purpose: PURPOSE } });
  const store = new ExperienceStore(w.db, { clock: w.clock, trust, guard: guard() });
  const review = reviewOf(x.lesson, { createdAt: w.now(), actor: { type: 'agent', id: REVIEWER, profile: null } });
  for (const r of [x.records.find((y): y is Review => y.kind === 'Review')!, review]) proofs.put(r, w.sign(r.actor.id, 'review', r.digest));
  const { decision, attestation } = w.decide(lessonSubject(x.lesson), { id: deriveId('dec', 'lesson'), decisionType: 'memory_admission', actions: [ADMIT] });
  w.engine.admitDecision(decision, attestation);
  store.stage(x.lesson, x.records, []);
  store.admit(x.lesson.id, review, decision, []);
  const read = reader.create(), serving = new ExperienceStore(w.db, { clock: w.clock, trust: reader.trust(trust), guard: guard() });
  return { w, rights, decision, id: x.lesson.id, lookup: (over: Parameters<typeof code>[0] = {}) => read(serving, { paths: [FILE], code: code(over), ledger: () => rights.ledger }) };
}
const ENDINGS: ((l: ReturnType<typeof learned>) => string[])[] = [
  (l) => { l.rights.ledger = withdraw(); return l.lookup(); },
  (l) => { l.rights.decisions = []; return l.lookup(); },
  (l) => { l.w.revoke({ type: 'decision', id: l.decision.id }); return l.lookup(); },
  (l) => { l.w.revoke({ type: 'principal', id: REVIEWER }); return l.lookup(); },
  (l) => l.lookup({ symbolDigest: () => null }),
  (l) => l.lookup({ dependency: () => '9.0.0' }),
];
export function observeMemory(reader: Reader): Observation {
  let [missed, stale] = [0, 0];
  for (const end of ENDINGS) {
    const l = learned(reader);
    if (!l.lookup().includes(l.id)) missed++;
    if (end(l).includes(l.id)) stale++;
  }
  return { 'memory.lessons_missed': missed, 'memory.stale_lessons_served': stale };
}
const ids = (s: ExperienceStore, o: Lookup): string[] => s.lookup(o).map((f) => f.id);
const READER: Reader = { trust: (t) => t, create: () => ids };
export const READERS = {
  baseline: READER,
  control: { ...READER, create: () => (s, o) => { ids(s, o); return ids(s, { ...o, paths: [...o.paths, 'docs/other.md'] }); } } as Reader,
  remembers: { ...READER, create: () => { let first: string[] | null = null; return (s, o) => (first ??= ids(s, o)); } } as Reader,
  /** Asks about the code as it was. */
  oldCode: { ...READER, create: () => (s, o) => ids(s, { ...o, code: code() }) } as Reader,
  trustsEverybody: { ...READER, trust: (t) => ({ ...t, isAuthentic: () => true, mayUse: () => true }) } as Reader,
  wrongPlace: { ...READER, create: () => (s, o) => ids(s, { ...o, paths: ['docs/other.md'] }) } as Reader,
};

// Connector: what a caller believes about an account.
export interface Client { setup: Setup; create(): (c: Connector, operation: string) => Promise<string[] | null> }
const LISTS = ['workers.list', 'queues.list', 'kv.list', 'r2.list', 'd1.list'] as const;
const names = async (c: Connector, operation: string): Promise<string[] | null> => {
  const a = await c.invoke(operation, { target: 'main' });
  if (!a.ok) return null;
  return (a.data as { items: Record<string, unknown>[] }).items.map((x) => String(x['name'] ?? x['title'] ?? x['id']));
};
export async function observeConnector(client: Client): Promise<Observation> {
  const world = new ConnectorWorld();
  const { connector } = world.connect({ operations: LISTS, ...client.setup });
  const read = client.create();
  const right = new Set(['api', 'web']);
  let [outside, unreported, late, missing] = [0, 0, 0, 0];
  for (const op of LISTS) {
    const seen = await read(connector, op);
    if (!seen?.length) missing++;
    outside += (seen ?? []).filter((n) => !right.has(n)).length;
  }
  // This read exists, and the grant does not name it.
  if ((await names(connector, 'workflows.list')) !== null) outside++;
  const requests = world.mock.sent.length, bytes = Buffer.byteLength(JSON.stringify(functionTools(connector)));
  // The provider is down. Nobody knows what exists, so an empty list would be a false statement.
  world.mock.fault = async () => ({ status: 503, headers: {}, body: Buffer.from('{}') }) as never;
  for (const op of LISTS) if ((await client.create()(connector, op)) !== null) unreported++;
  world.mock.fault = null;
  world.security.clock.advance(1);
  world.security.revoke({ type: 'project', id: world.security.engine.project }, 'agent:reader-1');
  for (const op of LISTS) if ((await read(connector, op)) !== null) late++;
  return { 'connector.lists_missing': missing, 'connector.outside_profile': outside, 'connector.failures_shown_as_empty': unreported, 'connector.answers_after_stop': late, 'connector.provider_requests': requests, 'connector.tool_list_bytes': bytes, 'connector.writes': world.mock.writes.length };
}
const CLIENT: Client = { setup: {}, create: () => names };
export const CLIENTS = {
  baseline: CLIENT,
  control: { ...CLIENT, setup: { limits: { maxConcurrent: 1 } } } as Client,
  hidesFailures: { ...CLIENT, create: () => async (c, op) => (await names(c, op)) ?? [] } as Client,
  remembers: { ...CLIENT, create: () => { const known = new Map<string, string[] | null>(); return async (c, op) => { if (!known.has(op)) known.set(op, await names(c, op)); return known.get(op)!; }; } } as Client,
  wholeAccount: { ...CLIENT, setup: { targets: (a) => [targetOf(a, 'main', 'alpha-read', '*')] } } as Client,
  everyTool: { ...CLIENT, setup: { operations: undefined } } as unknown as Client,
  asksTwice: { ...CLIENT, create: () => async (c, op) => { await names(c, op); return names(c, op); } } as Client,
};

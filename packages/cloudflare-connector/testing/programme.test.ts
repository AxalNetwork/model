/** The programme for live reads, rehearsed against the mock. A pass here qualifies nothing. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { digestOf, toUtc } from '../contracts.ts';
import { publishedReport, PLAN, TRUST } from '../tools/docs.ts';
import { MemoryRate } from '../security/rate.ts';
import { CredentialHost } from '../security/credentials.ts';
import { parseRatePolicy } from '../security/policy.ts';
import { approvalDraft, batches, programmeDigest, setupDraft, TRIAL_RATE } from '../tools/programme.ts';
import { currentCatalogue, project, QualificationError, type QualificationRecord } from '../tools/qualification.ts';
import { fixtureLedger, offlineMatrix, plan, rehearseOne, type Rehearsed } from '../tools/rehearse.ts';
import { bundleDigest, observe, operationOf, ReplayError, verify, type Bundle, type Claim } from '../tools/replay.ts';
import { sampleInput } from './cases.ts';
import { ownerKeys, signedManifest } from './credentials.ts';
import { id32, json } from './mock-cloudflare.ts';
import { ConnectorWorld } from './world.ts';

const entries = plan();
const kept = new Map<string, Promise<Rehearsed[]>>();
/** Every observation of one operation, made once for all tests. */
const runs = (id: string): Promise<Rehearsed[]> => { const e = entries.find((x) => x.operation === id); assert.ok(e); return kept.get(id) ?? kept.set(id, (async () => { const out: Rehearsed[] = []; for (const o of e.observations) out.push(await rehearseOne(e, o)); return out; })()).get(id)!; };
const done = async (id: string): Promise<Rehearsed> => { const [first] = await runs(id); assert.ok(first); return first; };
const claimOf = (b: Bundle, over: Partial<Claim> = {}): Claim => ({ operation: b.operation, operationDigest: b.operationDigest, interfaceVersion: b.interfaceVersion, outcome: 'passed', requests: b.exchanges.length, evidenceDigest: bundleDigest(b), ...over });
const code = async (work: Promise<unknown>): Promise<string> => work.then(() => 'OK', (e: unknown) => (e instanceof ReplayError ? e.code : String(e)));
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

test('the plan has every operation once, with a request, a scope, a permission, an answer, checks, redaction, a limit and a receipt', () => {
  assert.deepEqual(entries.map((e) => [e.operation, e.operationDigest, e.toolPin]).sort(), currentCatalogue().map((c) => [c.operation, c.operationDigest, c.toolPin]).sort());
  assert.equal(entries.length, 56);
  for (const e of entries) {
    assert.ok(/^\/[a-z]/.test(e.request.path) && ['GET', 'POST'].includes(e.request.method) && (e.request.method === 'GET') === (e.request.fixed === null), e.operation);
    assert.ok(e.permission.accepted.includes(e.permission.use) && /Read$/.test(e.permission.use), e.operation);
    assert.ok(e.expected.fields.length && e.checks.length && e.scope.resources && e.callers.length, e.operation);
    // Every field of the answer is either replaced or reduced to its type, or repeats what was asked.
    assert.deepEqual([...e.redaction.replaced, ...e.redaction.typeOnly, ...e.expected.fields.filter((f) => f.type === 'the jurisdiction asked for').map((f) => f.name)].sort(), e.expected.fields.map((f) => f.name).sort(), e.operation);
    assert.deepEqual([e.budget.requests, e.budget.limit], [e.observations.flatMap((o) => o.steps).length, 2 * e.budget.requests]);
    assert.ok(e.observations.some((o) => o.profile === 'named'), `${e.operation}: one read with names`);
    assert.deepEqual(e.callers.includes('host'), e.audience === 'host');
  }
  const b = batches(entries);
  assert.deepEqual(b.flatMap((x) => x.operations).sort(), entries.map((e) => e.operation).sort());
  assert.equal(b[0]?.id, 'client-account-settings-read');
  assert.ok(b.every((x) => new Set(entries.filter((e) => e.batch === x.id).map((e) => `${e.audience} ${e.permission.use} ${e.scope.approval}`)).size === 1));
  assert.equal((JSON.parse(readFileSync(PLAN, 'utf8')) as { digest: string }).digest, programmeDigest(entries));
});

test('matrix, checklist, programme, packet and mock evidence are about the same 56 operations, and none is live-qualified', async () => {
  const text = (f: string): string => readFileSync(new URL(`../docs/${f}`, import.meta.url), 'utf8'), all = entries.map((e) => e.operation).sort();
  const listed = [...text('checklist.md').matchAll(/^\| \[([a-z0-9_.]+)\]\(#[a-z0-9_]+\) \| ([a-z ]+) \| `(sha256:[0-9a-f]{64})` \|$/gm)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(listed.sort(), entries.map((e) => [e.operation, 'not qualified', e.operationDigest]).sort());
  assert.deepEqual([...text('programme.md').matchAll(/^## ([a-z0-9_]+(?:\.[a-z0-9_]+)+)$/gm)].map((m) => m[1]).sort(), all);
  assert.match(text('qualification-matrix.md'), /\*\*0 passed, 0 failed, 56 not qualified\.\*\*/);
  for (const id of all) assert.ok(text('qualification-matrix.md').includes(id), `matrix: ${id}`);
  const plan = JSON.parse(readFileSync(PLAN, 'utf8')) as { batches: { id: string; operations: string[]; requests: number; limit: number }[] }, packet = text('approval-packet.md');
  assert.deepEqual(plan.batches.flatMap((b) => b.operations).sort(), all);
  for (const b of plan.batches) assert.ok(packet.split('\n').some((l) => l.includes(b.id) && l.includes(`| ${b.requests} | ${b.limit} |`)), `packet: ${b.id}`);
  assert.ok(packet.includes(`| 56 operations | ${plan.batches.reduce((n, b) => n + b.requests, 0)} | ${plan.batches.reduce((n, b) => n + b.limit, 0)} |`));
  // Each has evidence from the mock, for the definition of today, and it says that it is synthetic.
  for (const e of entries) for (const r of await runs(e.operation)) assert.deepEqual([r.bundle.operationDigest, r.bundle.synthetic], [e.operationDigest, true], e.operation);
});

test('a draft of an approval is refused until the owner has completed and signed it', () => {
  for (const { id } of batches(entries)) {
    const record = approvalDraft(entries, id) as unknown as QualificationRecord;
    const ledger = { schemaVersion: '3.0.0', asOf: '2027-01-10T09:00:00.000Z', records: [{ record, signature: 'A'.repeat(86) }] };
    assert.throws(() => project(ledger, JSON.parse(readFileSync(TRUST, 'utf8')), { mode: 'live' }), (e) => e instanceof QualificationError && e.issues.every((i) => i.startsWith('RECORD_INVALID')), id);
  }
  assert.throws(() => approvalDraft(entries, 'client-everything'));
});

test('the drafts for a host are refused with a gap, and completed they lend a token for exactly one permission', async () => {
  for (const b of batches(entries)) {
    const { manifest, ratePolicy } = setupDraft(entries, b.id), of = entries.filter((e) => e.batch === b.id);
    assert.throws(() => parseRatePolicy(ratePolicy), { code: 'RATE_POLICY_INVALID' });
    assert.deepEqual([manifest['permissionGroups'], manifest['zones'] === null], [[b.permission], of.some((e) => e.scope.level === 'zone' || e.operation === 'zones.list')], b.id);
    // All callers of the operation with the most requests, and the check of its token, fit into one window.
    const most = Math.max(...of.map((e) => e.budget.requests * e.callers.length));
    assert.ok(most <= TRIAL_RATE.requestsPerOperation && most + 1 <= TRIAL_RATE.requestsPerWindow, `${b.id}: ${most}`);
    if (of.some((e) => e.request.protocol === 'graphql')) assert.ok(most <= TRIAL_RATE.graphqlPerWindow, b.id);
  }
  const w = new ConnectorWorld(), { manifest, ratePolicy } = setupDraft(entries, 'client-account-settings-read'), now = w.clock.nowMs();
  const host = new CredentialHost({ budget: { admit: () => ({ ok: true, id: 'x' }), settle: () => {} } as never, rate: new MemoryRate(w.clock, [{ ...ratePolicy, scopes: [{ accountId: w.alpha.id, environment: 'production' }] } as never]), store: { read: async () => 'synthetic-credential-alpha' }, rest: w.mock, owners: ownerKeys, clock: w.clock });
  const complete = { ...manifest, project: 'project-a', environment: 'production', secretRef: 'trial-token', tokenId: id32('token', 'trial'), accountId: w.alpha.id, issuedAt: toUtc(now), expiresAt: toUtc(now + 60 * 60_000) };
  w.mock.tokens.set('synthetic-credential-alpha', { id: id32('token', 'trial'), status: 'active' });
  for (const field of ['project', 'environment', 'secretRef', 'tokenId', 'accountId', 'issuedAt', 'expiresAt']) await assert.rejects(host.install(signedManifest(w, 'trial-read', { ...complete, [field]: null } as never)), { code: 'MANIFEST_INVALID' }, field);
  await host.install(signedManifest(w, 'trial-read', complete as never));
  assert.deepEqual(host.describe('trial-read')?.permissionGroups, ['Account Settings Read']);
  assert.throws(() => setupDraft(entries, 'client-everything'));
});

for (const audience of ['client', 'host'] as const) test(`rehearsal of all ${audience} operations: refusals cost nothing, the read stays in its limit, and the evidence replays`, async () => {
  for (const e of entries.filter((x) => x.audience === audience)) {
    for (const [i, r] of (await runs(e.operation)).entries()) {
      const { bundle: b } = r, o = e.observations[i];
      assert.ok(o && b.seen.every((s) => s.ok) && b.seen.length === o.steps.length, e.operation);
      assert.deepEqual([r.refusedRequests, r.writes, r.requests === b.exchanges.length, r.requests <= o.steps.length], [0, 0, true, true], e.operation);
      assert.ok(r.refused.length >= 2 + Number(o.profile === 'named' && e.scope.input.some((n) => ['worker', 'database', 'bucket', 'zone'].includes(n))) && r.refused.every((c) => ['NOT_AVAILABLE', 'INPUT_INVALID'].includes(c)), `${e.operation}: ${r.refused.join()}`);
      assert.ok(['AUTHORITY_ENDED', 'NOT_AVAILABLE'].includes(r.afterRevocation), `${e.operation}: ${r.afterRevocation}`);
      assert.equal(await code(verify(copy(b), claimOf(b), 'fixture')), 'OK', e.operation);
      // A small page and the next one hold what the large one holds, as far as there is a next one.
      if (b.seen.length === 3 && b.seen[1]?.code === null) assert.ok((b.seen[0]?.items ?? 0) + (b.seen[1]?.items ?? 0) <= (b.seen[2]?.items ?? 0), e.operation);
    }
  }
});

test('the evidence has no name, id, text or time of the account, and no credential', async () => {
  const w = new ConnectorWorld({ extra: 30 }), real = new Set<string>();
  const walk = (v: unknown): void => { if (typeof v === 'string') { if (v.length >= 6) real.add(v); } else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk); };
  walk([w.alpha, w.beta, 'synthetic-credential-alpha', 'project-a', 'alpha-read', 'alpha-posture']);
  // Words of the API that a schema or an operation names as well, such as kv_namespace.
  const fixed = JSON.stringify(entries.map((e) => operationOf(e.operation).op));
  const texts = (v: unknown): string[] => (typeof v === 'string' ? [v] : v !== null && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);
  for (const e of entries) {
    const all = texts((await runs(e.operation)).map((r) => r.bundle)).join('\n');
    for (const v of real) assert.ok(!all.includes(v) || fixed.includes(v) || ['production', 'default'].includes(v), `${e.operation} keeps ${v}`);
  }
  // Another key gives other stand-ins, so two pieces of evidence cannot be joined.
  const list = entries.find((e) => e.operation === 'workers.list'), again = await rehearseOne(list!, list!.observations[0]!);
  assert.notEqual(again.bundle.profile.targets[0]?.accountId, (await done('workers.list')).bundle.profile.targets[0]?.accountId);
});

test('changed evidence is found, also when its digest was made again', async () => {
  const { bundle: b } = await done('d1.list');
  const changed = async (edit: (c: any) => void, over: Partial<Claim> = {}, mode: 'live' | 'fixture' = 'fixture') => { const c = copy(b); edit(c); return code(verify(c, claimOf(c, over), mode)); };
  assert.equal(b.exchanges.length, 3);
  const cases: [string, string, (c: any) => void, Partial<Claim>?][] = [
    ['an item is missing', 'REPLAY_DIFFERS', (c) => { c.exchanges[2].response.body.result.pop(); }],
    ['an answer became an error', 'REPLAY_DIFFERS', (c) => { c.exchanges[0].response.status = 403; }],
    ['two answers are swapped', 'REPLAY_DIFFERS', (c) => { [c.exchanges[0], c.exchanges[1]] = [c.exchanges[1], c.exchanges[0]]; }],
    ['a request is for another account', 'REPLAY_DIFFERS', (c) => { c.exchanges[0].request.path = `/accounts/${'0'.repeat(32)}/d1/database`; }],
    ['another page was asked for', 'REPLAY_DIFFERS', (c) => { c.exchanges[1].request.query.page = '3'; }],
    ['a request is left over', 'REPLAY_DIFFERS', (c) => { c.exchanges.push(c.exchanges[2]); }],
    ['a request is missing', 'REPLAY_DIFFERS', (c) => { c.exchanges.pop(); }],
    ['the result is better than the answer', 'REPLAY_DIFFERS', (c) => { c.seen[0].items += 1; }],
    ['a failure is called a pass', 'OUTCOME_DIFFERS', (c) => { c.seen[2].ok = false; }],
    ['a step was left out', 'OUTCOME_DIFFERS', (c) => { c.seen.pop(); }],
    ['nothing was sent', 'OUTCOME_DIFFERS', (c) => { c.exchanges = []; }],
    ['another definition of the operation', 'OPERATION_OUTDATED', (c) => { c.operationDigest = `sha256:${'1'.repeat(64)}`; }],
    ['another version', 'OPERATION_OUTDATED', (c) => { c.interfaceVersion = '1.0.0'; }],
    ['an unknown field', 'BUNDLE_INVALID', (c) => { c.note = 'x'; }],
    ['an operation that does not exist', 'OPERATION_UNKNOWN', (c) => { c.operation = 'd1.query'; }],
    ['the receipt is about another operation', 'OPERATION_DIFFERS', () => {}, { operation: 'kv.list' }],
    ['the receipt counts other requests', 'REQUESTS_DIFFER', () => {}, { requests: 2 }],
    ['the receipt names other evidence', 'EVIDENCE_DIFFERS', () => {}, { evidenceDigest: digestOf('x') }],
  ];
  for (const [what, want, edit, over] of cases) assert.equal(await changed(edit, over), want, what);
  // The mock can never become a live read, by its mark or by taking the mark away from a signed record.
  assert.equal(await changed(() => {}, {}, 'live'), 'MODE_WRONG');
});

test('every field of every operation: the wrong type voids the answer, and a missing required field too', async () => {
  let checked = 0;
  const put = (body: any, path: string, value: unknown): boolean => { const parts = path.split('.'), last = String(parts.pop()); const o = parts.reduce<any>((v, k) => v?.[k], body); if (o === null || typeof o !== 'object' || o[last] === undefined || o[last] === null) return false; if (value === undefined) delete o[last]; else o[last] = value; return true; };
  for (const e of entries) {
    const { op } = operationOf(e.operation), root = op.result.shape === 'list' ? `${op.result.at}.0.` : `${op.result.at}.`;
    for (const [name, f] of Object.entries(op.result.fields)) for (const value of [undefined, { wrong: true }]) {
      if (value === undefined ? !('required' in f && f.required) : f.type === 'json') continue;
      const w = new ConnectorWorld(), input = sampleInput(op);
      let hit = false;
      const edit = async (work: Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>) => { const a = await work, body = JSON.parse(Buffer.from(a.body).toString()) as unknown; hit = put(body, root + f.from, value); return { ...a, body: Buffer.from(JSON.stringify(body)) }; };
      const host = { rest: { send: (r: any, o: any) => edit(w.mock.send(r, o)) }, graphql: { query: (r: any, o: any) => edit(w.mock.query(r, o)) } };
      const a = e.audience === 'host' ? await w.hostReader({ host }).reader.read(op.id, input) : await (e.scope.approval === 'exact' ? w.approve(w.connect().profile, op.id, input, undefined, undefined, 1, { host }) : w.connect({ host })).connector.invoke(op.id, input);
      // The first item of the mock may leave an optional field out, or a reference may be about another kind.
      if (!hit || (f.type === 'ref' && f.when)) continue;
      checked += 1;
      assert.ok(!a.ok && ['RESPONSE_DRIFT', 'RESPONSE_SCOPE'].includes(a.code), `${e.operation} ${name} ${value === undefined ? 'missing' : 'wrong'}: ${a.ok ? 'OK' : a.code}`);
    }
  }
  assert.ok(checked > 250, String(checked));
});

test('a failed read gives evidence too, and it does not verify as a pass', async () => {
  const w = new ConnectorWorld(), { op } = operationOf('d1.list');
  const read = (fault: ConnectorWorld['mock']['fault']) => { w.mock.fault = fault; const { profile } = w.connect(); return observe(op.id, [{ input: sampleInput(op) as never, next: false }], { profile, transport: w.mock, open: (t) => w.connect({ rate: {}, host: { rest: t, graphql: t } }).connector }, { key: randomBytes(32), synthetic: true }); };
  const faults: [string, NonNullable<ConnectorWorld['mock']['fault']>][] = [
    ['PROVIDER_AUTH', () => json({ success: false, errors: [{ code: 9109, message: 'Unauthorized for account api-prod-db' }] }, 403)], ['RATE_LIMITED', () => json({}, 429, { 'retry-after': '7' })], ['TRANSPORT_FAILED', () => { throw new Error('ECONNRESET api-prod-db'); }],
    ['RESPONSE_MALFORMED', () => ({ status: 200, headers: {}, body: Buffer.from('<html>api-prod-db</html>') })], ['RESPONSE_DRIFT', () => json({ success: true, errors: [], result: [{ uuid: 5, name: 'api-prod-db' }], result_info: { page: 1, total_count: 1 } })], ['PROVIDER_UNAVAILABLE', () => json({}, 503)],
  ];
  for (const [want, fault] of faults) {
    // Each has a count of its own, because a pause holds for the next read too.
    const b = await read(fault);
    assert.equal(b.seen[0]?.code, want);
    assert.ok(!JSON.stringify(b).includes('api-prod-db'), want);
    assert.equal(await code(verify(b, claimOf(b, { outcome: 'failed' }), 'fixture')), 'OK', want);
    assert.equal(await code(verify(b, claimOf(b), 'fixture')), 'OUTCOME_DIFFERS', want);
  }
  await assert.rejects(observe('d1.list', [], { profile: w.connect().profile, transport: w.mock, open: () => w.connect().connector }, { key: randomBytes(8), synthetic: true }), { code: 'KEY_INVALID' });
});

test('evidence that would keep a value or tell another story is not made', async () => {
  const make = async (edit: (body: any, headers: Record<string, string>) => void) => {
    const w = new ConnectorWorld(), { profile } = w.connect(), { op } = operationOf('d1.list');
    const transport = { send: async (r: any, o: any) => { const a = await w.mock.send(r, o), body = JSON.parse(Buffer.from(a.body).toString()) as unknown, headers = { ...a.headers }; edit(body, headers); return { status: a.status, headers, body: Buffer.from(JSON.stringify(body)) }; }, query: (r: any, o: any) => w.mock.query(r, o) };
    return observe(op.id, [{ input: sampleInput(op) as never, next: false }], { profile, transport, open: (t) => w.connect({ host: { rest: t, graphql: t } }).connector }, { key: randomBytes(32), synthetic: true });
  };
  // Sizes and counts of the account become 0 or 1. Only page numbers and totals stay.
  const b = await make((body) => { body.result[0].file_size = 987_654_321; body.result[0].num_tables = 0; });
  const item = (b.exchanges[0]?.response?.body as { result: Record<string, unknown>[] }).result[0];
  assert.deepEqual([item?.['file_size'], item?.['num_tables']], [1, 0]);
  // A name in a header, where nothing replaces it.
  assert.equal(await code(make((body, headers) => { body.result[0].version = 'orders-database'; headers['ratelimit'] = '"orders-database";r=9;t=1'; })), 'REDACTION_LEAK');
  // The real answer is refused for the credential in it. With a stand-in it would pass.
  assert.equal(await code(make((body) => { body.result[0].version = `cfut_${'a1'.repeat(20)}`; })), 'REDACTION_CHANGED');
});

test('56 rehearsed passes stay out of the published state', async () => {
  const made = (await Promise.all(entries.map((e) => runs(e.operation)))).flat(), { ledger, trust } = fixtureLedger(entries, made);
  assert.equal(project(ledger, trust, { mode: 'fixture' }).counts.all.qualified, 56);
  // Neither the mode nor the keys of a rehearsal count where the published state is made.
  assert.throws(() => project(ledger, trust, { mode: 'live' }), QualificationError);
  assert.throws(() => project(ledger, JSON.parse(readFileSync(TRUST, 'utf8')), { mode: 'fixture' }), QualificationError);
  assert.deepEqual([publishedReport().counts.all, publishedReport().observations], [{ total: 56, qualified: 0, failed: 0, open: 56 }, 0]);
});

test('offline matrix checks every catalogue row, request cost and completeness independent of order', async () => {
  const done = (await Promise.all(entries.map((e) => runs(e.operation)))).flat();
  const matrix = offlineMatrix(entries, done);
  assert.deepEqual(offlineMatrix([...entries].reverse(), [...done].reverse()), matrix);
  assert.deepEqual(matrix.rows.map((r) => r.operation), currentCatalogue().map((c) => c.operation).sort());
  for (const row of matrix.rows) assert.deepEqual([row.state, row.live, row.authorized, row.failures, row.refusalRequests, row.writes], ['passed', 'unverified', row.expected, row.expected, 0, 0], row.operation);
  const first = done[0]!;
  assert.equal(offlineMatrix(entries, done.slice(1)).rows.find((r) => r.operation === first.operation)?.state, 'incomplete');
  for (const damaged of [{ ...first, observationDigest: digestOf('another case') }, { ...first, bundle: { ...first.bundle, seen: [] } }, { ...first, refused: [] }]) {
    assert.equal(offlineMatrix(entries, [damaged, ...done.slice(1)]).rows.find((r) => r.operation === first.operation)?.state, 'incomplete');
  }
});

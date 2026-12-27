/** Each of the 56 operations against each kind of bad answer. None gives data, and each has the code of its cause. */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Answer, Operation } from '../index.ts';
import type { HostAnswer } from '../host-only.ts';
import { sampleInput } from './cases.ts';
import { json, type Fault } from './mock-cloudflare.ts';
import { ConnectorWorld, hostRegistry, registry, type Setup } from './world.ts';

const all: Operation[] = [...registry.operations, ...hostRegistry.operations];
/** A world with everything that one read of this operation needs. */
function ready(o: Operation, s: Setup = {}) {
  const w = new ConnectorWorld();
  const input = sampleInput(o);
  if (o.exposure === 'host') { const { reader } = w.hostReader(s); return { w, input, call: (signal?: AbortSignal): Promise<Answer | HostAnswer> => reader.read(o.id, input, signal ? { signal } : {}) }; }
  // The exact reads get their connector from the approval. The others get their options from the setup.
  const connector = o.approval === 'exact' ? w.approve(w.connect().profile, o.id, input, undefined, undefined, 1, s).connector : w.connect(s).connector;
  return { w, input, call: (signal?: AbortSignal): Promise<Answer | HostAnswer> => connector.invoke(o.id, input, signal ? { signal } : {}) };
}
const raw = (text: string | Uint8Array, status = 200, headers: Record<string, string> = {}) => () => ({ status, headers, body: Buffer.from(text) });
const good = { success: true, errors: [], messages: [] };
type Case = [what: string, fault: NonNullable<Fault>, rest: string, graphql?: string];
const cases: Case[] = [
  ['an empty body', raw(''), 'RESPONSE_MALFORMED'], ['a cut body', raw('{"success":true,"result":[{"id":"a'), 'RESPONSE_MALFORMED'], ['a page of HTML', raw('<html>Checking your browser</html>'), 'RESPONSE_MALFORMED'],
  ['a list at the top', raw('[]'), 'RESPONSE_MALFORMED'], ['bytes that are not text', raw(new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d])), 'RESPONSE_MALFORMED'],
  ['no result', () => json(good), 'RESPONSE_DRIFT', 'PROVIDER_REFUSED'], ['a result of another type', () => json({ ...good, result: 'text' }), 'RESPONSE_DRIFT', 'PROVIDER_REFUSED'], ['no word about success', () => json({ result: [] }), 'RESPONSE_DRIFT', 'PROVIDER_REFUSED'],
  ['a failure with status 200', () => json({ success: false, errors: [{ code: 1234, message: 'x' }] }), 'PROVIDER_REFUSED'], ['a result beside an error', () => json({ ...good, errors: [{ code: 1234, message: 'x' }], result: [], data: {} }), 'RESPONSE_DRIFT', 'PROVIDER_REFUSED'],
  ['a redirect', raw('', 302, { location: 'https://example.invalid' }), 'RESPONSE_MALFORMED'], ['a refused token', () => json({ success: false, errors: [{ code: 10000, message: 'x' }] }, 401), 'PROVIDER_AUTH'], ['a missing permission', () => json({ success: false, errors: [] }, 403), 'PROVIDER_AUTH'],
  ['nothing there', () => json({ success: false, errors: [] }, 404), 'NOT_FOUND'], ['a refused request', () => json({ success: false, errors: [] }, 400), 'PROVIDER_REFUSED'], ['a fault', () => json({}, 500), 'PROVIDER_UNAVAILABLE'], ['a fault without JSON', raw('bad gateway', 502), 'PROVIDER_UNAVAILABLE'],
  ['a limit', () => json({}, 429, { 'retry-after': '7' }), 'RATE_LIMITED'], ['a limit without JSON', raw('slow down', 429, { 'retry-after': '7' }), 'RATE_LIMITED'], ['a lost connection', () => { throw new Error('ECONNRESET synthetic-credential-alpha'); }, 'TRANSPORT_FAILED'],
  ['an echo of the credential', () => json({ ...good, result: [{ note: 'synthetic-credential-alpha' }] }), 'RESPONSE_UNSAFE'],
];

for (const [what, fault, rest, graphql = rest] of cases) test(`${what}: no operation returns data`, async () => {
  for (const o of all) {
    const { w, call } = ready(o);
    w.mock.fault = fault;
    const a = await call();
    assert.ok(!a.ok, o.id);
    assert.equal(a.code, o.request.protocol === 'graphql' ? graphql : rest, o.id);
    assert.equal(w.mock.sent.length, 1, `${o.id}: one attempt without a retry policy`);
    if (rest === 'RATE_LIMITED') assert.deepEqual([a.retryAfterMs, a.retryable], [7000, true]);
    assert.ok(!/synthetic|ECONNRESET|browser|example\.invalid/.test(JSON.stringify(a)), o.id);
    const [quota] = w.quota.report().filter((q) => q.answered + q.unknown > 0);
    assert.deepEqual([quota?.answered, quota?.unknown], rest === 'TRANSPORT_FAILED' ? [0, 1] : [1, 0], o.id);
  }
});

test('a provider that never answers: each operation ends in time, and the request stays counted', async () => {
  await Promise.all(all.map(async (o) => {
    const { w, call } = ready(o, { limits: { timeoutMs: 40 } });
    w.mock.fault = () => new Promise(() => {});
    const a = await call();
    assert.ok(!a.ok && a.code === 'TIMEOUT' && a.retryable, o.id);
    assert.equal(w.quota.report().reduce((n, q) => n + q.unknown, 0), 1, o.id);
  }));
});

test('a fault that passes: each operation tries again, counts every attempt, and gives the same data', async () => {
  for (const o of all) {
    const waits: number[] = [];
    const retry = { attempts: 3, maxWaitMs: 5000, sleep: async (ms: number) => { waits.push(ms); } };
    const plain = ready(o), s = ready(o, { host: { retry } });
    let left = 2;
    s.w.mock.fault = () => { if (left-- <= 0) return undefined; if (left === 0) throw new Error('reset'); return json({}, 503); };
    const [want, got] = [await plain.call(), await s.call()];
    assert.ok(want.ok && got.ok, o.id);
    const dataOf = (a: Answer | HostAnswer) => (a.ok ? ('data' in a ? a.data : [a.records.digest, a.page]) : null);
    assert.deepEqual(dataOf(got), dataOf(want), o.id);
    assert.equal(s.w.mock.sent.length, plain.w.mock.sent.length + 2);
    assert.deepEqual([waits.length, s.w.quota.report().reduce((n, q) => n + q.unknown, 0)], [2, 1], o.id);
  }
});

test('the resource of another account: no operation finds, names or asks for it', async () => {
  for (const o of all) {
    const { w, input } = ready(o);
    const { connector } = w.connect();
    const { reader } = w.hostReader();
    const read = (i: Record<string, unknown>): Promise<Answer | HostAnswer> => (o.exposure === 'host' ? reader.read(o.id, i) : connector.invoke(o.id, i));
    const names = Object.entries(o.input).filter(([, p]) => p.type === 'resource').map(([n]) => n);
    const foreign: Record<string, unknown>[] = [
      { ...input, target: 'beta' }, { ...input, accountId: w.beta.id }, { ...input, account_id: w.beta.id }, { ...input, target: w.beta.id },
      ...names.map((n) => ({ ...input, [n]: 'only-beta' })), ...(o.scope === 'zone' ? [{ ...input, zone: 'beta.example' }, { ...input, zone: String(w.beta.zones[0]?.['id']) }] : []),
    ];
    for (const i of foreign) {
      const a = await read(i);
      assert.ok(!a.ok && ['NOT_AVAILABLE', 'INPUT_INVALID'].includes(a.code), `${o.id} ${JSON.stringify(Object.keys(i))}: ${a.ok ? 'OK' : a.code}`);
    }
    assert.equal(w.mock.sent.length, 0, o.id);
  }
});

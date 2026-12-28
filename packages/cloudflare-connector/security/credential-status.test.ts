/** What an operator learns about a credential that fails or ends, and what a client does not. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AxalError, toUtc } from '../contracts.ts';
import type { RestTransport } from '../index.ts';
import { ownerKeys, signedManifest } from '../testing/credentials.ts';
import { id32, json } from '../testing/mock-cloudflare.ts';
import { ConnectorWorld } from '../testing/world.ts';
import { CHECK_FAILURES, checkFailure, CredentialHost, type CheckFailure, type CredentialHostOptions, type PermissionEvidence } from './credentials.ts';
import { credentialBinding, RequestQuota } from './quota.ts';

const MIN = 60_000, DAY = 24 * 60 * MIN, SECRET = 'synthetic-credential-alpha', REF = 'alpha-read';
const seen = new Set<CheckFailure>();

function setup(more: Partial<CredentialHostOptions> = {}, maxChecks = 100) {
  const w = new ConnectorWorld(), log: Record<string, unknown>[] = [], quota = new RequestQuota(':memory:', w.clock);
  let secret: () => Promise<string> = async () => SECRET;
  w.mock.tokens.set(SECRET, { id: id32('token', '1'), status: 'active' });
  quota.open({ project: 'project-a', accountId: w.alpha.id, environment: 'production', binding: credentialBinding(REF) }, maxChecks);
  const host = new CredentialHost({ budget: quota, rate: w.rate, store: { read: () => secret() }, rest: w.mock, owners: ownerKeys, clock: w.clock, audit: (e) => { log.push(e); }, ...more });
  const connector = w.connect({ host: { credentials: host, rate: more.rate ?? w.rate } }).connector;
  return { w, host, log, connector, vault: (read: () => Promise<string>) => { secret = read; }, view: () => host.status()[0]! };
}
type S = ReturnType<typeof setup>;
/** The check that `install` makes fails for this reason, and neither the message nor the answer of a client has it. */
async function fails(s: S, reason: CheckFailure, over: object = {}, signal?: AbortSignal): Promise<void> {
  await assert.rejects(s.host.install(signedManifest(s.w, REF, over), signal), (e: Error) => { assert.equal(checkFailure(e), reason); assert.ok(!`${e.stack}${JSON.stringify(e)}`.includes(reason)); return true; }, reason);
  assert.deepEqual([s.log.length, s.log[0]?.['event'], s.log[0]?.['reason']], [1, 'cloudflare.credential.check_failed', reason]);
  assert.deepEqual([s.host.status(), s.host.describe(REF)], [[], null]);
  seen.add(reason);
}
const token = (s: S, over: object): void => { s.w.mock.tokens.set(SECRET, { id: id32('token', '1'), status: 'active', ...over }); };
const answers = (response: () => ReturnType<typeof json>): RestTransport => ({ send: async () => response() });

test('each failed check has one reason, in the audit and for the operator only', async () => {
  let s = setup();
  s.vault(async () => { throw new Error(`the vault says ${SECRET}`); }); await fails(s, 'VAULT_FAILED');
  s = setup(); s.vault(async () => `${SECRET}\nsecond`); await fails(s, 'VAULT_VALUE_INVALID');
  s = setup(); s.w.mock.tokens.delete(SECRET); await fails(s, 'TOKEN_REFUSED');
  s = setup({ rest: answers(() => json({ success: false, result: null })) }); await fails(s, 'TOKEN_REFUSED');
  s = setup(); token(s, { id: id32('token', '2') }); await fails(s, 'TOKEN_NOT_THE_ONE');
  s = setup(); token(s, { status: 'disabled' }); await fails(s, 'TOKEN_NOT_ACTIVE');
  s = setup(); token(s, { status: 'expired' }); await fails(s, 'TOKEN_EXPIRED');
  const verified = (over: object) => answers(() => json({ success: true, result: { id: id32('token', '1'), status: 'active', ...over } }));
  s = setup(); const now = s.w.clock.nowMs();
  await fails(setup({ rest: verified({ expires_on: toUtc(now) }) }), 'TOKEN_EXPIRED');
  await fails(setup({ rest: verified({ not_before: toUtc(now + MIN) }) }), 'TOKEN_NOT_YET_VALID');
  await fails(setup({ rest: verified({ expires_on: 'soon' }) }), 'ANSWER_UNREADABLE');
  await fails(setup({ rest: { send: async () => ({ ...json({}), body: Buffer.from('<html>') }) } }), 'ANSWER_UNREADABLE');
  for (const status of [429, 500]) await fails(setup({ rest: answers(() => json({}, status)) }), 'PROVIDER_UNAVAILABLE');
  await fails(setup({ rest: { send: async (_, how) => { throw new Error(how.credential); } } }), 'PROVIDER_UNAVAILABLE');
  s = setup({}, 1); await s.host.install(signedManifest(s.w, REF)); s.w.clock.advance(20 * MIN); await assert.rejects(s.host.prepare(REF)); assert.equal(s.view().lastFailure?.reason, 'BUDGET_REFUSED'); seen.add('BUDGET_REFUSED');
  s = setup(); s.w.rate.scope(s.w.alpha.id, 'production').block(MIN); await fails(s, 'RATE_REFUSED');
  s = setup({ checkTimeoutMs: 20 }); s.vault(() => new Promise(() => {})); await fails(s, 'TIME_LIMIT');
  const stop = new AbortController(); s = setup(); s.vault(() => { stop.abort(); return new Promise(() => {}); }); await fails(s, 'WITHDRAWN', {}, stop.signal);
  // The manifest ends while the vault answers.
  s = setup(); const { w } = s; s.vault(async () => { w.clock.advance(2 * MIN); return SECRET; }); await fails(s, 'MANIFEST_EXPIRED', { expiresAt: toUtc(w.clock.nowMs() + MIN) });
});

test('with separate evidence, a policy that differs is not one that nobody could read', async () => {
  const good = (s: ConnectorWorld): PermissionEvidence => { const m = signedManifest(s, REF).manifest; return { tokenId: m.tokenId, status: 'active', permissionGroups: m.permissionGroups, accountId: m.accountId, zones: m.zones, observedAt: toUtc(s.clock.nowMs()) }; };
  for (const [reason, read] of [
    ['POLICY_DIFFERS', async (w: ConnectorWorld) => ({ ...good(w), permissionGroups: ['Zone Read'] })], ['POLICY_DIFFERS', async (w: ConnectorWorld) => ({ ...good(w), observedAt: toUtc(w.clock.nowMs() - 2 * DAY) })],
    ['POLICY_UNREADABLE', async () => null], ['POLICY_UNREADABLE', async () => { throw new Error(SECRET); }],
  ] as [CheckFailure, (w: ConnectorWorld) => Promise<PermissionEvidence | null>][]) {
    const s: S = setup({ evidence: { read: () => read(s.w) } });
    await fails(s, reason);
  }
});

test('a state that fails is not blamed on the token', async () => {
  const { rate: whole } = setup().w;
  let damaged = false;
  const s = setup({ rate: { identity: whole.identity, scope: (a: string, e: 'production') => { if (damaged) throw new AxalError('STATE_CORRUPT', 'damaged'); return whole.scope(a, e); } } as never });
  await s.host.install(signedManifest(s.w, REF));
  damaged = true; s.w.clock.advance(20 * MIN);
  await assert.rejects(s.host.prepare(REF), { code: 'STATE_CORRUPT' });
  assert.deepEqual([s.view().state, s.view().lastFailure?.reason], ['expired', 'RATE_STATE_FAILED']);
  const late = setup(), { rate } = late.w;
  let asked = 0;
  // It fails only when the place is taken, in the middle of the check.
  const t = setup({ rate: { identity: rate.identity, scope: (a: string, e: 'production') => ({ ...rate.scope(a, e), rateGroup: rate.scope(a, e).rateGroup, waitMs: () => 0, reserve: () => { asked += 1; throw new AxalError('STATE_REPLACED', 'replaced'); } }) } as never });
  await fails(t, 'RATE_STATE_FAILED');
  assert.equal(asked, 1);
  assert.equal(checkFailure(new Error('x')), 'UNKNOWN'); assert.equal(checkFailure(new AxalError('MANIFEST_INVALID', 'x')), 'UNKNOWN'); seen.add('UNKNOWN');
});

test('the status warns before a token or a manifest ends, and tells a token without an end from an unknown one', async () => {
  const s = setup(), end = s.w.clock.nowMs() + 20 * DAY;
  token(s, { expires_on: toUtc(end) });
  await s.host.install(signedManifest(s.w, REF, { expiresAt: toUtc(end + 5 * DAY) }));
  assert.deepEqual([s.view().tokenExpiresAt, s.view().manifestExpiresAt, s.view().attention, s.view().lastFailure], [toUtc(end), toUtc(end + 5 * DAY), [], null]);
  assert.equal(s.log[0]?.['tokenExpiresAt'], toUtc(end));
  s.w.clock.advance(6 * DAY);
  assert.deepEqual([s.view().state, s.view().tokenExpiresAt, s.view().attention], ['expired', toUtc(end), ['TOKEN_ENDS_SOON']], 'known also when the lease has ended');
  s.w.clock.advance(5 * DAY);
  assert.deepEqual(s.view().attention, ['TOKEN_ENDS_SOON', 'MANIFEST_ENDS_SOON']);
  const none = setup(); token(none, {});
  await none.host.install(signedManifest(none.w, REF));
  assert.equal(none.view().tokenExpiresAt, null);
  assert.ok(none.view().attention.includes('TOKEN_HAS_NO_END'));
  const early = setup({ warnBeforeMs: 30 * DAY }); token(early, { expires_on: toUtc(end) });
  await early.host.install(signedManifest(early.w, REF, { expiresAt: toUtc(end + 20 * DAY) }));
  assert.deepEqual(early.view().attention, ['TOKEN_ENDS_SOON']);
});

test('failures in a row are counted, end with a success, and a client never learns the reason', async () => {
  const s = setup(); await s.host.install(signedManifest(s.w, REF));
  s.w.clock.advance(20 * MIN);
  s.vault(async () => { throw new Error('locked'); });
  const start = s.w.clock.nowMs(), first = await s.connector.invoke('workers.list', { target: 'main' });
  assert.ok(!first.ok && first.code === 'CREDENTIAL_UNAVAILABLE' && !JSON.stringify(first).includes('VAULT'));
  assert.deepEqual(s.view().lastFailure, { at: toUtc(start), reason: 'VAULT_FAILED', inARow: 1, nextCheckAt: toUtc(start + 1000) });
  assert.ok(s.view().attention.includes('LAST_CHECK_FAILED'));
  s.w.clock.advance(1000);
  await assert.rejects(s.host.prepare(REF));
  assert.deepEqual([s.view().lastFailure?.inARow, s.view().lastFailure?.nextCheckAt], [2, toUtc(start + 3000)]);
  assert.deepEqual(s.log.slice(1).map((e) => [e['event'], e['reason'], e['inARow']]), [['cloudflare.credential.check_failed', 'VAULT_FAILED', 1], ['cloudflare.credential.check_failed', 'VAULT_FAILED', 2]]);
  assert.ok(!JSON.stringify([s.log, s.host.status()]).includes('locked'));
  s.w.clock.advance(2000); s.vault(async () => SECRET);
  await s.host.prepare(REF);
  assert.deepEqual([s.view().state, s.view().lastFailure, s.view().attention.includes('LAST_CHECK_FAILED')], ['active', null, false]);
  // A refusal in the middle of the work is in the audit once, also when several reads meet it.
  s.host.rejected(REF); s.host.rejected(REF); s.host.rejected('other');
  assert.equal(s.log.filter((e) => e['event'] === 'cloudflare.credential.rejected').length, 1);
});

test('an audit that fails neither hides why a check failed nor keeps a refused lease', async () => {
  let broken = false;
  const s = setup({ audit: () => { if (broken) throw new Error('disk full'); } });
  await s.host.install(signedManifest(s.w, REF));
  broken = true;
  s.host.rejected(REF);
  assert.equal(s.view().state, 'rejected');
  s.w.mock.tokens.delete(SECRET);
  await assert.rejects(s.host.prepare(REF), { code: 'CREDENTIAL_REFUSED' });
  assert.deepEqual([s.view().state, s.view().lastFailure?.reason], ['none', 'TOKEN_REFUSED']);
});

test('the operator guide explains every reason and every warning, and each reason was seen here', () => {
  const guide = readFileSync(new URL('../docs/operator-guide.md', import.meta.url), 'utf8'), rows = [...guide.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]);
  for (const r of CHECK_FAILURES) assert.ok(rows.includes(r), r);
  for (const a of ['TOKEN_ENDS_SOON', 'TOKEN_HAS_NO_END', 'MANIFEST_ENDS_SOON', 'LAST_CHECK_FAILED']) assert.ok(rows.includes(a), a);
  assert.deepEqual([...seen].sort(), [...CHECK_FAILURES].sort());
});

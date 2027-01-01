/** Offline consumer used by the installed version rehearsal. All identities and provider traffic are synthetic. */
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digestOf, ManualClock, sha256, toUtc } from '@axalnetwork/engineering-contracts';
import {
  createConnector, createRegistry, coreOperations, CredentialHost, credentialBinding, INTERFACE_VERSION,
  parseProfile, RequestQuota, SharedState, signManifest,
} from '@axalnetwork/cloudflare-connector';
import { buildAccount, json, MockCloudflare, READ_GROUPS, SyntheticAuthorization, syntheticRendering, targetOf } from '@axalnetwork/cloudflare-connector/testing';

const [folder, when, scenario = 'inspect'] = process.argv.slice(2);
const clock = new ManualClock(when);
const older = INTERFACE_VERSION === '3.1.0';
assert.ok(older || INTERFACE_VERSION === '4.0.0');
// No environment credentials or fetch are read, even when the caller supplied them.
globalThis.fetch = () => Promise.reject(new Error('the rehearsal has no network'));
const project = 'papertrail-lab';
const aliases = ['orchard', 'meadow'];
const accounts = aliases.map(a => buildAccount(`synthetic-${a}`));
const tokens = aliases.map(a => `synthetic-package-test-${a}`);
const ids = aliases.map(a => sha256(`fixture token ${a}`).slice(-32));
const priorToken = sha256('withdrawn before backup').slice(-32);
const profile = parseProfile({ schemaVersion: '1.0.0', kind: 'CloudflareProjectProfile', project, revision: 1, targets: accounts.map((a, i) => targetOf(a, aliases[i], aliases[i], ['api', 'web'], i === 0 ? 'production' : 'staging')) });
const policy = {
  schemaVersion: '1.0.0', kind: 'CloudflareRatePolicy', rateGroup: 'papertrail-reads', revision: 1,
  windowMs: 600_000, requestsPerWindow: scenario === 'wrong-policy' ? 39 : 40, graphqlPerWindow: 20, requestsPerOperation: 20,
  scopes: profile.targets.map(({ accountId, environment }) => ({ accountId, environment })),
};
const index = ['second', 'stopped-token', 'retry-cancel', 'interrupt', 'pause-new', 'cancelled'].includes(scenario) ? 1 : 0;
const target = profile.targets[index];
const counts = { reads: 0, checks: 0, writes: 0, retries: 0 };
const providerFile = join(folder, 'provider.jsonl'), auditFile = join(folder, 'audit.jsonl');
const mock = new MockCloudflare(accounts, Object.fromEntries(tokens.map((t, i) => [t, [accounts[i].id]])));
const expires = clock.nowMs() + 1000;
tokens.forEach((t, i) => mock.tokens.set(t, { id: ids[i], status: 'active', ...(scenario === 'expired-budget' ? { expires_on: toUtc(expires) } : {}) }));
const transport = { send: async (request, options) => {
  assert.ok(request.method === 'GET');
  const alias = aliases[accounts.findIndex(a => request.path.startsWith(`/accounts/${a.id}/`))];
  assert.ok(alias, 'the request must use a mapped account');
  const check = request.path.endsWith('/tokens/verify');
  const kind = check ? 'check' : 'read';
  counts[check ? 'checks' : 'reads']++;
  appendFileSync(providerFile, `${JSON.stringify({ version: INTERFACE_VERSION, alias, kind, at: clock.nowMs() })}\n`, { mode: 0o600 });
  if (!check && scenario === 'interrupt') process.exit(91);
  return mock.send(request, options);
} };
mock.fault = (request, _, respond) => {
  if (request.path?.endsWith('/tokens/verify')) return respond();
  if (scenario === 'pause-old' || scenario === 'pause-new') return json({}, 429, { 'retry-after': scenario === 'pause-old' ? '720' : '900' });
  if ((scenario === 'retry' || scenario === 'retry-cancel') && counts.reads === 1) return json({}, 503);
  return respond();
};

let state, quota;
const freshGrant = scenario === 'new-grant';
const auth = new SyntheticAuthorization(project, freshGrant ? ['cloudflare.read', 'synthetic-new-task'] : ['cloudflare.read']);
const scope = t => ({ project, accountId: t.accountId, environment: t.environment });
const audit = { record(entry) {
  // Retain a digest and fixed outcome only. The body and credential never enter this journal.
  const line = { at: clock.nowMs(), version: INTERFACE_VERSION, outcome: entry.outcome ?? entry.event, digest: digestOf(entry) };
  appendFileSync(auditFile, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  return line.digest;
} };
try {
  state = older ? new SharedState(join(folder, 'rate.db'), clock) : new SharedState(join(folder, 'rate.db'), clock, [policy]);
  quota = new RequestQuota(join(folder, 'quota.db'), clock);
  for (const [i, t] of profile.targets.entries()) {
    quota.open({ ...scope(t), binding: auth.binding }, i === 0 ? 4 : 6);
    quota.open({ ...scope(t), binding: credentialBinding(t.credentialRef) }, 14);
  }
  let outcome = 'INSPECTED', reconciled = 0, expiredBeforeCall = false, credentialChecksDuringCall = 0;
  if (scenario === 'warm') {
    state.revoke(priorToken);
    // One identity rotated before the transition. Lower revisions remain invalid after upgrading.
    state.advance('meadow', 2);
  }
  if (scenario === 'recover') reconciled = quota.reconcile(60_000);
  if (scenario === 'post-copy-withdrawal') {
    state.revoke(ids[1]); state.advance('meadow', 3);
    const body = { withdrawn: ['meadow'], revision: 3, grant: 'orchard' };
    writeFileSync(join(folder, 'withdrawals.json'), `${JSON.stringify(body)}\n`, { mode: 0o600, flag: 'wx' });
    audit.record({ event: 'WITHDRAWAL', ...body });
    outcome = 'WITHDRAWN';
  }
  if (scenario === 'replay-withdrawal') {
    const record = JSON.parse(readFileSync(join(folder, 'withdrawals.json'), 'utf8'));
    assert.deepEqual(record, { withdrawn: ['meadow'], revision: 3, grant: 'orchard' });
    state.revoke(ids[1]); state.advance('meadow', record.revision);
    audit.record({ event: 'WITHDRAWAL_REPLAYED', ...record });
    outcome = 'REPLAYED';
  }
  const calls = ['warm', 'second', 'pause-old', 'retry', 'retry-cancel', 'expired-budget', 'interrupt', 'pause-new', 'stopped-token', 'stopped-grant', 'cancelled', 'new-grant'];
  if (calls.includes(scenario)) {
    const withdrawn = existsSync(join(folder, 'withdrawals.json')) && JSON.parse(readFileSync(join(folder, 'withdrawals.json'), 'utf8')).grant;
    if (withdrawn === target.alias && !freshGrant) auth.active = false;
    const owner = generateKeyPairSync('ed25519').privateKey;
    const credentials = new CredentialHost({ store: { read: async () => tokens[index] }, rest: transport,
      audit: audit.record, owners: new Map([['rehearsal-owner', createPublicKey(owner)]]), clock, budget: quota, state, rate: state,
      ...(older ? { requestsPerWindow: 40 } : {}) });
    if (auth.active) {
      const credential = signManifest({ schemaVersion: '2.0.0', kind: 'CloudflareCredentialManifest', credentialRef: target.credentialRef, project,
        environment: target.environment, revision: state.revision(target.credentialRef) || 1, secretRef: target.credentialRef,
        tokenType: 'account', tokenId: ids[index], accountId: target.accountId, zones: accounts[index].zones.map(z => z.id),
        r2Jurisdictions: ['default'], permissionGroups: [...READ_GROUPS], rateGroup: policy.rateGroup,
        issuedAt: toUtc(clock.nowMs() - 60_000), expiresAt: toUtc(clock.nowMs() + 86_400_000),
      }, 'rehearsal-owner', owner);
      if (scenario === 'stopped-token') {
        await assert.rejects(() => credentials.install(credential), { code: 'MANIFEST_INVALID', message: /token was revoked/ });
        outcome = 'MANIFEST_INVALID';
      } else {
        await credentials.install(credential);
      }
    }
    if (scenario !== 'stopped-token') {
      const signal = new AbortController();
      if (scenario === 'cancelled') signal.abort();
      if (scenario === 'expired-budget') {
        clock.advance(2000);
        expiredBeforeCall = credentials.status().find(lease => lease.credentialRef === target.credentialRef)?.state === 'expired';
      }
      const connector = createConnector({ registry: createRegistry(coreOperations), profile, authorization: auth, credentials, rate: state, budget: quota, audit,
        rendering: syntheticRendering, rest: transport, clock, cursorKey: Buffer.alloc(32, 11),
        ...(older ? { limits: { requestsPerWindow: 40, requestsPerOperation: 20 } } : {}),
        retry: { attempts: 2, maxWaitMs: 10_000, sleep: async () => { counts.retries++; if (scenario === 'retry-cancel') { signal.abort(); throw new Error('simulated cancellation'); } } },
      });
      const checks = counts.checks;
      const answer = await connector.invoke('workers.list', { target: target.alias }, { signal: signal.signal });
      credentialChecksDuringCall = counts.checks - checks;
      outcome = answer.ok ? 'OK' : answer.code;
      const before = counts.reads + counts.checks;
      const outside = await connector.invoke('workers.list', { target: 'other' });
      assert.equal(outside.code, 'NOT_AVAILABLE');
      assert.equal(counts.reads + counts.checks, before);
    }
  }
  const limits = Object.fromEntries(profile.targets.map(t => [t.alias, Object.fromEntries(quota.report().filter(q => q.accountId === t.accountId).map(q => [q.binding === auth.binding ? 'task' : 'checks', { answered: q.answered, open: q.open, unknown: q.unknown, notSent: q.notSent, remaining: q.remaining }]))]));
  assert.equal(mock.writes.length, 0);
  console.log(JSON.stringify({ version: INTERFACE_VERSION, outcome, reconciled, expiredBeforeCall, credentialChecksDuringCall, counts, limits,
    previousWithdrawal: state.isRevoked(priorToken), laterWithdrawal: state.isRevoked(ids[1]), revision: state.revision('meadow'), rate: older ? null : state.report() }));
} catch (error) {
  // Expected refusals contain only stable codes and, for the busy state, a bounded wait.
  if (!['STATE_IN_USE', 'STATE_UNAVAILABLE', 'RATE_POLICY_CONFLICT'].includes(error?.code)) throw error;
  const waitSeconds = Number(/in (\d+) seconds/.exec(error.message)?.[1]) || null;
  console.log(JSON.stringify({ version: INTERFACE_VERSION, outcome: error.code, waitSeconds, counts }));
  process.exitCode = 2;
} finally { quota?.dispose(); state?.close(); }

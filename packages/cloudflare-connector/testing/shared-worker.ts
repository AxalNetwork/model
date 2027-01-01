/**
 * One whole MCP server on the mock, whose limits are in files that other servers use too. `shared-limits.test.ts`
 * starts several, kills some and starts them again. Each request to the provider is written down before it is answered.
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BudgetPort } from '../index.ts';
import { serveStdio } from '../mcp/stdio.ts';
import { CredentialHost } from '../security/credentials.ts';
import { credentialBinding, RequestQuota } from '../security/quota.ts';
import { SharedState } from '../security/rate.ts';
import { ownerKeys, signedManifest } from './credentials.ts';
import { id32, json } from './mock-cloudflare.ts';
import { ConnectorWorld } from './world.ts';

const [folder = '', name = '', reads = '0', checks = '0', perWindow = '600', change = '{}'] = process.argv.slice(2);
const TOKEN = 'synthetic-credential-alpha', w = new ConnectorWorld({ extra: 60 });
const state = new SharedState(join(folder, 'state.db'), w.clock, w.policies({ requestsPerWindow: Number(perWindow), graphqlPerWindow: 1, requestsPerOperation: Number(perWindow), ...JSON.parse(change) as object })), quota = new RequestQuota(join(folder, 'quota.db'), w.clock);
w.mock.tokens.set(TOKEN, { id: id32('token', '1'), status: 'active' });
let n = 0;
w.mock.fault = async (r, _, answer) => {
  const check = 'path' in r && r.path.endsWith('/tokens/verify');
  appendFileSync(join(folder, 'provider.log'), `${check ? 'check' : 'read'} ${name}\n`);
  await new Promise((resolve) => setTimeout(resolve, 2));
  // Every second read fails, so the connector tries again.
  n += 1;
  return !check && n % 2 === 0 ? json({}, 503) : answer();
};
const scope = { project: 'project-a', accountId: w.alpha.id, environment: 'production' as const };
quota.open({ ...scope, binding: credentialBinding('alpha-read') }, Number(checks));
quota.open({ ...scope, binding: 'one-task' }, Number(reads));
// All servers work for one task, so they have one limit whatever grant each one has.
const budget: BudgetPort = { money: 'unknown', admit: (a) => quota.admit({ ...a, binding: 'one-task' }), settle: (id, outcome) => { quota.settle(id, outcome); } };
const credentials = new CredentialHost({ store: { read: async () => TOKEN }, rest: w.mock, owners: ownerKeys, clock: w.clock, budget: quota, state, rate: state });
let installed = 'OK';
try { await credentials.install(signedManifest(w, 'alpha-read')); } catch (error) { installed = String((error as { code?: unknown }).code); }
process.stderr.write(`${installed}\n`);
const { connector } = w.connect({ host: { credentials, rate: state, budget, retry: { attempts: 3, maxWaitMs: 3_600_000, sleep: async () => {} } } });
const { undelivered } = await serveStdio(connector, { input: process.stdin, output: process.stdout });
process.stderr.write(`peak-rss-kib=${process.resourceUsage().maxRSS}
`);
if (undelivered > 0) process.exitCode = 1;

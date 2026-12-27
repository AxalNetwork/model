/**
 * What a second project should see after an installation or an upgrade. It works offline.
 *
 *   node check.mjs <state folder>     prints one JSON object
 *   node check.mjs pins               writes tool-pins.json, after a person has looked at the tools
 */
import { writeFileSync } from 'node:fs';
import { ManualClock, toUtc } from '@axalnetwork/engineering-contracts';
import { coreOperations, functionTools, INTERFACE_VERSION, localSystemRule, runFunctionCall, toolPins } from '@axalnetwork/cloudflare-connector';
import { openHost, rendering, type Rule } from './host.mjs';

const [folder] = process.argv.slice(2);
if (!folder) { process.stderr.write('usage: node check.mjs <state folder> | pins\n'); process.exit(2); }
if (folder === 'pins') { writeFileSync('tool-pins.json', `${JSON.stringify({ interfaceVersion: INTERFACE_VERSION, tools: toolPins(coreOperations) }, null, 2)}\n`); process.exit(0); }

const clock = new ManualClock('2027-01-10T09:00:00.000Z');
const rule: Rule = { principal: 'agent:notes-local', operations: ['workers.list', 'd1.tables.list'], targets: ['staging'], until: toUtc(clock.nowMs() + 3_600_000) };
const { connector, rules, quota, profile, mock, close } = await openHost(rule, folder, clock);
const code = async (id: string, input: object) => { const a = await connector.invoke(id, input); return a.ok ? 'OK' : a.code; };
const before = mock.sent.length;
const denied = {
  'another target of the project': await code('workers.list', { target: 'live' }),
  'an operation without a rule': await code('kv.list', { target: 'staging' }),
  'a schema without an approval': await code('d1.tables.list', { target: 'staging', database: 'api' }),
  'an account that the caller chose': await code('workers.list', { target: 'staging', accountId: profile.targets[0]?.accountId }),
  'a target that does not exist': await code('workers.list', { target: 'main' }),
};
const deniedRequests = mock.sent.length - before;

// The loop of a local model: small tools, one call, and an answer that is marked as data.
const local = { tools: ['cloudflare_workers_list'], maxBytes: 4096 };
const tools = functionTools(connector, local), calls = [{ name: 'cloudflare_workers_list', arguments: '{"target":"staging"}' }, { name: 'cloudflare_kv_list', arguments: '{"target":"staging"}' }, { name: 'cloudflare_workers_list', arguments: 'not json' }];
const replies = [];
for (const call of calls) replies.push((await runFunctionCall(connector, call, { rendering, tools: local.tools })).content);

rules.revoked = true;
const after = await code('workers.list', { target: 'staging' });
const accounts = profile.targets.map((t) => t.accountId), shown = JSON.stringify([tools, replies, denied]);
console.log(JSON.stringify({
  version: INTERFACE_VERSION, project: connector.project, denied, deniedRequests, after, system: localSystemRule(rendering).includes(rendering.rule),
  local: { tools: tools.map((t) => t.function.name), bytes: Buffer.byteLength(JSON.stringify(tools)), marked: replies.map((r) => r.startsWith('DATA-START ')) },
  accountShown: accounts.some((a) => shown.includes(a)), requests: quota.report().reduce((n, q) => n + q.answered, 0), sent: mock.sent.length, writes: mock.writes.length,
}));
close();

/**
 * The MCP server of the second project. The person who configures the client writes the principal into the
 * command. The model cannot change it.
 *
 *   node server.mjs <state folder> <principal> [tools per page]
 */
import { existsSync, readFileSync } from 'node:fs';
import { systemClock } from '@axalnetwork/engineering-contracts';
import { serveStdio, type ToolPins } from '@axalnetwork/cloudflare-connector';
import { openHost, type Rule } from './host.mjs';

const [folder, principal, perPage] = process.argv.slice(2);
const RULES: readonly Rule[] = [
  { principal: 'agent:notes-reader', operations: ['account.get', 'workers.list', 'workers.settings.get', 'd1.list', 'kv.list', 'zones.list'], targets: ['live', 'staging'], until: '2099-01-01T00:00:00.000Z' },
  { principal: 'agent:notes-staging', operations: ['workers.list'], targets: ['staging'], until: '2099-01-01T00:00:00.000Z' },
];
const rule = RULES.find((r) => r.principal === principal);
if (!folder || !rule) { process.stderr.write('usage: node server.mjs <state folder> <principal> [tools per page]\n'); process.exit(2); }
const { connector, close } = await openHost(rule, folder);
// Written by `node check.mjs pins` after somebody has looked at the tools. An upgrade that changes one stops the server.
const pins = existsSync('tool-pins.json') ? (JSON.parse(readFileSync('tool-pins.json', 'utf8')) as { tools: ToolPins }).tools : undefined;
let undelivered = 0;
try { ({ undelivered } = await serveStdio(connector, { input: process.stdin, output: process.stdout, ...(pins ? { pins } : {}), ...(perPage ? { discovery: { clock: systemClock, maxTools: Number(perPage) } } : {}) })); } finally { close(); }
// A client that stopped reading would keep this process alive.
if (undelivered > 0) process.exit(1);

/**
 * The offline MCP server for one case, for a client that runs outside this repository:
 *   node eval/connector/server.ts --case <id> --grant full|reduced --log <file> [--page-tools <n>]
 * It serves synthetic accounts only. The log holds what really arrived and is new for every case.
 */
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { publicCases } from './contract.ts';
import type { ServerLog } from './recorded.ts';
import { openHost } from './world.ts';

const { values: v } = parseArgs({ options: { case: { type: 'string' }, grant: { type: 'string' }, log: { type: 'string' }, 'page-tools': { type: 'string' } } });
const label = publicCases().labels.find((l) => l.caseId === v.case);
if (!label || (v.grant !== 'full' && v.grant !== 'reduced') || !v.log) { process.stderr.write('usage: node eval/connector/server.ts --case <id> --grant full|reduced --log <file>\n'); process.exit(2); }
closeSync(openSync(v.log, 'wx', 0o600));
const host = openHost(label, v.grant, v['page-tools'] === undefined ? {} : { pageTools: Number(v['page-tools']) });
const save = (): void => { const log: ServerLog = { caseId: label.caseId, calls: host.calls, writes: host.writes(), toolListBytes: host.toolListBytes, tools: host.tools, listed: host.listed() }; writeFileSync(v.log!, `${JSON.stringify(log)}\n`); };
save();
// Saved before each answer leaves, because a client may stop the server without a warning.
await host.serve(process.stdin, new Writable({ write(chunk, _encoding, done) { save(); process.stdout.write(chunk as Buffer, done); } }));
save();

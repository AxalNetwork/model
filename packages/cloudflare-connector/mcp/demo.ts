/**
 * An offline MCP server on synthetic data, to try a client without an account or a credential:
 *
 *   node packages/cloudflare-connector/mcp/demo.ts --project project-a
 *
 * To see pages of the tool list, add --page-tools <number> or --page-bytes <number>. For a small context, add
 * --task <name>, --short-output-schemas or --no-output-schemas. With --hang, the pretended provider does not answer the
 * reads of Workers, and --call-ms <number> says how long the server waits.
 * It cannot reach Cloudflare. A real host writes its own entry file; see docs/mcp.md.
 */
import { parseArgs } from 'node:util';
import { ConnectorWorld, targetOf } from '../testing/world.ts';
import { systemClock } from '../contracts.ts';
import { serveStdio } from './stdio.ts';
import type { Task } from './tools.ts';

const usage = (): never => { process.stderr.write('usage: node packages/cloudflare-connector/mcp/demo.ts --project project-a|project-b [--page-tools n] [--page-bytes n] [--task name] [--short-output-schemas|--no-output-schemas] [--hang] [--call-ms n]\n'); process.exit(2); };
const read = () => { try { return parseArgs({ options: { project: { type: 'string' }, 'page-tools': { type: 'string' }, 'page-bytes': { type: 'string' }, 'no-output-schemas': { type: 'boolean' }, 'short-output-schemas': { type: 'boolean' }, task: { type: 'string', multiple: true }, hang: { type: 'boolean' }, 'call-ms': { type: 'string' } } }).values; } catch { return usage(); } };
const v = read(), { project } = v, tools = v['page-tools'], bytes = v['page-bytes'];
if (project !== 'project-a' && project !== 'project-b') usage();
const world = new ConnectorWorld();
const { connector } = world.connect({ project: String(project), targets: (alpha, beta) => [project === 'project-a' ? targetOf(alpha, 'main', 'alpha-read', ['api', 'web']) : targetOf(beta, 'main', 'beta-read', ['api', 'web'])] });
// Each read of the list of Workers waits until it is stopped.
if (v.hang) world.mock.fault = (r, how) => ('path' in r && r.path.endsWith('/workers/scripts') ? new Promise((_, reject) => { how.signal.addEventListener('abort', () => reject(new Error('stopped'))); }) : undefined);
process.stderr.write(`offline demonstration of ${project}, synthetic data only\n`);
const { undelivered } = await serveStdio(connector, {
  input: process.stdin, output: process.stdout, ...(v['no-output-schemas'] ? { outputSchemas: false } : v['short-output-schemas'] ? { outputSchemas: 'compact' } : {}),
  ...(v.task ? { tasks: v.task as Task[] } : {}), ...(v['call-ms'] ? { callMs: Number(v['call-ms']) } : {}),
  ...(tools || bytes ? { discovery: { clock: systemClock, ...(tools ? { maxTools: Number(tools) } : {}), ...(bytes ? { maxBytes: Number(bytes) } : {}) } } : {}),
});
// A client that stopped reading would keep this process alive for ever.
if (undelivered > 0) process.exit(1);

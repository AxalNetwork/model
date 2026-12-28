/**
 * An offline MCP server on synthetic data, to try a client without an account or a credential:
 *
 *   node packages/cloudflare-connector/mcp/demo.ts --project project-a
 *
 * To see pages of the tool list, add --page-tools <number>, --page-bytes <number> or --no-output-schemas.
 * It cannot reach Cloudflare. A real host writes its own entry file; see docs/mcp.md.
 */
import { parseArgs } from 'node:util';
import { ConnectorWorld, targetOf } from '../testing/world.ts';
import { systemClock } from '../contracts.ts';
import { serveStdio } from './stdio.ts';

const usage = (): never => { process.stderr.write('usage: node packages/cloudflare-connector/mcp/demo.ts --project project-a|project-b [--page-tools n] [--page-bytes n] [--no-output-schemas]\n'); process.exit(2); };
const read = () => { try { return parseArgs({ options: { project: { type: 'string' }, 'page-tools': { type: 'string' }, 'page-bytes': { type: 'string' }, 'no-output-schemas': { type: 'boolean' } } }).values; } catch { return usage(); } };
const v = read(), { project } = v, tools = v['page-tools'], bytes = v['page-bytes'];
if (project !== 'project-a' && project !== 'project-b') usage();
const world = new ConnectorWorld();
const { connector } = world.connect({ project: String(project), targets: (alpha, beta) => [project === 'project-a' ? targetOf(alpha, 'main', 'alpha-read', ['api', 'web']) : targetOf(beta, 'main', 'beta-read', ['api', 'web'])] });
process.stderr.write(`offline demonstration of ${project}, synthetic data only\n`);
const { undelivered } = await serveStdio(connector, {
  input: process.stdin, output: process.stdout, ...(v['no-output-schemas'] ? { outputSchemas: false } : {}),
  ...(tools || bytes ? { discovery: { clock: systemClock, ...(tools ? { maxTools: Number(tools) } : {}), ...(bytes ? { maxBytes: Number(bytes) } : {}) } } : {}),
});
// A client that stopped reading would keep this process alive for ever.
if (undelivered > 0) process.exit(1);

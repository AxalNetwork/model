/**
 * An offline MCP server on synthetic data, to try a client without an account or a credential:
 *
 *   node packages/cloudflare-connector/mcp/demo.ts --project project-a
 *
 * It cannot reach Cloudflare. A real host writes its own entry file; see docs/mcp.md.
 */
import { ConnectorWorld, targetOf } from '../testing/world.ts';
import { serveStdio } from './server.ts';

const [flag, project, ...more] = process.argv.slice(2);
if (flag !== '--project' || (project !== 'project-a' && project !== 'project-b') || more.length) {
  process.stderr.write('usage: node packages/cloudflare-connector/mcp/demo.ts --project project-a|project-b\n');
  process.exit(2);
}
const world = new ConnectorWorld();
const { connector } = world.connect({ project, targets: (alpha, beta) => [project === 'project-a' ? targetOf(alpha, 'main', 'alpha-read', ['api', 'web']) : targetOf(beta, 'main', 'beta-read', ['api', 'web'])] });
process.stderr.write(`offline demonstration of ${project}, synthetic data only\n`);
await serveStdio(connector, { input: process.stdin, output: process.stdout });

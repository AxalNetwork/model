/** An MCP server of your own over stdio. Codex, Claude Code and other clients start it as a command. */
import { serveStdio } from '@axalnetwork/cloudflare-connector';
import { syntheticHost } from '@axalnetwork/cloudflare-connector/testing';

await serveStdio(syntheticHost().connector, { input: process.stdin, output: process.stdout });

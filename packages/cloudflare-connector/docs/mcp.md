# MCP server and local models

**Status:** proposed. Issue #37. Tested offline with this server's own tests, the official TypeScript SDK
1.32.3, the connection check of Claude Code 2.1.358, and Codex 0.180.0, which connected and listed all 39
tools. In neither Claude Code nor Codex has a model called a tool. No model has chosen tools in a measured test.

The server speaks MCP over stdio, in version `2026-07-28` and in the older `2025-11-25` and `2025-06-18`.
It offers one tool for each operation the caller has now, and `cloudflare_targets` for the names to use.
It has no tool that takes a URL, a query, SQL or code.

## Try it without an account

All three clients start the same offline demonstration with synthetic data. Run them from the root of the
repository, after `npm ci`.

**Claude Code:** copy [claude-code.mcp.json](../examples/claude-code.mcp.json) to `.mcp.json`, or run:

```bash
claude mcp add cloudflare -- node packages/cloudflare-connector/mcp/demo.ts --project project-a
```

**Codex:** copy [codex.config.toml](../examples/codex.config.toml) into `.codex/config.toml`.
In your user configuration, add `cwd` with the absolute path of the repository: Codex starts the server elsewhere.

**Local MLX agents:** [stdio_client.py](../examples/stdio_client.py) needs only Python. Give `run_turns` a
function that calls your model: it gets the messages and the tool definitions for the chat template, and
returns text or a list of calls.

```bash
python3 packages/cloudflare-connector/examples/stdio_client.py
```

In TypeScript, skip the server and use the connector directly:

```ts
import { functionTools, localSystemRule, runFunctionCall } from '../packages/cloudflare-connector/index.ts';
import { brokerRendering as rendering } from '../packages/cloudflare-connector/host/index.ts';

const tools = functionTools(connector); // for the chat template
messages.push({ role: 'system', content: localSystemRule(rendering) });
messages.push(await runFunctionCall(connector, call, { rendering })); // never throws for a bad call
```

## A real host

Write an entry file that builds the connector, as in [host.ts](../examples/host.ts), and then:

```ts
const { connector } = await openProject(host);
await serveStdio(connector, { input: process.stdin, output: process.stdout });
```

- One server process serves one project and one principal. A client cannot switch either.
- The host reads the profile and the credential itself. Neither belongs in `.mcp.json`, in `config.toml` or
  in an environment variable that the client sees.
- An application in another repository installs the [package](packaging.md) and does the same.
- Host-only reads have no tool. A posture check runs in the host and offers its findings as a tool of its own.
- Write logs to stderr. Anything else on stdout breaks the protocol.

## What a client gets

- Results come as `structuredContent` that matches the output schema, and again as JSON text.
- A refused read is a result with `isError` and a code. An unknown tool is a protocol error. A tool that
  exists but is not granted looks like an unknown one.
- Results are data. `trust` is always `untrusted`, and `flags` shows text that reads like an order.
- Cancellation stops the request to Cloudflare. No response follows.

## Small context windows

The full list of tools is about 73 kB of JSON. For a small local model, grant only the operations that the
task needs. The list then holds only those.

## Recovery

| Problem | Do |
| --- | --- |
| A tool is missing | The grant, the profile or the credential does not cover it now. The list is made new for each request |
| `RESULT_TOO_LARGE` | Ask for a smaller `pageSize` |
| `CURSOR_INVALID` | Start the listing again. Cursors last 15 minutes and end with the grant |
| The server ended | Start it again. It keeps no state except cursors, which stay valid with the same key |

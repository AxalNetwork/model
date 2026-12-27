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

## Pinned tools

`contracts/tool-pins.json` holds a digest of each tool: its text, both schemas and the request behind it. A host can
keep the digests of the tools that somebody has reviewed, and pass them to the server:

```ts
await serveStdio(connector, { input, output, pins: reviewed }); // tool name to digest, from toolPins(...)
```

- The server offers only pinned tools, so an upgrade adds none by itself.
- It does not start when a pinned tool has changed, and a call to one gives `TOOL_CHANGED`.
- `tools/list` also carries `vc.axal/toolsDigest` in `_meta`, to compare two lists.

Names of targets are not part of a pin, because they belong to the project.

## Versions

A client with `2026-07-28` names it in each request. Another version there gives error `-32022` with the supported
ones. A client that starts with `initialize` gets the version it asked for, or `2025-11-25` when the server does not
know that one. The client then decides whether to go on.

## Small context windows

The full list has 39 tools and takes about 81 kB. Output schemas are two thirds of that. Four settings of the
host make it smaller, and a client can change none of them:

| Setting | Effect |
| --- | --- |
| Grant fewer operations | The best one. A tool that is not granted is not listed and cannot be called |
| `tools` | A task profile: only these names, as far as they are granted. `cloudflare_targets` is always there |
| `outputSchemas: false` | Leaves out every output schema. Results do not change |
| `discovery` | Splits the list into pages for clients that follow `nextCursor` |

```ts
await serveStdio(connector, {
  input, output, outputSchemas: false, tools: ['cloudflare_workers_list', 'cloudflare_workers_settings_get'],
  discovery: { clock: systemClock, maxBytes: 8000 },
});
```

Pages limit the size of one message. **They do not make the context of the model smaller** if the client reads all
pages and gives the model every tool. For that, use one of the first three.

For a local model without MCP, `functionTools(connector, { tools, maxBytes })` ends with `TOOLS_TOO_LARGE` instead of
cutting the list. Pass the same `tools` to `runFunctionCall`.

### Pages

- `maxBytes` is a limit for the whole response line: envelope, `_meta`, cursor and tools. `maxTools` is a limit for the
  number of tools. The order is always the same.
- Each page checks the grant, profile and credential again. A cursor lasts five minutes, or `ttlMs`.
- A cursor belongs to one session, project, grant and exact list. If a tool is added, withdrawn or changed between two
  pages, the next page is error `-32602` with `CURSOR_INVALID`.
- `vc.axal/toolsDigest` is the digest of the whole list on every page. A client can compare it with what it collected.
- If one tool alone is larger than `maxBytes`, the answer is error `-32603` with `TOOL_TOO_LARGE`, its name and its size.

**What a client does after `CURSOR_INVALID`:** throw away the pages it has and start again without a cursor. The same
holds after the server was started again. A client that ignores `nextCursor` sees only the first page, so use a
task profile for it and leave `discovery` out.

### Which clients follow pages

Seen on 27 December 2026 against the offline demonstration with ten tools per page. No model was called.

| Client | What it asked for |
| --- | --- |
| Codex 0.180.0, its own MCP status call | All four pages, 39 tools |
| Official TypeScript SDK, `listTools` in a loop | All four pages, 39 tools |
| Claude Code 2.1.358, `claude mcp list` | The first page only. That command only checks the connection, so what a session does is **not measured** |

Until a session of Claude Code was seen to read every page, use a task profile there, with or without
`outputSchemas: false`, and leave `discovery` out.

### Measured

Synthetic grants, one target, protocol `2026-07-28`. "Small" is a grant for five operations.

| Grant | Setting | Tools | Requests | Largest answer, bytes | All answers, bytes |
| --- | --- | --- | --- | --- | --- |
| full | one list | 39 | 1 | 81,181 | 81,181 |
| full | 10 tools | 39 | 4 | 21,356 | 82,600 |
| full | 16 kB | 39 | 6 | 15,604 | 83,536 |
| full | 8 kB | 39 | 13 | 7,757 | 86,818 |
| full | one list, no output schemas | 39 | 1 | 25,573 | 25,573 |
| full | 8 kB, no output schemas | 39 | 4 | 7,988 | 26,993 |
| small | one list | 6 | 1 | 12,452 | 12,452 |
| small | 10 tools | 6 | 1 | 12,452 | 12,452 |
| small | 16 kB | 6 | 1 | 12,452 | 12,452 |
| small | 8 kB | 6 | 2 | 7,534 | 12,932 |
| small | one list, no output schemas | 6 | 1 | 3,548 | 3,548 |
| small | 8 kB, no output schemas | 6 | 1 | 3,548 | 3,548 |

One page takes about as long as the whole list, because each page asks again what is allowed: about 20 ms for the full
grant on the computer of this test. Smaller pages therefore take longer in total. Measure it yourself:

```bash
node packages/cloudflare-connector/tools/discovery-bench.ts
```

## Recovery

| Problem | Do |
| --- | --- |
| A tool is missing | The grant, the profile or the credential does not cover it now. The list is made new for each request |
| `RESULT_TOO_LARGE` | Ask for a smaller `pageSize` |
| `CURSOR_INVALID` for a read | Start the listing again. Cursors last 15 minutes and end with the grant |
| `CURSOR_INVALID` for `tools/list` | Start the tool list again. See [Pages](#pages) |
| The server ended | Start it again. Cursors of reads stay valid with the same key. Cursors of the tool list do not |

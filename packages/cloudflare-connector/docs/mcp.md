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
const { undelivered } = await serveStdio(connector, { input: process.stdin, output: process.stdout });
if (undelivered > 0) process.exit(1); // the client stopped reading, and that would keep the process alive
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

The full list has 39 tools and takes about 81 kB. Output schemas are two thirds of that. The
host makes it smaller with these settings, and a client can change none of them:

| Setting | Effect |
| --- | --- |
| Grant fewer operations | The best one. A tool that is not granted is not listed and cannot be called |
| `tasks` | Only the tools of these tasks, as far as they are granted. `cloudflare_targets` is always there |
| `tools` | The same with names of tools. With `tasks`, both are offered |
| `outputSchemas: false` | Leaves out every output schema. Results do not change |
| `outputSchemas: 'compact'` | Keeps the name and type of every field, and leaves out lengths, fixed words and required fields. A client can still check a result with it |
| `maxToolBytes` | A limit for all definitions together. If the list is larger, the server does not start, and nothing is cut |
| `discovery` | Splits the list into pages for clients that follow `nextCursor` |

```ts
await serveStdio(connector, {
  input, output, outputSchemas: false, tasks: ['workers'], maxToolBytes: 8000,
});
```

| Task | Tools | Bytes with output schemas | With short ones | Without |
| --- | --- | --- | --- | --- |
| `overview` | 8 | 15,029 | 10,193 | 4,794 |
| `workers` | 10 | 20,931 | 13,697 | 5,885 |
| `releases` | 7 | 15,618 | 10,292 | 4,557 |
| `compute` | 9 | 17,888 | 12,102 | 5,627 |
| `storage` | 7 | 12,392 | 8,623 | 4,375 |
| `ai` | 6 | 10,678 | 7,321 | 3,310 |
| `network` | 7 | 13,161 | 8,836 | 3,961 |
| `observability` | 6 | 12,481 | 8,730 | 4,260 |
| all | 39 | 80,849 | 54,051 | 25,241 |

The bytes are for one target. A task is in `TASKS` and follows the operations, so a new one is there without a new setting.

Pages limit the size of one message. **They do not make the context of the model smaller** if the client reads all
pages and gives the model every tool. For that, use one of the others.

For a local model without MCP, `functionTools(connector, { tasks, maxBytes })` ends with `TOOLS_TOO_LARGE` instead of
cutting the list. Pass the same `tasks` or `tools` to `runFunctionCall`.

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

### Which way for a small local model

**Give it a task profile without output schemas.** In this comparison that takes about a tenth of the whole list, and the
right tool is always there. It uses the 76 public questions of the [tool-choice test](../../../eval/connector/README.md)
that need one tool with a standing grant. The six questions about D1 schemas need an approval for each read. A task profile
here holds the tools that one of the four groups of questions needs, and the row shows the largest.

| Way | Definitions, bytes | Tokens, a guess | Largest answer, bytes | Requests for all | Until the right tool: requests, mean and most | Bytes, mean | Right tool shown | On the first page | Requests when a tool is withdrawn |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| whole list | 80,849 | 20,200 to 26,900 | 81,181 | 1 | 1 and 1 | 81,181 | 100% | 100% | 1 |
| pages of 16 kB | 80,849 | 20,200 to 26,900 | 15,604 | 6 | 3.3 and 6 | 49,067 | 100% | 16% | 8 |
| pages of 8 kB | 80,849 | 20,200 to 26,900 | 7,757 | 13 | 6.8 and 13 | 47,023 | 100% | 8% | 15 |
| short output schemas | 54,051 | 13,500 to 18,000 | 54,383 | 1 | 1 and 1 | 54,383 | 100% | 100% | 1 |
| no output schemas | 25,241 | 6,300 to 8,400 | 25,573 | 1 | 1 and 1 | 25,573 | 100% | 100% | 1 |
| no output schemas, pages of 8 kB | 25,241 | 6,300 to 8,400 | 7,988 | 4 | 2.3 and 4 | 17,453 | 100% | 29% | 6 |
| task profile, no output schemas | 8,680 | 2,200 to 2,900 | 9,012 | 1 | 1 and 1 | 7,143 | 100% | 100% | 1 |
| task profile, function tools | 7,321 | 1,800 to 2,400 | 7,321 | 0 | 0 and 0 | 5,713 | 100% | 100% | 0 |

- "Definitions" is what a model has to hold when its client passes on every tool. Pages do not make it smaller.
- **A client that reads only the first page sees the right tool for a small part of the questions.** Do not use pages there.
- The bytes are exact. The tokens are bytes divided by four and by three, and no tokenizer was used.
- The right tool was there after 13 ms with a task profile, 61 ms with the whole list and 299 ms with pages of 8 kB, on
  Node 22.24 and one computer. Each page checks all grants again.
- When a tool is withdrawn after the first page, the next cursor fails and the list starts again. No finished list had it.
- No model was called. Whether a model then picks the right tool is [issue #64](https://github.com/AxalNetwork/model/issues/64).

```bash
node packages/cloudflare-connector/tools/small-model-bench.ts
```

## Time limits

A client stops waiting at some time, and the official SDKs do so after 60 seconds. If the server went on, it would use up the
request budget for an answer that nobody takes.

- **`callMs`, by default 55 seconds,** is the longest time for a call or a tool list, with the time that it waited behind others.
  Then the work stops, and the caller gets `TIMEOUT` with `retryable: true`. A call that waited for nine tenths of that time sends nothing: its answer would come too late, and the request
  would still count for the budget and the rate.
- What was sent before stays counted in the budget and the rate, because the request may have arrived.
- A client that gives up first should send `notifications/cancelled`. The two official SDKs and `stdio_client.py` do. No answer follows.
- If the client has a shorter limit, set `callMs` below it. Each request to Cloudflare also has a limit of 15 seconds.
- The server verifies the credential before it answers `initialize` if your entry file does that first, as the examples do.
  Give the client enough time to start, for example `startup_timeout_sec` in Codex.

### Real clients

Run on 28 December 2026 against the offline demonstration. No model was called. "Server gives up" is a read that never ends with
`callMs` of 0.7 seconds, and "client gives up" one with a limit of 0.5 seconds in the client.

| Client | Tools, pages | Read | Server gives up | Client gives up | Next read |
| --- | --- | --- | --- | --- | --- |
| Official TypeScript SDK 1.32.3 | 39 in 4 | works | gets `TIMEOUT` | error -32001 | works |
| Official Python SDK 2.4.1, which checks results against the schema | 39 in 4 | works | gets `TIMEOUT` | `RequestTimeoutError` | works |
| `stdio_client.py` | 39 | works | gets `TIMEOUT` | `McpError` | works |
| Codex 0.180.0, status of its servers | 39 | not measured | not measured | not measured | not measured |
| Claude Code 2.1.358, `claude mcp list` | not measured | connects | not measured | not measured | not measured |

With the clients installed, repeat it like this. Nothing is downloaded, and each client gets an empty home.

```bash
node packages/cloudflare-connector/tools/client-check.ts --sdk <folder> --mcp-python <python> --codex <file> --claude <file>
```

## Slow clients

A client that reads slowly, or not at all, makes calls wait. It cannot fill the memory of the server.

| Setting | Default | Limit for |
| --- | --- | --- |
| `maxMessageBytes` | 1 MiB | one whole response: envelope, `structuredContent`, the same again as text, and errors |
| `maxBufferedBytes` | 8 MiB | all replies that the client has not taken, with the one being written, and room for each call that runs |
| `maxBufferedReplies` | 64 | the number of those replies |
| `maxInFlight` | 4 | calls that run at the same time. Keep it at or below `maxConcurrent` of the connector, or some end with `BUSY` |
| `maxWaiting` | 64 | messages that were read and wait for their turn |
| `maxLineBytes` | 1 MiB | one message of the client. The waiting messages together stay below twice this |
| `closeMs` | 1,000 | the time after the end of the input: what was received is finished, and the client can take the replies. Then calls are stopped |

- A call starts only when its largest possible reply has room. Otherwise it waits, and its grant is checked when it starts.
- While calls wait, the server goes on reading up to `maxWaiting` messages, so it sees a cancellation. After that it stops
  reading, and the pipe holds the client back. A client that writes without ever reading then stops too.
- `notifications/cancelled` stops a call that runs, removes one that waits, and takes back a reply that is not written yet.
- A result over `maxMessageBytes` becomes `RESULT_TOO_LARGE`, and a tool list becomes error `-32603` with
  `RESPONSE_TOO_LARGE`. Nothing is cut, and the read is not made again.
- A reply that cannot be delivered is lost. The read is in the audit log, and an approval for one use is used up.
- When the input ends, what the client sent before is still answered, within `closeMs`. When the output breaks, all work
  stops at once.
- A reply that is ready stays valid when the grant ends before the client takes it. It was allowed when it was read.
- `serveStdio` returns the number of replies, those not delivered, and the highest values it reached.

**To go back:** `maxBufferedReplies: 1_000_000` with `maxBufferedBytes: 2 ** 40` takes the limits away. Do that only for a
client that you trust to read.

### Measured with the mock

Node 22.24, on one computer. "Before" wrote each reply at once and refused everything over 8 requests at a time. Held means
queued, or written and not taken.

| Case | Requests | Refused before | Refused now | Bytes held before | Bytes held now | Median wait before, ms | Now, ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Whole tool list | 40 | 32 | 0 | 652,398 | 81,183 | 419 | 1,047 |
| First page of 16 kB | 40 | 32 | 0 | 118,046 | 14,389 | 361 | 951 |
| Calls at once | 100 | 96 | 0 | 17,746 | 1,967 | 441 | 2,367 |
| Small requests | 5,000 | 4,992 | 0 | 468,786 | 81 | 61 | 109 |
| Tool lists in groups of 8, slow client | 40 | 0 | 0 | 2,922,582 | 162,366 | 1,995 | 973 |
| Tool lists in groups of 8, client stalls and goes on | 200 | 0 | 0 | 16,236,690 | 5,195,702 | 8,421 | 6,309 |

- Before, a stalled client that went on asking in small groups made the held bytes grow without an end. Now they stop at the limit.
- The wait in the first four rows is longer because each request is answered now. A refusal was quick.
- Small requests are the price: about 27,000 instead of 57,000 each second. A read takes far longer than that.
- The memory of the whole process changes too much from run to run to compare it at these sizes.

```bash
node --expose-gc packages/cloudflare-connector/tools/stdio-bench.ts
```

## Recovery

| Problem | Do |
| --- | --- |
| A tool is missing | The grant, the profile or the credential does not cover it now. The list is made new for each request |
| `TIMEOUT` | Try again, or ask for a smaller `pageSize`. See [Time limits](#time-limits) |
| `TOOLS_TOO_LARGE` | The host chooses fewer `tasks`, or leaves out output schemas |
| `RESULT_TOO_LARGE` | Ask for a smaller `pageSize` |
| `RESPONSE_TOO_LARGE` | The host raises `maxMessageBytes`, offers fewer tools or sets `discovery` |
| Answers stop | The client does not read its input. See [Slow clients](#slow-clients) |
| `CURSOR_INVALID` for a read | Start the listing again. Cursors last 15 minutes and end with the grant |
| `CURSOR_INVALID` for `tools/list` | Start the tool list again. See [Pages](#pages) |
| The server ended | Start it again. Cursors of reads stay valid with the same key. Cursors of the tool list do not |

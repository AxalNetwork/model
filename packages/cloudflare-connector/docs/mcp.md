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
| `selectTools` | Chooses `tools` from the words of a request. See [below](#tools-for-the-words-of-a-request) |
| `tools` | The same as `tasks`, with names of tools. With `tasks`, both are offered |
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

**Leave out the output schemas, and offer only the tools for the work at hand.** If the host knows the work, use `tasks`. If it
only has the words of a request, use [`selectTools`](#tools-for-the-words-of-a-request).

The table uses the 76 public questions of the [tool-choice test](../../../eval/connector/README.md) that need one tool with a
standing grant. The six questions about D1 schemas need an approval for each read. **The two rows "upper bound" are made from
the right answers:** they hold the tools that one of the four groups of questions needs, and show the largest group. No host can
know that before, so they say how small a list could be and not what a host gets.

| Way | Definitions, bytes | Tokens, a guess | Largest answer, bytes | Requests for all | Until the right tool: requests, mean and most | Bytes, mean | Right tool shown | On the first page | Requests when a tool is withdrawn |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| whole list | 80,849 | 20,200 to 26,900 | 81,181 | 1 | 1 and 1 | 81,181 | 100% | 100% | 1 |
| pages of 16 kB | 80,849 | 20,200 to 26,900 | 15,604 | 6 | 3.3 and 6 | 49,067 | 100% | 16% | 8 |
| pages of 8 kB | 80,849 | 20,200 to 26,900 | 7,757 | 13 | 6.8 and 13 | 47,023 | 100% | 8% | 15 |
| short output schemas | 54,051 | 13,500 to 18,000 | 54,383 | 1 | 1 and 1 | 54,383 | 100% | 100% | 1 |
| no output schemas | 25,241 | 6,300 to 8,400 | 25,573 | 1 | 1 and 1 | 25,573 | 100% | 100% | 1 |
| no output schemas, pages of 8 kB | 25,241 | 6,300 to 8,400 | 7,988 | 4 | 2.3 and 4 | 17,453 | 100% | 29% | 6 |
| upper bound: only the right tools, no output schemas | 8,680 | 2,200 to 2,900 | 9,012 | 1 | 1 and 1 | 7,143 | 100% | 100% | 1 |
| upper bound: only the right tools, function tools | 7,321 | 1,800 to 2,400 | 7,321 | 0 | 0 and 0 | 5,713 | 100% | 100% | 0 |

- "Definitions" is what a model has to hold when its client passes on every tool. Pages do not make it smaller.
- **A client that reads only the first page sees the right tool for a small part of the questions.** Do not use pages there.
- The bytes are exact. The tokens are bytes divided by four and by three, and no tokenizer was used.
- The right tool was there after 13 ms with the upper bound, 61 ms with the whole list and 299 ms with pages of 8 kB, on
  Node 22.24 and one computer. Each page checks all grants again.
- When a tool is withdrawn after the first page, the next cursor fails and the list starts again. No finished list had it.
- No model was called. Whether a model then picks the right tool is [issue #64](https://github.com/AxalNetwork/model/issues/64).

```bash
node packages/cloudflare-connector/tools/small-model-bench.ts
```

### Tools for the words of a request

Before it starts a server for one piece of work, a host can let the words of the request choose the tools. No model is asked:

```ts
const profile = await selectTools(connector, { text: request }, { maxBytes: 8000, outputSchemas: false });
await serveStdio(connector, { input, output, ...profile.choice, discovery: { clock, maxBytes: profile.maxBytes } });
```

- **It reads** the words, or `tasks`, or both, the metadata of the tools that this caller may use now, and the limit. It compares
  words, so it knows no synonyms and no other language.
- **It only takes away.** Each list and each call still checks the grant, the profile, the pins and the credential. Words that ask for
  more get nothing more. A tool that was not chosen cannot be called.
- **`maxBytes`** is for the whole answer. A tool that has no room is in `omitted`, best first, and no schema is cut. With `tasks` alone,
  all tools of the task have to fit, or the error is `PROFILE_TOO_LARGE` with the size.
- **`basis: 'fallback'`** means that no word names a tool. The whole list then stays, in pages of at most `maxBytes`. A client
  that reads only the first page sees part of it, so give such a client `tasks` instead.
- **The record** names the version of the rules, the tools, the bytes, the digest of the list and its own digest. It has no word of the
  request. The rules and tasks of a version are in `contracts/tool-profiles.json`.
- **To turn it off,** leave out `profile.choice`. Nothing uses it by itself, and the usual list has not changed.

**Use it for a client that reads one page or has little room.** A client that follows all pages sees every tool without it, and with it
can miss one. How often the right tool was on the first page, for the 76 questions from above:

| Limit, output schemas | Right tool on the first page: whole list | Chosen list | Worst group | On any page | Whole list kept | Tools on the first page, mean | First page, bytes, mean | Largest answer, bytes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 8,000, none | 22 of 76 | 75 of 76 | platform, 15 of 16 | 76 | 1 | 7.9 | 5,259 | 7,988 |
| 16,000, none | 44 of 76 | 75 of 76 | platform, 15 of 16 | 76 | 1 | 11.3 | 7,663 | 15,969 |
| 8,000, short | 8 of 76 | 74 of 76 | platform, 15 of 16 | 75 | 1 | 4.9 | 6,611 | 7,950 |
| 16,000, short | 20 of 76 | 75 of 76 | platform, 15 of 16 | 76 | 1 | 7.6 | 10,514 | 15,960 |
| 8,000, full | 6 of 76 | 73 of 76 | workers, 22 of 24 | 74 | 1 | 3.8 | 6,998 | 7,950 |
| 16,000, full | 12 of 76 | 75 of 76 | platform, 15 of 16 | 76 | 1 | 6.1 | 12,161 | 15,910 |

These questions name products much as the registry does, so they flatter any comparison of words. For 24 requests in freer words
(`testing/unseen-requests.json`), written after the rules and before the first run, it is weaker. Four have no read that answers them:

| Limit, output schemas | Right tool on the first page: whole list | Chosen list | Worst group | On any page | Whole list kept | Tools on the first page, mean | First page, bytes, mean | Largest answer, bytes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 8,000, none | 7 of 20 | 12 of 20 | all, 12 of 20 | 19 | 12 | 9.1 | 6,023 | 7,988 |
| 16,000, none | 13 of 20 | 15 of 20 | all, 15 of 20 | 19 | 12 | 15.7 | 10,857 | 15,969 |
| 8,000, short | 1 of 20 | 7 of 20 | all, 7 of 20 | 19 | 12 | 4.7 | 6,353 | 7,849 |
| 16,000, short | 6 of 20 | 11 of 20 | all, 11 of 20 | 19 | 12 | 8.5 | 11,885 | 15,825 |
| 8,000, full | 1 of 20 | 7 of 20 | all, 7 of 20 | 19 | 12 | 3.9 | 7,157 | 7,932 |
| 16,000, full | 3 of 20 | 9 of 20 | all, 9 of 20 | 19 | 12 | 6.1 | 12,334 | 15,604 |

- With `outputSchemas: false` and 8 kB, 12 of these 20 kept the whole list, because no word named a tool.
- One of the 20 lost its tool: "Which domains does this company own at the provider?" got the domains of Workers and not the zones.
- No question lost a tool that was on the first page before.
- Each discovery response was measured with the same request ID in both arms. The selector fixed the catalogues and bytes before scoring.
- At 8 kB without output schemas, the first lexical candidate matched 55 of 75 attempts across 76 public questions and 6 of 8 attempts across 20 free-word questions. Twelve of the free-word questions used the full-list fallback. These are rankings from registry text and are separate from client or model tool choice.
- The average selected first page for the public questions was 5,259 UTF-8 bytes, roughly 1,315 to 1,753 tokens using the byte-based estimate. Actual token counts depend on the client's tokenizer and chat template.

```bash
node packages/cloudflare-connector/tools/profile-bench.ts
```

## Time limits

A client stops waiting at some time, and the official SDKs do so after 60 seconds. If the server went on, it would use up the
request budget for an answer that nobody takes.

- **`callMs`, by default 55 seconds,** is the longest time for a call or a tool list, with the time that it waited behind others.
  Then the work stops, and the caller gets `TIMEOUT` with `retryable: true`. A call that has a second or less left after its wait
  sends nothing.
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

## Independent client evaluation

Run the public fixtures first to verify the client and the recorder. These runs exercise the same synthetic
connector over protocol or function calls.

```bash
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts --test \
  "packages/cloudflare-connector/mcp/*.test.ts" packages/cloudflare-connector/testing/second-project.test.ts
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts \
  packages/cloudflare-connector/tools/discovery-bench.ts
node --disable-warning=ExperimentalWarning --import ./test/support/offline.ts \
  packages/cloudflare-connector/tools/stdio-bench.ts
```

For a sealed discovery evaluation, have a reviewer prepare an array of prompt strings and keep the outcome file
in a separate filesystem scope. Run the selector with access only to the prompts, the synthetic server and the
repository code. The resulting file records each page's names and bytes, the catalogue digest and the lexical
candidate. Give the frozen artifact to the reviewer after selection.

```bash
node --import ./test/support/offline.ts packages/cloudflare-connector/tools/profile-bench.ts \
  --choose prompts.json selection.json
node --import ./test/support/offline.ts packages/cloudflare-connector/tools/profile-bench.ts \
  --score selection.json outcomes.json
```

The scorer takes outcome records in prompt order. Each record has an `id`, a `family` and an `any` array of acceptable
MCP tool names. Use an empty array when the process has no authorized tool for that question. The scorer reports
catalogue and first-page visibility, lexical top-candidate hits and cases where the approved catalogue lacks a tool.
Give only the actual client transcript to the language-model scorer for tool choice, target choice and refusal.

For a real-client evaluation, use these same mock accounts and follow the separate
[client evaluation protocol](../../../eval/connector/PROTOCOL.md) after the owner has approved the required runtime.
Record client version, model, tokenizer, quantization, hardware, context limit and negotiated MCP version. Replay
the same frozen prompts with the full grant and the reduced grant, then compare the unpaged list, 8 kB and 16 kB
paging, a first-page-only client and an intent profile. Use the same supported schema shape in paired runs.

- For Claude Code, record which tools actually arrived on its first page and use a tailored host profile for a client
  that stops there. For Codex, record every page and the handling of an invalid cursor. For a local MCP agent, compare
  the advertised input schemas with its local function definitions and capture token counts from its actual tokenizer.
- Keep labels, expected calls and the scorer out of the client's workspace and available tools. Freeze the denominator
  before the first run. Count timeouts, missing logs and malformed calls alongside tool, target, unauthorized call
  and refusal outcomes.
- Report first-page recall and model accuracy separately. Include input and output tokens from the client, the exact
  wire bytes, peak buffered replies and bytes, throughput and request latency. The public fixtures supply regression
  evidence. The 98% correct tool and target gate and the 95% configuration gate require a separately reviewed model run.

## Slow clients

Output pressure pauses work before the configured byte and reply budgets fill. The budgets include replies still in the stream's write buffer.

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
- Cancellation stops a running call, removes a waiting call or drops a reply that is still in the server queue. A reply
  already written to the stream keeps its request ID reserved until the write completes. An adapter that ignores
  abort has a bounded period to settle its audit before the session frees the slot.
- The server measures UTF-8 bytes before serializing a result. An oversized result receives `RESULT_TOO_LARGE`.
  Oversized discovery receives a typed size error, with the smaller of the configured page and message limits
  applied when paging is enabled. Every emitted tool has its complete selected schema.
- Clean EOF lets admitted work finish within `closeMs`. A broken input or output stops admitting work and aborts
  active calls. Reconnect with a new session and list from the first page. Uncertain outcomes remain covered by
  the original audit and budget entries.
- Invalid UTF-8 receives a parse error. Later valid lines can still proceed.
- A reply that is ready stays valid when the grant ends before the client takes it. It was allowed when it was read.
- `serveStdio` returns the number of replies, those not delivered, and the highest values it reached.

To return to the default catalogue, restart without `profile.choice`. Keep the transport bounds in place
and restart discovery without a cursor.

### Measured with the mock

In a Node 22.24.0 synthetic run, a stalled client took all 200 replies after resuming. The bounded writer held at
most 64 replies and 5,195,702 bytes. The immediate-write comparison held 200 replies and 16,236,690 bytes.
Median time from the start of the workload to receipt was about 8.0 seconds with the bound and 9.6 seconds in the
immediate-write comparison. The run deliberately pauses the client, so these times include the pause.
Cloudflare receives no requests from the discovery workload.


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
| `TOOLS_TOO_LARGE`, `PROFILE_TOO_LARGE` | The host chooses fewer `tasks`, leaves out output schemas or raises the limit |
| `RESULT_TOO_LARGE` | Ask for a smaller `pageSize` |
| `RESPONSE_TOO_LARGE` | The host raises `maxMessageBytes`, offers fewer tools or sets `discovery` |
| Answers stop | The client does not read its input. See [Slow clients](#slow-clients) |
| `CURSOR_INVALID` for a read | Start the listing again. Cursors last 15 minutes and end with the grant |
| `CURSOR_INVALID` for `tools/list` | Start the tool list again. See [Pages](#pages) |
| The server ended | Start it again. Cursors of reads stay valid with the same key. Cursors of the tool list do not |

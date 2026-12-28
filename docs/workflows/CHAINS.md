# From the page to the tests (#135)

`evidenceChain` follows one request from the React page through the API client, the Hono route, the middleware and the server guards to the D1 statements, and on to the tests.
It answers five questions, and each step names one place: path, lines, bytes and commit. It reads the graph and the source. Nothing is run.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts chain POST /api/reviews/11/decision --graph graph.db --git-dir mirror.git
```

## For another module

```ts
import { evidenceChain } from '../workflows/map/index.ts';

const chain = await evidenceChain({ method: 'POST', path: '/api/reviews/11/decision' }, { graph, source, clock });
for (const answer of chain.answers) console.log(answer.question, answer.state, answer.says, answer.because);
for (const item of chain.next) console.log('read next:', item.need, item.at);
```

`source` reads files by their digest, as `ReadOnlyGit` of the [mirror](../mirror/README.md) does. The question interface of the graph gives the same chain as statements:

```ts
const answer = await answerQuestion(graph, 'follow POST /api/reviews/11/decision from the page to the tests', { chain: requestChain(graph, source, clock) });
```

The [tests](../../src/workflows/map/test/chain.test.ts) use the synthetic product in `fixtures/workflows/studio`, which is a worked example of three requests.

## What an answer means

| `state` | Meaning |
| --- | --- |
| `shown` | The source shows it, and nothing that was left unread could change it |
| `partial` | Something was found, and something else that could change the answer was not read. `because` names it |
| `not-shown` | Nothing was found. **This is no proof that nothing is there** |

| What is uncertain | What the chain does with it |
| --- | --- |
| An address or a method that is put together at run time | `action` is `partial`. The places are under `next` |
| Two routes that answer the same request | The first one that Hono would run is followed. The other is counted in `ambiguity` |
| Middleware that passes some requests on before its check, or a check behind something that only the caller sends | `authorization` is not `shown` |
| A check after the first write | It is named as late, and never counts as protection |
| A check in the browser | Never counts |
| A refusal that shows nothing it compares, or whose status is computed | `authorization` is `partial` |
| A table that stands in several databases, or a statement whose binding is not named | `database` is `partial`, with every database it can go to |
| A table name or a clause that is built at run time | `database` and `isolation` are `partial` |
| A `sponsor_id` that nothing compares | `isolation` is `partial`, even if the project is checked |
| A value that was checked under another name | `isolation` is `partial`, unless a foreign key says that both are the same thing |
| A test that only imports the route, or sends the request and expects something else | `tests` is not `shown`. One [case has to expect a refusal](#what-counts-as-a-test) |
| A file whose source is missing | The route is given, and every answer is held back |
| A graph and a reader of two commits | Refused with `CHAIN_COMMIT_MIXED` |

Limits: 7 calls deep, 400 functions, 40 links of one kind from one step, 240 steps, 128 KB and 20 seconds. All can be lowered, or raised up to four times. One that is reached is in `reached`, and the answers it touches are
`partial`. The far end is cut first, so the route always stays. The time is checked between the stages, so one stage can run over it.

## What counts as a test

[`asserts.ts`](../../src/workflows/map/asserts.ts) reads each test file that imports the route. It follows the helpers of that file, so `call(db, '/x/1')` is known as `GET /api/deals/x/1`.

| Step | Shown as | Does it answer `tests`? |
| --- | --- | --- |
| The file imports the route | "it only imports the file of the route" | No |
| A case sends this method and path | "it sends this request" | No |
| A case compares the answer with a status or text | "… and compares 200" | Only if that is a refusal the route has |
| The case ran and passed | Never | **Nothing is run. A case that is found here can be failing** |

- A 404 counts only with the code of the refusal, because a missing record gives a 404 too.
- If several refusals have the same status and the case names no code, `ambiguity` counts the others.
- A skipped case, a comment, `assert.notEqual`, a method that is not written, a table of cases in a loop, and a helper that sends two requests do not count.
- A path that fits another route as well counts only if this route answers it.

## On StudioOS

The first 120 endpoints by a hash of their names, reads and writes, at `2a85ae8db3306a75749bc232564cf662d1b6e39a`:

| Question shown | At `cf893eb` | With [followed values](VALUES.md), `54753e7` | Now |
| --- | ---: | ---: | ---: |
| action | 81 | 81 | 81 |
| authorization | 68 | 68 | 67 |
| database | 57 | 57 | 82 |
| isolation | 10 | 14 | 24 |
| tests | 19 | 19 | 25 |
| **all five** | 2 | 2 | 4 |
| p95, four parts side by side | 2.6 to 2.8 s | 2.8 to 3.1 s | 3.3 s |

Seven calls instead of five gave most of `database` and `isolation`. Nine calls gave two more `database` and no other answer, so the limit stays at seven. Now, in full:

| Question | Shown | Partial | Not shown |
| --- | ---: | ---: | ---: |
| action | 81 | 22 | 17 |
| authorization | 67 | 52 | 1 |
| database | 82 | 35 | 3 |
| isolation | 24 | 75 | 21 |
| tests | 25 | 93 | 2 |

| | Middle | p95 | Most |
| --- | ---: | ---: | ---: |
| hops | 55 | 117 | 143 |
| functions | 95 | 191 | 400 |
| bytes | 39968 | 93263 | 105083 |
| ms | 669 | 3322 | 4935 |

| Left open | Chains |
| --- | ---: |
| tests: no test that was read expects a refusal of this request | 64 |
| isolation: a value could not be followed | 42 |
| authorization: an answer whose status is computed | 29 |
| tests: no test that was read sends this request | 26 |
| isolation: no statement on a table that belongs to somebody was found | 21 |
| isolation: only a role is checked | 21 |
| authorization: an answer to a caught error whose status is computed | 19 |
| action: the page that uses this API method was not found | 18 |
| action: no caller in the frontend was found | 17 |
| authorization: no refusal was found that compares a role, a person, a project or a sponsor | 16 |
| authorization: some requests can miss the sign-in check | 15 |
| database: calls more than 7 steps from the handler were not followed | 12 |
| isolation: calls more than 7 steps from the handler were not followed | 12 |
| authorization: the check comes after the first write | 11 |
| database: a write whose statement is partly built at run time | 10 |
| database: n further statement link(s) were left out by a limit | 10 |
| isolation: a write whose statement is partly built at run time | 10 |
| isolation: n further statement link(s) were left out by a limit | 10 |

- **Four chains are complete**, three reads and one change. The author read the test of each. The other 116 have a refusal with a computed status, a value that is not followed, or no test that expects a refusal of exactly this request. On the synthetic
  product, three journeys of three domains are complete.
- **Precision of the tests.** The author read the matching lines of all 26 tests that a first version named, and 25 were right. In one, `/api/admin/closings` was taken for `/api/closings/:uid`, because the test mounts another router. The router behind the mount and the route
  that answers the path are compared now, and that one is gone.
- **Precision of the rest.** The author read the source of all 10 answers "isolation shown" of an earlier run and of 9 of the 68 "authorization shown". One was wrong: a variable `userId` that held a value from the
  address was taken for the caller. The origin is now followed instead of the name, and the rest were right. No other person has checked them.
- **The numbers count this product's style as well as the tool.** They are no measure of how safe a route is.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts chains 0/4 120 --graph graph.db --git-dir mirror.git > chains-0.json
```

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts chained chains-*.json
```

**An incremental build gives the same chain.** A test compares both on the synthetic product. On StudioOS the graph of `2a85ae8` was built from the one of `f1bd610` and from nothing. Both have the digest
`sha256:cab5bd1c8ef331ea90d3ec378fc5390a4c57fcb527d309f92477a8ca0bb5950a`, so every chain on them is the same.

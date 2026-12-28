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
| A test that only imports the route | `tests` is not `shown`. A test has to send this request and expect a refusal |
| A file whose source is missing | The route is given, and every answer is held back |
| A graph and a reader of two commits | Refused with `CHAIN_COMMIT_MIXED` |

Limits: 5 calls deep, 400 functions, 40 links of one kind from one step, 240 steps, 128 KB and 20 seconds. All can be lowered, or raised up to four times. One that is reached is in `reached`, and the answers it touches are
`partial`. The far end is cut first, so the route always stays. The time is checked between the stages, so one stage can run over it.

## On StudioOS

The first 120 endpoints by a hash of their names, reads and writes, at `2a85ae8db3306a75749bc232564cf662d1b6e39a`:

| Question | Shown | Partial | Not shown |
| --- | ---: | ---: | ---: |
| action | 81 | 22 | 17 |
| authorization | 68 | 51 | 1 |
| database | 57 | 60 | 3 |
| isolation | 10 | 89 | 21 |
| tests | 19 | 99 | 2 |

| | Middle | p95 | Most |
| --- | ---: | ---: | ---: |
| hops | 54 | 108 | 143 |
| functions | 94 | 160 | 400 |
| bytes | 40048 | 89342 | 105507 |
| ms | 736 | 2690 | 4030 |

| Left open | Chains |
| --- | ---: |
| tests: no test names this request | 63 |
| isolation: a value could not be followed | 57 |
| database: calls more than 5 steps from the handler were not followed | 54 |
| isolation: calls more than 5 steps from the handler were not followed | 54 |
| tests: no test names a refusal of this request | 35 |
| authorization: an answer whose status is computed | 29 |
| isolation: no statement on a table that belongs to somebody was found | 21 |
| authorization: an answer to a caught error whose status is computed | 19 |
| action: the page that uses this API method was not found | 18 |
| isolation: only a role is checked | 18 |
| action: no caller in the frontend was found | 17 |
| authorization: no refusal was found that compares a role, a person, a project or a sponsor | 16 |
| authorization: calls more than 5 steps from the handler were not followed | 15 |
| authorization: some requests can miss the sign-in check | 15 |
| isolation: the row is chosen by a value that was not checked | 13 |
| authorization: the check comes after the first write | 11 |
| database: a write whose statement is partly built at run time | 10 |
| isolation: a write whose statement is partly built at run time | 10 |

- **Two chains are complete**, a read and an upload. The author read both. The other 118 have a refusal with a computed status, a value that is not followed, or no test that sends exactly this request. On the synthetic product, three
  journeys of three domains are complete.
- **Precision.** The author read the source of all 10 answers "isolation shown" of an earlier run and of 9 of the 68 "authorization shown". One was wrong: a variable `userId` that held a value from the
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

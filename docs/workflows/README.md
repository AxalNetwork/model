# Workflow map (#27)

`src/workflows/map/` follows one StudioOS request from the page that sends it to the rows it writes: middleware,
sign-in, project membership, sponsor scope, writes, replay protection, outside services and notifications. It reads source
only. Nothing from StudioOS is run, and no model or network is used.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts trace POST /api/research/ask --graph graph.db --git-dir mirror.git
```

`graph.db` comes from [the code graph](../graph/README.md), and the mirror from [the repository mirror](../mirror/README.md).
Import from [`index.ts`](../../src/workflows/map/index.ts). The types are in [`contract.ts`](../../src/workflows/map/contract.ts).

| Function | Command | Use |
| --- | --- | --- |
| `traceWorkflow` | `trace` | One request, with a source line for every step |
| `contractCases` | `cases` | Tests to write: who is refused, with which status, and which tables must stay unchanged |
| `validateTrace` | `check` | Says whether a saved trace still holds at the commit of another graph |
| `diffTraces` | `diff` | What moved between two traces. `weakened` lists guards that went away or now come after the first write. `review` lists guards that are still there, while their condition or something that decides them changed |
| `routeGuards` | | Gives the [planner](../planning/README.md) the guards of routes that have a trace |
| `routeChecks` | `ask` | Answers questions such as "what does POST /api/x check?" in the graph's question interface |

`check` and `diff` end with exit code 3 when the trace is stale or a guard was weakened or needs a review.

## What it does not claim

- **A guard is reported with the line that proves its basis.** If a 403 has no comparison with a role, project or
  person that can be seen, its `basis` is empty. An agent profile is never read as permission.
- **A changed decision is not judged.** If a helper, a role list, an SQL constant or a condition behind a guard changes, `review` names it. The tool
  cannot tell stricter from looser, so a person must read it.
- **A new early return in a handler is not in `review`.** `check` reports the trace as stale, but nothing says that a caller can now leave before a guard.
- **A sign-in that nobody waits for, that a `catch` swallows or that only one branch runs** does not count as established for the planner.
- **An unknown is a row.** Computed statuses, package middleware, SQL built at run time and calls beyond five steps are
  listed under `unknowns`, and the trace is then `partial`. All three real traces are `partial`.
- **No replay key found is not "safe to repeat".** `idempotency.status` is then `none-found`, and the write is listed as an unknown.
- **A contract case is a test to write.** It states what the source says, not that the service does it.
- **An unknown route, or a damaged trace, is an error.** So is a graph of another commit.

## Accuracy on three real journeys

A model sub-session labelled three journeys from source, without seeing the tracer or its output. The journeys are a
review decision, a research question, and a decision on a team proposal, all at `920cb080b13989bc4eee25d7d8b5146d02b85971`.
Each cell is found of labelled, then extra rows in brackets.

| | First run | After fixes |
| --- | --- | --- |
| Refusals | 41 of 42 (+1) | 41 of 42 (+1) |
| Refusal codes | 35 of 41 (+6) | 38 of 41 (+3) |
| Refuses before the first write | 41 of 41 | 41 of 41 |
| What an authorization refusal compares | 15 of 21 (+18) | 14 of 18 (+4) |
| Writes | 8 of 9 (+8) | 9 of 9 (+2) |
| Frontend callers | 5 of 8 | 8 of 8 |
| Replay key | 2 of 3 (+2) | 3 of 3 |

**Only the first run was blind.** Its [output is saved unchanged](first-run.txt). The fixes were made with these labels
in view, so the second column shows that known faults are fixed and nothing more.

- **The authorization row was weak in the first run.** It named 18 grounds that the labels did not have. The tracer now
  wants a visible comparison. The row also has three labels fewer, because the shared sign-in check now
  counts as authentication, and this row covers authorization only.
- **The four extra grounds that remain** point at real admin and membership checks in the author's reading. A person should decide them.
- **The two extra writes** are in a shared helper, on branches this route does not take. The tracer does not follow values that far.
- **Still missed:** one 500 whose status is computed (listed as unknown), a code chosen at run time, the code in the sign-in body, and four grounds.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/score.ts --graph graph.db --git-dir mirror.git --golden fixtures/workflows/golden --misses
```

## Speed

Three journeys measured at the same time on a 4-core container, with a graph of 268 MB.

| | Review decision | Research question | Team proposal |
| --- | --- | --- | --- |
| First trace | 4.0 s | 5.7 s | 3.7 s |
| 100 repeats, p50 | 437 ms | 420 ms | 398 ms |
| 100 repeats, p95 | 549 ms | 516 ms | 493 ms |

Every repeat had the same digest as the first. On the synthetic app, 100 traces take about 14 ms at p50 and 24 ms at p95.

## Fixtures

- `fixtures/workflows/studio/` is a small synthetic Worker, frontend and set of migrations with three journeys. It holds a
  cross-project read, a wrong reviewer, a missing sponsor and an anonymous caller. It is made up, with no StudioOS code.
- `fixtures/workflows/golden/` holds the labels: paths, line numbers, status codes and table names of StudioOS, without its source.
- [`integration.test.ts`](../../src/workflows/map/test/integration.test.ts) builds a real Git history and goes through mirror, graph,
  trace, question, plan, test advice and check status. It removes a guard, renames a service, and expects each step to notice.

## When StudioOS changes

Build the graph at the new commit, then run `check` on each saved trace. Trace again if it is `stale`, and read `weakened` in the
`diff`. The table that maps thrown errors to status codes is named in `STUDIOOS_ERRORS` and must follow that file if it moves.

## Second reader

A model sub-session with a fresh view reproduced five faults in this module after its first version: a sign-in without `await` still counted, a wider role in
a helper was not reported, a changed constant left a trace "unchanged", a write could come before a guard that was said to be first, and the
role of an agent counted as a permission. All five are fixed and kept in [`peer.test.ts`](../../src/workflows/map/test/peer.test.ts). It is not an independent human review.

## Undo

The module writes no files and stores no state. Reverting its commit removes it. The planner then lists access as an open question again.

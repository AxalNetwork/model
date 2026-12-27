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
| `routeGuards`, `routeAccess` | | Give the [planner](../planning/README.md) the guards of routes that have a trace. `routeAccess` adds what is not shown about who may act |
| `coverRoutes`, `joinCoverage`, `renderCoverage` | `cover`, `coverage` | Traces every route of the Worker, and reports by [part of the platform](#every-route) |
| `isolationOf`, `standingOf` | `standing` | Whether each statement [stays with one tenant](#one-tenant-or-every-row), and what is built, planned or not known |
| `readClaims`, `checkClaims` | `claims` | Compares [what planning documents say](#planned-or-built) with the routes that exist |
| `analyseWorkflow`, `admitAnalysis` | `analyse` | The [venture-workflow analyst](#venture-workflow-analyst): a cited analysis, and the check of one that somebody else made |
| `routeChecks` | `ask` | Answers questions such as "what does POST /api/x check?" in the graph's question interface |

`check` and `diff` end with exit code 3 when the trace is stale or a guard was weakened or needs a review.

## What it does not claim

- **A guard is reported with the line that proves its basis.** If a 403 has no comparison with a role, project or
  person that can be seen, its `basis` is empty. An agent profile is never read as permission.
- **A changed decision is not judged.** If a helper, a role list, an SQL constant or a condition behind a guard changes, `review` names it. The tool
  cannot tell stricter from looser, so a person must read it.
- **Early answers are rows.** `exits` lists each place where a request can end or pass on before a later guard, and which guards it skips.
  A new one before a guard is listed under `review`.
- **`access` says how much of the decision is shown.** Sign-in and permission are each `shown`, `partial` or `not-shown`, with the
  reasons under `limits`. The planner treats a route as settled only if both are `shown`.
- **A check in the browser is never permission**, and refusing a support session is no proof of who may pass.
- **A sign-in that nobody waits for, that a `catch` swallows or that only one branch runs** does not count as established for the planner.
- **A refusal that a `catch` swallows is marked `reaches: caught`.** `stops` is added if every such `catch` still ends the request. Then the caller is refused, but maybe with another status.
- **`allows` names the roles that a check lets through**, as the code writes them. `one-row` marks a write that is bound to the row's own key.
- **A request that is handed to another router** (`router.fetch(…)`) is an unknown. Its checks are not read, and the route is never reported as having none.
- **An unknown is a row.** Computed statuses, package middleware, SQL built at run time and calls beyond five steps are
  listed under `unknowns`, and the trace is then `partial`. All 31 labelled journeys are `partial`.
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

## Accuracy on twenty role journeys

Three more sets cover founders, investors, partners and advisors. Labels were frozen in Git before each first score. Each cell is found of labelled, then extra rows in brackets.

| | Four journeys, **first run** | After fixes | Eight journeys, **first run** | After fixes | Eight more, **first run** | After fixes |
| --- | --- | --- | --- | --- | --- | --- |
| Refusals | 40 of 46 (+19) | 40 of 46 (+45) | 71 of 79 (+3) | 71 of 79 (+3) | 63 of 73 (+7) | 63 of 73 (+7) |
| Refusal codes | 35 of 40 (+5) | 35 of 40 (+5) | 60 of 71 (+11) | 60 of 71 (+11) | 60 of 63 (+3) | 60 of 63 (+3) |
| Refuses before the first write | 32 of 40 (+8) | 40 of 40 | 66 of 71 (+5) | 68 of 71 (+3) | 57 of 63 (+6) | 57 of 63 (+6) |
| What an authorization refusal compares | **3 of 10** (+1) | 9 of 10 | **10 of 16** (+3) | 16 of 16 (+3) | **14 of 15** (+6) | 14 of 15 (+4) |
| Writes | 6 of 17 (+1) | 17 of 17 (+2) | 29 of 29 | 29 of 29 | 31 of 31 | 31 of 31 |
| Frontend callers | 4 of 9 (+2) | 6 of 9 (+2) | 21 of 25 | 21 of 25 | 20 of 21 | 20 of 21 |
| Early answers | 0 of 0 (+5) | 0 of 0 (+1) | 0 of 0 | 0 of 0 | 0 of 1 (+5) | 0 of 1 (+5) |
| Replay key | 3 of 4 (+1) | 3 of 4 (+1) | 8 of 8 | 8 of 8 | 6 of 8 (+2) | 8 of 8 |
| Access questions answered as labelled | not labelled | | not labelled | | 32 of 40 | 36 of 40 |

**Only the first-run columns are blind.** Their output is saved unchanged: [four journeys](first-run-roles.txt), [eight journeys](first-run-roles-2.txt),
[eight more](first-run-roles-3.txt). The other columns are regression checks.

- The eight journeys, at `ff8f82596e4d0889904a74a712ec62a89900d7fb`, were picked by a hash after the tracer was committed. A model sub-session labelled them from source without seeing a trace. No person has checked them.
- **The last eight** (`fixtures/workflows/roles-3`) test the change that follows an own record, a handed-over check and a role helper. They were picked by a
  hash and labelled by another model sub-session, while the change was being written. The change was committed before the labels were opened. The tracer
  before the change finds 11 of 15 grounds on the same labels.
- **Access questions** ask whether every request must pass a check of the session, the role, the person, the project and the sponsor. The first run stated one
  check too firmly: a quota counted as a right. After the fix none is overstated, and four are understated.
- **Do not read a missing ground as a missing check.** Three grounds are still not found: an SQL condition built by a function, an audience worked out
  several calls away, and a field of the account that is only compared with null.
- On 120 other changing routes, the change added 23 grounds and removed none. Its author read all 23 in the source. One was doubtful: `contacts.ts:1780`,
  a 404 for a missing row, was given the role that its helper also tests. It no longer is: a ground now needs a comparison that decides this refusal.
- The sets have few journeys with an early answer or a notification, so they say little about those two.
- The 45 extra refusals are mostly errors that one shared AI module throws and catches itself. They are marked `reaches: caught`.
- Some thrown errors have no status that the source shows. They are listed under `unknowns`.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/score.ts --graph graph.db --git-dir mirror.git --golden fixtures/workflows/roles-3 --misses
```

### To make a fresh set

1. Commit the tracer, and note the commit.
2. Pick routes by a rule fixed beforehand, such as the lowest hash of `method path` per role.
3. Somebody who has not seen the tracer or a trace labels them from source. They need `fixtures/workflows/golden/` for the format only.
4. Commit the labels before the first score. Save the first output, and never edit it or the labels to raise a score.
5. After any change made with those labels in view, call the result regression.

## A fourth set, chosen by part of the platform

One changing route for each of eight parts of the platform, at `d442e70a6d4162e7dd23ccad332da65ebe646fb1`: fundraising, matching, due diligence, research, venture management, teams, AI and
partners. Each has the lowest hash in its part. Two model sub-sessions labelled them from source after the tracer was committed, and the labels were committed before the score. No person has checked them.

| | **First run** | Same tracer, window names resolved | After fixes |
| --- | --- | --- | --- |
| Refusals | **151 of 210** (+37) | 161 of 210 (+39) | 161 of 210 (+39) |
| Refusal codes | **108 of 151** (+44) | 118 of 161 (+44) | 134 of 161 (+28) |
| Refuses before the first write | **124 of 151** (+27) | 134 of 161 (+27) | 134 of 161 (+27) |
| What an authorization refusal compares | **14 of 20** (+3) | 15 of 23 (+3) | 15 of 23 (+3) |
| Writes | **70 of 76** (+36) | 73 of 76 (+36) | 73 of 76 (+36) |
| Frontend callers | **11 of 17** | 11 of 17 | 11 of 17 |
| Early answers | **0 of 2** (+2) | 0 of 2 (+2) | 0 of 2 (+2) |
| Notifications | **0 of 2** (+1) | 0 of 2 (+1) | 0 of 2 (+1) |
| Replay key | **7 of 8** (+1) | 7 of 8 (+1) | 7 of 8 (+1) |
| Access questions answered as labelled | **33 of 40** | 33 of 40 | 33 of 40 |

**This is the weakest first run for refusals, and it is the number to use for routes that nobody tuned for: 72%.** The [output](first-run-roles-4.txt) is saved unchanged.

- **The second column is a fault of the scorer.** A label can name a handler `file#POST /x`, and the graph calls it `file#route:POST /x`. The scorer dropped five such windows without a word. The tracer was not changed.
- **34 of the 49 refusals still missed are in one route**, the AI module run. Its service returns `{ ok: false, refusal: … }`, and another function turns that word into a status. The tracer does not follow values that far. The trace lists the
  computed status as an unknown. Nine more are in the partner invitation, six of them of the same kind.
- **26 of the 27 rows about order** are one route. The sign-in helper can write a log row when two sessions disagree, and the tracer counts it as a write before the checks. The labels do not.
- **One access answer is too firm**: `PUT /api/teams/project/:id/tasks/:number/labels` is said to check the person, while the person is only one of several ways to pass. Six are understated.
- **Several of the "wrong" codes are right in the author's reading.** Fifteen labels say "no code", where a small helper adds `invalid_input`.
- One labeller had seen a few rows of the published labels of the third set, for their format. Neither had seen a trace.

## Every route

[COVERAGE.md](COVERAGE.md) is the report for every route that the production Worker serves at `d442e70a6d4162e7dd23ccad332da65ebe646fb1`. It has a row for each part of the
platform (fundraising, investor relationships, matching, due diligence, research, venture management, teams, AI workflows and others), who may ask, the roles that routes name, requests of the
browser app that reach no known route, and why a row is not complete.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts cover 0/4 --graph graph.db --git-dir mirror.git > part-0.json
```

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts coverage part-*.json --graph graph.db > docs/workflows/COVERAGE.md
```

- **A route belongs to a part by its path**, with the rules in [`domains.ts`](../../src/workflows/map/domains.ts). That is a sorting aid, not a statement of the product.
- **Every part of the sweep is needed.** A missing, repeated or foreign part is refused, so a report never covers less than it says.
- **"Not found" is not "absent".** The report counts changing routes for which neither a sign-in nor a comparison was found. Most are public by design, such as sign-up, webhooks and
  unsubscribe links. The list is not in Git, because this repository is public. `--lists` prints it for a reviewer.
- **The sweep is also a test of the tracer.** Reading that list showed three faults: a handler that a loop registers for several routes, a `catch` that ends the request, and a request
  handed to another router. All three had made routes look unchecked. They are fixed or reported as unknown, and have tests.

## One tenant or every row

A route can check one project and then change a row that it finds by the row's own key. If nothing ties the row to the checked project, a member of one project can reach a row of another.
`isolationOf` sorts every read and write of a route by that question:

| `tie` | Meaning |
| --- | --- |
| `tied` | The statement names a column that holds the row to a person, project, sponsor, partner, founder, investor or advisor, or a secret token |
| `checked-elsewhere` | A check comes first, and the statement names no such column. Whether the row belongs to what was checked is not shown |
| `role-only` | The only check is of a role, as on an admin route. Everybody with that role reaches every row |
| `not-tied` | Neither was found |
| `no-holder` | The table has no such column. `through` names the tables it points to that have one |
| `unknown` | The table, its columns or part of the statement are not known |

`readFirst` says that the route also reads the table it changes, so the row may have been compared then. `review` puts changes before reads, and the least tied first.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts standing POST /api/research/ask --graph graph.db --git-dir mirror.git
```

`standing` puts three lists side by side, and nothing moves from one to another:

- **Implemented:** checks and writes in the source, each with its line.
- **Planned:** what the route map says about this route and no source has.
- **Unknown at run time:** whether the commit is deployed, whether a switch is on, whom a row belongs to, and what the trace could not follow.

**On StudioOS** at `f1bd61044f3288f71f9638a695113aa53749cb1c`, 240 changing routes were picked by a hash. They hold 735 updates and deletes:

| | Count |
| --- | --- |
| `tied` | 298 |
| Not tied, and the route reads the table first | 203 |
| `role-only` | 75 |
| `no-holder` | 103 |
| `unknown` | 44 |
| **Not tied, and nothing was read first** | **12, on 10 routes** |

The author read the source of these 12, and of 14 `tied` writes picked by a fixed rule. The columns were reported correctly in all of them. **None of the 12 is shown to be a fault**: they are mostly webhooks, log rows that the route
has just made, and rows found by a key that is hard to guess. So it is a reading list, not a list of holes.

- **`tied` is not "safe".** The column is there. Whose value it is compared with is not shown.
- The synthetic tests run the loose and the bound statement in SQLite. Only the loose one deletes a row of another project.

## Planned or built

[CLAIMS.md](CLAIMS.md) compares the 266 rows of StudioOS's own route map with the routes that exist. **The source decides, and a document never overrides it.** A row called new whose pages are served is
`built-since`, a row called live whose page is missing is `not-served`, and a row that names no address is `not-settled`. A served page does not prove that everything the row describes is in it.

```bash
node --disable-warning=ExperimentalWarning src/workflows/map/cli.ts claims documentation/architecture/route-map/canvases/ --graph graph.db --git-dir mirror.git
```

## Venture-workflow analyst

`venture-workflow-analyst` is an engineering role that reads one trace and proposes what to check (#28). It serves no customer, sees no customer data and can write or publish nothing.

- **The task is closed.** `admitAnalysisTask` accepts role `read`, no write path, two read tools and five kinds of evidence. Anything else is refused.
- **An answer holds references, not prose.** Each claim names a guard, write, transition, notification, early answer or replay key of the trace. Code
  writes the sentence and adds the source line. So a model can choose badly, but cannot state a permission that the trace does not show.
- **Gaps must be complete.** They cover the actor, the permission, the venture's membership, the sponsor, repeats, what was not followed, and open work on the same files.
  An answer that leaves one out is refused.
- **Steps are to read, to test or to ask.** A test step names one of the contract cases.

**This is not a second report.** Session 01's `ventureAnalysis` (pull request 79) joins a trace and a plan into the report that a person reads. This part checks
an answer that a model gives in this role, and `analyseWorkflow` is the reference answer to compare it with. The research register is left out of the
accepted evidence until its rights check says which documents this role may read.

**Grading.** `gradeAccess` in `score.ts` takes an admitted answer and the access labels of `roles-3`. It counts the questions answered as labelled, and lists
separately each check that the answer states too firmly. The eight files are the first cases in this format whose author saw neither these rules nor a trace.

`analyseWorkflow` gives the analysis that rules alone make. It was run on 120 changing routes of StudioOS, and each result passed the check.
No model has been run in this role. The profile is proposed in pull request 79, and the gateway still answers `null` for
this specialty, until the profile, its policy and independent cases are accepted.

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

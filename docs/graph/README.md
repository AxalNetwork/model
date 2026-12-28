# Code graph (#8)

`src/graph/` indexes the files a mirror manifest admits: TypeScript, JavaScript, JSX, Python, SQL, Worker
configuration, workflows and decision records. Every node and edge cites a commit, path, line and byte range.

```bash
node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out DIR [--commit SHA] [--full]
node --disable-warning=ExperimentalWarning src/graph/cli.ts callers 'src/auth.ts#requireAuth' --out DIR
```

The command line has `info`, `definition`, `references`, `callers`, `impact`, `tests`, `decisions`, `table` and `route`. The
`Graph` class adds routes with their middleware in order, foreign keys, unique keys, agent and MCP tools with what they require, workflow job order, and `gaps`.
Types are in [`contract.ts`](../../src/graph/contract.ts). `Graph.at(commit)` refuses any other commit.

## Questions and test advice

- `answerQuestion(graph, text)` answers the forms in `QUESTION_FORMS`. Each statement has a commit, file, symbol and line,
  and the answer says how complete it is. The status is `answered`, `ambiguous`, `none-found`, `inconclusive` or `unsupported`. Other wording is
  `unsupported`, never guessed.
- `recommendTests(graph, changes)` lists the tests to run, with the reason for each. **If anything could hide a test, the scope is
  `full-suite` and `mayWait` is empty.** On StudioOS that is always the case today. Required tests are always listed.
  A change to a file that is not source code, to a test helper or to a runner's setup file also asks for the full suite, because a test can load those without a link.
  A test that reads *source* by a computed path is not noticed.

## Which tests first (#97)

`rankTests(graph, changes)` puts the tests that a change can reach in an order, each with the reason and a source place.
**It never says that a test may be skipped.** With any gap the scope is `full-suite`, and `mayWait` is empty.

```bash
node src/graph/cli.ts rank FROM_SHA TO_SHA --git-dir DIR --out DIR      # the order for one change
node src/graph/cli.ts replay fixtures/graph/test-impact/history.json PIN --git-dir DIR --out DIR   # how good the order was
node src/graph/cli.ts replay-runs RUN.json --git-dir DIR --out DIR      # the same for complete runs, see REPLAY.md
```

The first reason that holds decides the group. Inside a group, a test that broke with this file before comes first, then a
test that few others share, then the nearer one.

| Evidence | Meaning |
| --- | --- |
| `changed` | The test itself changed |
| `uses-symbol` | It uses a function, type or table that changed |
| `reads-file` | It names the changed file, such as a migration or a configuration file |
| `call-chain`, `route` | It uses code that calls the change, or a route that ends in it |
| `file-chain` | Only files link it to the change |
| `observed` | It failed with this file before, as given by the caller |
| `lists-directory` | It reads every file of a directory that holds the change |
| `required` | The suite needs it, whatever changed |

Example: a change of one amount check in `util/money.ts`. First run the test that calls that function, then the tests of
the routes that call it, then those that only import the file. The answer is inconclusive, and the full suite decides, when a
file could not be parsed, an import is computed at run time, a test lists a directory that is not written in the code, or a
changed file is not source code.

### Measured

**1. Planted regressions with complete runs.** A synthetic application has 12 planted faults and a harmless change. Every
test runs for each, so the labels are complete. 20 tests fail in all. The same runs with shards, retries and full cost are in [`REPLAY.md`](REPLAY.md).

| Order | Failing tests in the first 5 | Mean of 1/first | Missed | Until the first failure |
| --- | --- | --- | --- | --- |
| By path | 0.45 | 0.298 | 20 | 6.24 s |
| `recommendTests` before | 0.90 | 0.779 | 2 | 2.26 s |
| `rankTests` | 0.95 | 0.903 | 1 | 1.45 s |

"Missed" counts the failing tests that no evidence reached. The order by path claims no evidence, so it misses all 20.
All tests of the 12 failing changes take 12.95 s; the harmless one is not in that sum. The one that `rankTests` misses imports a module whose name is computed, and the answer says `full-suite`
there. 47.5% of the listed tests failed. These times are small, so take the ratio and not the seconds.

**2. StudioOS history.** For 95 past changes at five commits, the label is the test files that the same change edited.
**That is weaker than a failure:** an edited test need not have failed, and a test that failed without being edited is not
counted. The order was adjusted on the 47 development changes. The 48 held-out changes were scored once, after it was fixed.

| | Changes, edited tests | In the first 5 | In the first 10 | First one in the first 5 | Missed |
| --- | --- | --- | --- | --- | --- |
| Development, before | 47, 115 | 0.174 | 0.331 | 19 | 8 |
| Development, after | 47, 115 | 0.461 | 0.583 | 37 | 6 |
| Held-out, before | 48, 161 | 0.162 | 0.254 | 18 | 10 |
| **Held-out, after** | 48, 161 | **0.386** | **0.534** | **38** | 7 |

On the held-out changes the first edited test moved from place 11 to place 1 (median). Precision is 0.001: about 3,500
tests are listed for each change, because many StudioOS tests reach most of the Worker. **So the list saves no run time by
itself.** Its use is an earlier first failure. How many minutes that saves in StudioOS CI is not known: no complete run with
times was available. [`REPLAY.md`](REPLAY.md) says what such a run must show before it is scored.

**3. A fresh look.** `f1bd610` to `2a85ae8` was written after the order was fixed. Only 3 of its changes edit both source and an existing test, 5 tests in all, so this
says little. In the first five: 4 of 5 (`recommendTests`: 3). In the first ten: 5 (3). First in the first five: 3 of 3 (2). Missed: none. It took 18 s and 688 MB.

At most the first 24 changes of a commit are used, and only those that edit source and an existing test. `d442e70` to
`f1bd610` takes 17 s and 872 MB, with the graphs already built.

What a change of the D1 schema breaks has its own page: [`SCHEMA_CHANGES.md`](SCHEMA_CHANGES.md).

## Parsers

| Language | Parser | Why |
| --- | --- | --- |
| TypeScript, JavaScript, JSX | The TypeScript compiler API | Already a dependency. It gives scopes, so a parameter that hides an import makes no false edge |
| Python | `ast` from CPython, in a separate process | Exact grammar, no new dependency. The source is parsed and never run |
| SQL | A small tokenizer for SQLite | It also reads SQL inside template strings, where a table name can be computed |

Tree-sitter was not used: it has no scope analysis and would add native packages.

## Accuracy

Two inventories of source windows were chosen with a fixed seed and labelled by hand by model sub-sessions that did
not see the indexer or its output. Both were frozen in Git before scoring. The issue asks for 95% of symbols and 90%
of dependencies.

| Inventory | Run | Symbols found | Dependencies found | Dependency precision |
| --- | --- | --- | --- | --- |
| `inventory`, 55 windows | First | 577 of 577 | 759 of 772 (98.3%) | 98.3% |
| | After fixes | 577 of 577 | 769 of 772 (99.6%) | 96.7% |
| `holdout`, 34 windows | **First** | 240 of 241 (99.6%) | 560 of 580 (96.6%) | 95.7% |
| | After fixes | 241 of 241 | 566 of 580 (97.6%) | 96.8% |

The first hold-out run is the fairest figure. These points qualify the numbers:

- **The scorer missed two faults.** At the first hold-out run, some functions held in a `const` were indexed twice and
  a few rows were lost when a buffer was written. Module tests found both. The scorer now counts a double as an error,
  and the build stops if a row is lost or a resolved edge has no end.
- **The labels are not human.** The annotators knew the naming rules, and no person has checked the labels.
- **Some differences are about labels.** On the hold-out, all 14 remaining misses are the right fact under
  another name: the annotator gave calls inside a named local function to the module, or cited SQL one line later. The
  labels were left as they were. In `inventory`, 22 extra path mentions are abbreviated paths that do resolve.

```bash
node --disable-warning=ExperimentalWarning src/graph/score.ts --graph DB --inventory fixtures/graph/holdout --misses
```

`extract/12+link/10` and `link/11` give the same symbols and dependencies as the "After fixes" rows, with the same precision.

### Agent tools and middleware

Neither inventory held a file that declares agent tools, so a third set was labelled from source at `920cb080b139`, in the same blind way. It has 13
files chosen by a hash, and seven requests. This is the first run, and nothing was changed after it.

| | Found | Extra |
| --- | --- | --- |
| Tool declarations | 81 of 81 | 0 |
| Scopes, roles and plans a tool requires | 81 of 81 | 0 |
| Middleware, in order | 6 of 6 routes, 45 of 45 uses | 0 |

- The graph holds 113 tools. 52 of the 81 labels come from one file, and four of the 13 files declare none.
- Four more requirements (`grant:`) had no word in the labelling guide. They are counted apart.
- The seventh request matches no route in StudioOS. The labels and the graph agree on that.

```bash
node --disable-warning=ExperimentalWarning src/graph/score-tools.ts --graph DB --labels fixtures/graph/tools/labels.json
```

## StudioOS at the pinned commit

Commit `2a85ae8db3306a75749bc232564cf662d1b6e39a`, the newest on `main` on 28 December 2026, indexer `extract/12+link/11`, 20,470 files, digest
`sha256:cab5bd1c8ef331ea90d3ec378fc5390a4c57fcb527d309f92477a8ca0bb5950a`. Built from the graph of `f1bd610` and from nothing, the digest is the same.

It has 20 commits and 62 changed files more than `f1bd610`, so the refresh was due:

| | `f1bd610` | `2a85ae8` |
| --- | --- | --- |
| Functions and methods | 116,052 | 116,227 |
| Routes written / after mounting | 5,731 / 44,088 | 5,737 / 44,127 |
| Requests of the browser app that reach a route | 4,394 of 4,412 | 4,400 of 4,418 |
| Tables / columns | 2,048 / 23,102 | 2,049 / 23,118 |
| Table reads / writes with a known table | 38,348 / 51,923 | 38,420 / 52,003 |
| Table reads and writes unresolved, all / outside tests | 553 / 180 | 558 / 182 |
| Links from tests to what they test | 26,661 | 26,687 |

The five new unresolved reads are three computed names in tests, and two reads of `links` in one service. `links` is no table: it is a `WITH` part that is held in another constant, and the index does not put the two together.
All other unresolved counts are as in the table below.

`link/11` changes no link. The bytes of a middleware now point at the call that installs it. Before, only the line did.

### What is unresolved

Counted at `f1bd61044f3288f71f9638a695113aa53749cb1c`:

| Unresolved | Before | Now | Of these outside tests | Resolved | Main reasons |
| --- | --- | --- | --- | --- | --- |
| Imports | 170 | 170 | 32 | 57,546 | Most have a computed path |
| Exports | 5 | 0 | 0 | 63,426 | |
| Calls | 54 | 51 | 18 | 559,610 | The target module is computed, excluded or absent |
| References | 176 | 143 | 58 | 417,673 | The same |
| Requests | 18 | 18 | 18 | 4,394 | 9 have a computed URL, 2 a computed method, 4 could name several routes, 3 match no route |
| Mounts | 68 | 68 | 0 | 2,516 | Tests that build a router in an expression |
| Bindings and variables used | 1,379 | 320 | 277 | 19,226 | 176 in scripts that no workflow sets them for, 101 in no configuration and no `Env` type |
| Table reads and writes | 634 | 553 | 180 | 90,271 | A computed name, or a name that no known table has |
| Workflow job order | 0 | 0 | 0 | 106 | |
| Deployments | 3 | 3 | 3 | 8 | A computed or absent configuration file |
| Decisions to files | 712 | 712 | 712 | 29,008 | 691 name a file that has since gone |
| Files to decisions | 418 | 418 | 326 | 51,329 | No heading for that decision was found |

"Before" is `extract/11+link/9` on the same commit, so the difference is the indexer and not StudioOS.

### Against the baseline `d442e70`

Both commits with the new indexer:

| | `d442e70` | `f1bd610` |
| --- | --- | --- |
| Functions and methods | 115,953 | 116,052 |
| Routes written | 5,731 | 5,731 |
| Routes after mounting, for every app | 44,088 | 44,088 |
| Requests of the browser app that reach a route | 4,394 of 4,412 | 4,394 of 4,412 |
| Tables / columns | 2,047 / 23,093 | 2,048 / 23,102 |
| Table reads / writes with a known table | 38,338 / 51,912 | 38,348 / 51,923 |
| Links from tests to what they test | 26,646 | 26,661 |
| Bindings declared / uses resolved | 295 / 19,221 | 295 / 19,226 |

### New in `extract/12+link/10`

- **Variables of the Worker** lead to the Worker configuration, and otherwise to the member of its `Env` type. A member of a type says that the code expects the variable. It does not say that it is set.
- **Variables of scripts** lead to the workflow or job that sets them and runs that file. Names that GitHub sets itself are external. The variable of another job does not count.
- **A query of a view** reaches the view.
- **A type of a JavaScript module** comes from the `.d.ts` file beside it.

All 1,398 new links of variables were compared with the text at both ends, by a script that does not use the indexer. None was wrong. That check covers whether both ends name the variable, not whether it is set at run time.

### New in `extract/11+link/9`

- **Requests of the browser app without a known route went from 60 to 18.** The index now reads a method or a URL that depends on a condition, and takes what each caller passes to a local request helper.
- **One function that a loop registers for several routes belongs to each of them.** Before, only the first route had its calls, so the others looked as if they checked nothing. The
  coverage report of the [workflow map](../workflows/README.md) showed this fault.
- `symbols(kind)`, `unresolved(kind)` and `tablesInCode()` on `Graph` list everything of one kind, for reports about the whole product.

### New in `extract/9+link/8`

- **Pages.** A `<Route>` is an endpoint, with the component it shows and the role check in front of it (`ui-role:`, `ui-check:`). A check in the browser is not permission.
- **Routes** registered in a loop, on a router that a function wraps, or on an object of functions. If a key is known only at run time, there is one call edge to each function, and its reason says so.
- **Queues**, from the producer binding to the consumer.
- **Deployments.** `deploys` links a workflow job to the Worker configuration it ships, and workflows that start or reuse each other are linked.

Another 742,462 method calls on values of unknown type are counted per file, but no edge is claimed. Every unresolved edge is
a row with a reason, and queries report the ones that could hide a result.

Three requests match no route. Two may be real defects, and a StudioOS owner should check them:

- `POST /api/legal/spinout/:id` (`frontend/src/lib/api.js`): no source file at the pin defines it.
- `GET /api/dashboard/stats` (`frontend/src/lib/api.js`): only the Python development backend has it.

The third is a sign-in route for development only.

An earlier version also listed `link-account`. That was an indexer fault: a request helper takes its method as a
parameter that defaults to `PATCH`, and the index read `GET`. `extract/6` corrects 79 requests of this kind.

## Repeatability and speed

| Build | Extract | Link | Compose | Write |
| --- | --- | --- | --- | --- |
| Cold, 4 threads | 65.0 s | 32.6 s | 1.5 s | 22.3 s |
| `3623f3b` to `cac104b` | 1.6 s | 2.1 s | 1.6 s | 6.0 s |
| `cac104b` to `920cb08`, all files already parsed | 0.9 s | 3.0 s | 1.4 s | 6.2 s |
| `920cb08` to `ff8f825`, all files already parsed | 1.2 s | 1.6 s | 1.7 s | 5.2 s |
| Cold for `extract/11`, 4 threads | 46.4 s | 16.7 s | 1.5 s | 14.3 s |

The cold build was timed with `extract/5` while other work ran; with `extract/4` on a quiet machine it took 53, 26, 1
and 20 s. The second build linked 6 files and rewrote 11. Its 2,126,016 rows are identical to those of the clean build. The third linked 763
of 20,406 files with `extract/7+link/6`, and the fourth 8 of 20,408 with `extract/9+link/8`. Both have the same digest as a build that linked every file. From `ff8f825` to `d442e70`
the index parsed 104 files and linked 122 of 20,441 in 10.5 s in all, with `extract/9+link/8`, and its digest too was that of a clean build. A test
repeats this comparison over 25 random edits with a fixed seed. A cold build peaks at about 2.5 GB of memory, the
database is 251 MB, and a query takes 2 to 5 s from the command line, including opening the file.

These are the figures of the versions named. [`PERFORMANCE.md`](PERFORMANCE.md) has the present ones, before and after, with what was slow.

## Limits

- A static edge does not say that code runs. Calls through values, dependency injection and reflection are not followed.
- Impact and test selection list what they could not follow: computed imports, excluded or unparsed files, and files beyond
  the depth limit. On StudioOS that list is never empty, so do not use them alone to skip tests.
- `impact` stops at distance 2 by default, because hub files reach most of the repository at 3.
- Conventions such as the generated route registry are written in `conventions.ts` and will drift with StudioOS.

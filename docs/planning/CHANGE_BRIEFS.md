# From a schema change to a brief (#28, #29, #98, #135)

[`changeChains`](../../src/workflows/map/changed.ts) starts at each statement that a schema change meets and walks back:
statement, route, guards in force, client method, component, page, and the tests that name the request.
[`changeBrief`](../../src/planning/technical/change.ts) turns the walks and the [schema report](../graph/SCHEMA_CHANGES.md) into a brief for a person.
Both read files only. No database is opened, no SQL is run, and nothing is started.

```bash
node src/planning/technical/cli.ts change BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git            # for a person
node src/planning/technical/cli.ts change BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git --json     # the record
node src/planning/technical/cli.ts change BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git --counts   # numbers only
```

The graphs of both commits must be built first. From code:

```ts
const impact = await schemaImpact(base, candidate, { rules, boundaries });
const chains = await changeChains(impact, { base, candidate, clock });
const brief = changeBrief({ impact, chains, causal }); // `causal` only for an incident
```

## A walk

- **Every link has its commit, path and span.** A walk of the old Worker is read at the base commit and one of the new Worker at the
  candidate. Graphs or links of another commit are refused with `CHANGE_COMMIT_MIXED`.
- **A stage is `shown`, `partial` or `open`.** `shown` means that nothing left unread could change it. The other two keep a reason with a
  stable code, such as `no-client`, `no-page`, `guard-open` or `limit`. A walk is complete only when all seven stages are `shown`.
- **A check in the browser is never a guard.** A check after the first write leaves the guard stage `partial`.
- **All work has a limit:** steps up to the route, routes of one statement, walks, requests, links and time. A walk that was left out counts as unresolved.
- Statements that could not be judged are listed under `unjudged`, and changes that nothing was found to meet under `quiet`. Neither proves that nothing is hit.

## The brief

| Section | Rule |
| --- | --- |
| Parts it reaches | Tables, functions, routes, guards, clients, components and pages. One behind a stage that is not `shown` is only `possible` |
| Old and new together | `breaks`, `at-risk`, `fits` or `not-known` for each of the four combinations, with the evidence |
| Order of release | See below |
| Rollback | Putting back the Worker never undoes the migration. The brief says what the old Worker meets on the new schema, and for each change whether it can stay, loses data, or is not known |
| Tests | Tests that name a reached request come first, before all those whose guard rests on the change. The full suite is always required |
| Risks | `shown`, `possible` or `unknown`. Only a statement that SQLite refuses, a table that is not there yet and lost values are `shown` |

| Old Worker, new schema | New Worker, old schema | Order |
| --- | --- | --- |
| any | any, and the new Worker breaks on the new schema | `blocked` |
| SQL that could not be read | any | `not-known` |
| breaks | breaks | `in-steps`: three releases |
| breaks | does not break | `worker-first`: the migration goes in a later release |
| does not break | breaks | `migration-first` |
| does not break | does not break | `worker-first` if something is taken away or made stricter, else `migration-first` |

When statements that could not be judged stand behind the order, its evidence is `unknown` and its first step is to settle them.

The last row differs from the order in the schema report, which then puts the migration first. The brief also corrects one combination: the schema report calls
the new Worker on the old schema `fits` when the Worker needs a table that the migration adds. The brief says `breaks`.

## The cause of an incident

A cause is `shown` only if [`explainFailure`](../../src/diagnosis/causal.ts) supports it. It then comes with its observations, and with what rules out
each other cause or leaves it open. Something that is only near in time is `possible`. Even with a shown source defect, the schema change stays `possible`: the answer is about
the commit, not about one statement in it.

`technicalBrief` takes the same answer as `from.causal`. A file is then named to change only if the diagnosis record and the causal answer both support the cause.

## Measured

StudioOS, read only, with `--counts` on 28 December 2026. The author made both runs. Nobody has checked the walks by hand.

| | `f1bd610` to `2a85ae8`, a real change | `2a85ae8` and 40 columns dropped, made up |
| --- | --- | --- |
| Changes | One table and one index added | 40 columns of 40 tables |
| Statements that meet it | 14 | 157, and 329 findings not judged |
| Walks | 70 | 630, of which 103 were left out by a limit |
| **Complete walks** | **18** | **5** |
| Requests read, and complete ones | 20, 7 | 250, 5 |
| Order | `migration-first`: 12 functions of the new Worker need the table | `blocked`: the Worker still uses the columns |
| Time and memory | 31 s, 0.8 GB | 376 s, 2.2 GB |

Stages that are `shown`, of 70 and of the 527 walks that were made:

| Stage | Real change | Dropped columns |
| --- | --- | --- |
| Route | 68 | 293 |
| Guard | 47 | 220 |
| Client | 68 | 373 |
| Component | 64 | 315 |
| Page | 31 | 167 |
| Test that names the request and a refusal | 26 | 63 |

**Most walks stay open.** In the real change the reasons that stand in the most walks are: no test names the request (24), a refusal whose status is not known (21), and
no page was found (20). For the dropped columns they are: a step that names something and does not call it (202), no test names the request (189), and an answer whose status is computed (150).
An open guard stage says that the reader could not settle it. It is no finding about the product.

The 40 columns were chosen by a hash of their names, one for each table, from those that SQLite would let go. To make them again, build a graph of the commit, add this output as
one new migration in a scratch copy, and build its graph:

```bash
node src/planning/technical/cli.ts drops 2a85ae8db3306a75749bc232564cf662d1b6e39a 40 --out GRAPHS --git-dir mirror.git
```

## Checked

[`schema-change.json`](../../fixtures/planning/schema-change.json) holds a synthetic app and 11 changes: a dropped column with and without a reader, a missing client link, a check that only
the page makes, a late check, additive changes, a new table, a rename, and SQL that cannot be read. For each, a test runs every statement of both Workers against both schemas in SQLite and compares the result with
the four combinations.

## Limits

- **It is about the files.** Which migrations a database has run, its rows, and which Worker answers now are not known.
- **A guard belongs to the request.** That it also stands before this one statement is not shown.
- **A constant that holds SQL** counts as a use without a call, so its route is `partial` even when the reader of the constant is certain.
- **The order says nothing about how a release runs.** If one workflow applies migrations and then deploys, `worker-first` needs two releases.
- What reads a view or fires a trigger is not followed.
- A test that names a request and a refusal was not run.

## Undo

Nothing is stored. To take it out, remove `changed.ts` from `src/workflows/map/`, and `change.ts`, `causes.ts`, `drops.ts` and `cli.ts` from `src/planning/technical/`, with their exports and tests.

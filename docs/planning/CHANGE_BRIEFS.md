# From a schema change to a brief (#28, #29, #98, #135)

[`changeChains`](../../src/workflows/map/changed.ts) starts at each statement that a schema change meets and walks back:
statement, route, guards in force, client method, component, page, and the tests that send the request.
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
const back = await schemaImpact(candidate, base, { rules });      // the same report from new to old
const chains = await changeChains(impact, { back, base, candidate, clock });
const brief = changeBrief({ impact, chains, causal }); // `causal` only for an incident
```

## A walk

- **Every link has its commit, path and span.** A walk of the old Worker is read at the base commit and one of the new Worker at the
  candidate. Graphs or links of another commit are refused with `CHANGE_COMMIT_MIXED`.
- **A stage is `shown`, `partial` or `open`.** `shown` means that nothing left unread could change it. The other two keep a reason with a
  stable code, such as `no-client`, `no-page`, `guard-open` or `limit`. A walk is complete only when all seven stages are `shown`.
- **A check in the browser is never a guard.** A check after the first write leaves the guard stage `partial`.
- **All work has a limit:** steps up to the route, functions and routes of one statement, walks, requests, links and time. A walk that was left out counts as unresolved.
  The routes are followed here, because the schema report stops at 40 and does not say of which statement. When the uses of a statement were not followed to the end,
  `notFollowed` counts it, a stage without a route says `limit`, and the number of unresolved walks is then the least there is.
- **What the migration adds is asked for too.** The schema report looks at what a change takes away. Read from new to old, what was added is what goes away, so `back` finds the
  statements that may need a new table or column and are put together at run time. Such a statement is not judged on the new schema either. Statements that name a new table or view are under `needs`, for both Workers.
- **A test counts when a case of it sends the request and compares a refusal**, by the rule of [`CHAINS.md`](../workflows/CHAINS.md). A file that only names the address does not, nor one that sends something without a method that can be read. The link of a test has the field `sends` for this. Its words decide nothing.
- **Statements on a new table or view are checked against it.** The schema report leaves them out. The migrations that touch what the statement names are replayed, and
  a statement that was not shown to fit stands under `unfit`. A fault found that way is not called certain, because the other migrations were not replayed.
- **A call of `prepare` or `exec` whose SQL is not written where it can be read** stands under `untold` in the schema report: a parameter, a list that is joined, a text that grows in a `let`,
  or one that a function returns. The graph does not record these calls, so the report reads the code of the Worker for them. Nothing is compared for such a call.
- **A new statement can be wrong by itself.** What the new Worker has and the old one does not is checked against both schemas, also when no change explains the fault and when no schema changes.
- Statements that could not be judged are listed under `unjudged`, with their Worker and the schema they may not fit, and changes that nothing was found to meet under `quiet`. Neither proves that nothing is hit.

## The brief

| Section | Rule |
| --- | --- |
| Parts it reaches | Tables, functions, routes, guards, clients, components and pages. One behind a stage that is not `shown` is only `possible` |
| Old and new together | `breaks`, `at-risk`, `fits` or `not-known` for each of the four combinations, with the evidence. See below |
| Order of release | See below |
| Rollback | Putting back the Worker never undoes the migration. The brief says what the old Worker meets on the new schema, and for each change whether it can stay, cannot stay because the old Worker fails on it, loses data, or is not known |
| Tests | Tests that send a reached request come first, and before them all those whose guard rests on the change. One that only imports the route, or whose case is skipped, is not listed for the request. The full suite is always required |
| Risks | `shown`, `possible` or `unknown`. Only a statement that SQLite refuses, a table that is not there yet and lost values are `shown`. A list that is cut says how many it leaves out |

**`fits` means that nothing was found among what was read.** SQLite can still refuse a statement there: the [limits](#limits) name the faults that are known to be missed. It is never `shown` while the schema changes. What can weaken an answer:

| What was read | Result |
| --- | --- |
| A statement that SQLite refuses, or one that names a table or view which that schema lacks | `breaks`, `shown`. The old Worker on the old schema can get it too |
| The same, and a statement in the source of that Worker makes what is missing | `at-risk`, `possible`: whether it runs first was not followed |
| A statement of the Worker that itself makes what that schema lacks | `at-risk`, `possible`. It has to be the whole text, else it is not judged |
| A change of the schema in code that meets a changed table in another way, such as an `ADD COLUMN` of a column that the migration has added | `at-risk`, `unknown`: SQLite refuses it, and whether the Worker takes that was not followed |
| A statement put together at run time that may name what is missing, new or changed | `at-risk`, `unknown` |
| A call whose SQL text was not read | `at-risk`, `unknown` on each schema that lacks something or changed. The brief says how many |
| A statement that only the new Worker has, and that names what a schema lacks without a change that explains it | `at-risk`, `possible` |
| A statement on a new table or view that was not shown to fit it | `at-risk`, `unknown` on the new schema |
| A migration that the rows of the database, or an option of it, can stop (`may-not-apply`) | `at-risk`, `possible` on the new schema, for both Workers |
| A dropped column whose name more than three tables have, so that reads far from the query were not looked up | `at-risk`, `unknown` |
| SQL of the migration that could not be read, or that does not apply | `not-known` on the new schema, and for the new Worker on the old one |

| Old Worker, new schema | New Worker, old schema | Order |
| --- | --- | --- |
| any | any, and the new Worker breaks on the new schema | `blocked` |
| SQL that could not be read | any | `not-known` |
| breaks | breaks | `in-steps`: three releases |
| breaks | does not break | `worker-first`: the migration goes in a later release |
| does not break | breaks | `migration-first` |
| does not break | does not break | `worker-first` if something is taken away or made stricter, else `migration-first` |

"Does not break" says that no break was found, so such an order is at most `possible`. When statements or reads that could not be judged stand behind it, its evidence is `unknown` and its first step is to settle them.

When both mixed combinations break, `in-steps` is a plan for an intermediate schema. Its evidence stays `unknown` until a disposable rehearsal proves the expand, switch and contract stages. The rehearsal checks each rollback target, restartable backfill, row reconciliation and restore before destructive steps.

The last row differs from the order in the schema report, which then puts the migration first. The brief can also differ from its four combinations: the schema report
only calls the new Worker `at-risk` on the old schema when it needs a table that the migration adds.

## The cause of an incident

A cause is `shown` only if [`explainFailure`](../../src/diagnosis/causal.ts) supports it. It then comes with its observations, and with what rules out
each other cause or leaves it open. Something that is only near in time is `possible`. Even with a shown source defect, the schema change stays `possible`: the answer is about
the commit, not about one statement in it.

`technicalBrief` takes the same answer as `from.causal`. A file is then named to change only if the diagnosis record and the causal answer both support the cause.

## Measured

StudioOS, read only, with `--counts` on 28 December 2026. The first column was made again after calls with unread text were counted. The author made all runs. Nobody has checked the walks by hand.
**The second column is of `9619b1a`**, before the stricter rule for tests and the new SQL reader, and was not made again with this code. Do not compare the two columns.

| | `f1bd610` to `2a85ae8`, a real change | `2a85ae8` and 40 columns dropped, made up, at `9619b1a` |
| --- | --- | --- |
| Changes | One table and one index added | 40 columns of 40 tables |
| Statements that meet it | 14, all shown to fit the new table, and 112 that name their table at run time | 157, and 329 findings not judged |
| Walks | 70 | at least 1,898, of which 1,371 were left out by a limit |
| **Complete walks** | **13** | **8** |
| Requests read, and complete ones | 20, 5 | 250, 5 |
| Calls whose SQL was not read | 417 in the old Worker, 426 in the new one | Not counted then |
| Order | `migration-first`, `unknown`: 12 functions of the new Worker need the table, and the calls above were not compared | `blocked`: SQLite refuses 121 findings of each Worker. It refuses 23 more unless the Worker first makes the column |
| Time and memory | 111 and 121 s, 5.4 and 2.1 GB. The second is with the present code, which keeps fewer syntax trees | 489 s, 2.4 GB |

Stages that are `shown`, of 70 and of the 527 walks that were made:

| Stage | Real change | Dropped columns, at `9619b1a` |
| --- | --- | --- |
| Route | 68 | 293 |
| Guard | 47 | 241 |
| Client | 68 | 369 |
| Component | 64 | 297 |
| Page | 31 | 152 |
| Test that sends the request and expects a refusal (at `9619b1a`: names both) | 25 | 74 |

At `9619b1a` the real change had 18 complete walks, 7 complete requests and 26 walks with a test. The numbers of the other stages were the same.

**Most walks stay open.** In the real change the reasons that stand in the most walks are: a refusal whose status is not known, an answer whose status is computed, and calls more than 7 steps from the handler (21 each),
no page was found (20), no test expects a refusal of the request (18), and no test sends it (16). For the dropped columns they were: a step that names something and does not call it (202), no test names the request (175), and a test names it and no refusal (144).
In the second run 1,371 walks were left out because a statement had more than 20 routes. An earlier version counted 103, because the schema report had cut the routes at 40 before.
The uses of one statement were not followed to the end, and 65 walks end after the route, because 250 requests had been read.
The 112 statements of the first run could name the new table on the old schema, in the old Worker too. That is said, and does not change the order.
**No combination of StudioOS is `fits` any more.** The other three are `at-risk`, `unknown`, because so many calls have a text that is not written there. A person has to settle those that can meet the change.
The first run was made twice with the same digest, the second once. The machine did other work, so the times are rough.

An open guard stage says that the reader could not settle it. It is no finding about the product.

The 40 columns were chosen by a hash of their names, one for each table, from those that SQLite would let go. To make them again, build a graph of the commit, add this output as
one new migration in a scratch copy, and build its graph:

```bash
node src/planning/technical/cli.ts drops 2a85ae8db3306a75749bc232564cf662d1b6e39a 40 --out GRAPHS --git-dir mirror.git
```

## Checked

[`schema-change.json`](../../fixtures/planning/schema-change.json) holds a synthetic app and 21 changes: a dropped column with and without a reader, a missing client link, a check that only
the page makes, a late check, additive changes, a new table, a copy of a table that the new Worker reads, a rename, SQL that cannot be read, a new column and a new table named only at run time, parts that the Worker makes itself, a table
that the old Worker names already, a new required column, a dropped column with a common name, a migration that does not apply, a dropped view that the old Worker reads, and a new statement that is wrong on both schemas.

A test runs every statement of both Workers against both schemas in SQLite, without the DDL of the Worker. Where the brief says `breaks`, SQLite refuses a statement. Where it says `fits`, SQLite refuses none.
Not covered by that agreement:

- In five cells SQLite refuses a statement and the brief says only `at-risk`: the two names given at run time, the parts that the Worker makes itself, and the new statement that is wrong by itself, on both schemas.
- `not-known` cells are not compared: the SQL that cannot be read, and the migration that does not apply.
- A row that comes back without a value is no error in SQLite, so the read of the common column is not compared either.

## Limits

**The brief can say `fits` where SQLite refuses, at least in these cases:**

- The Worker's own plain DDL: a `CREATE TABLE` or `CREATE INDEX` without `IF NOT EXISTS` for what the migration has made, or a `DROP INDEX` of an index that is not there.
- `INSERT INTO a SELECT * FROM b`, when `b` got or lost a column. The number of values is not compared.
- A value that is written in the statement and breaks a rule of the table: a literal `NULL` in a required column, a value that a `CHECK` refuses, or a type that a `STRICT` table refuses.
- An added clause of a text that is put together at run time, when the clause joins a table that the rest of the text does not name.
- A statement that both Workers have and that fits neither schema. It was wrong before, and is not blamed on the change.
- A new statement that is wrong by itself in a file whose Worker has several databases, when none is written beside the statement.
- A write to a table whose key points to another table, after the referenced column is dropped or is no longer unique. SQLite reports a `foreign key mismatch`.
- A list or an object of SQL that is changed after it was made, in a way that the reader does not see, such as inside a function that gets it under another name.
- SQL that runs in another way than by `prepare` or `exec`, such as a `prepare` that was bound to another name, or an `exec` on something that is not named like a database. It is not counted.

**It can say `breaks` where SQLite runs everything:** a new view or trigger with a fault in it counts as a break for both Workers, also when no statement reads the view or fires the trigger. A view that is replaced by a table of the same name counts as a break for the new Worker on the old schema, also when both have the columns.

Other limits:

- **`INDEXED BY` an index that the migration adds** is `at-risk`, `possible` for a new statement on the old schema, and not `breaks`, although SQLite refuses it.
- **It is about the files.** Which migrations a database has run, its rows, and which Worker answers now are not known.
- **A guard belongs to the request.** That it also stands before this one statement is not shown.
- **A constant that holds SQL** counts as a use without a call, so its route is `partial` even when the reader of the constant is certain.
- **The order says nothing about how a release runs.** If one workflow applies migrations and then deploys, `worker-first` needs two releases.
- What reads a view or fires a trigger is not followed.
- **A wrong column on a new table is `at-risk`, `unknown`, and not `breaks`,** although SQLite refuses it: the table was not replayed with all migrations.
- **Tables made at run time** are seen only when the statement gives the name. `CREATE TABLE ${name}` lowers no `breaks`.
- Whether a guard rests on a statement comes from the schema report, which looks at 40 routes of it.
- A test that sends a request and expects a refusal was not run.

## Undo

Nothing is stored. To take it out, remove `changed.ts` from `src/workflows/map/`, and `change.ts`, `causes.ts`, `drops.ts` and `cli.ts` from `src/planning/technical/`, with their exports and tests.

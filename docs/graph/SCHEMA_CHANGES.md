# What a D1 schema change breaks (#98)

`schemaImpact(base, candidate, { rules })` compares two commits. It replays the migrations of each into a schema, checks the
SQL of both Workers against both schemas, and follows what breaks to routes, pages, guards and tests. It reads files
only: no database is opened, no SQL is run, and nothing is sent anywhere.

```bash
node src/workflows/map/cli.ts schema BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git          # for a person, with guards
node src/workflows/map/cli.ts schema BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git --json   # the record
node src/graph/cli.ts schema BASE_SHA CANDIDATE_SHA --out GRAPHS --git-dir mirror.git --text           # without guards, faster
```

The graphs of both commits must be built first. The exit code is 3 when something is definite.

## The four classes

| Class | Meaning | Example |
| --- | --- | --- |
| `definite` | SQLite refuses the statement on that schema | `WHERE sponsor_user_id = ?` after a rename |
| `probable` | It runs, or an unknown part may save it, and what it gives can differ | `SELECT *`, then `agent.sponsor_user_id === user.id` |
| `unknown` | The text does not say whether it meets the change | The table name is computed, or the binding is not written beside the query |
| `unsupported` | The change itself could not be read | `CREATE TABLE … AS SELECT count(*) …` |

Every finding cites the statement that changed the schema and the place that uses it, by commit, blob, line and byte.
`definite` is about the schema the files declare. What production holds is not known here.

## Worked example: a renamed sponsor column

The synthetic studio has a route on which only the sponsor of an agent may decide. A migration says
`ALTER TABLE agents RENAME COLUMN sponsor_user_id TO sponsor_member_id`, and no code changes. The report says:

- Definite: `proposalByUid` in `services/agents.ts` names `agents.sponsor_user_id`, which is not there. It is reached by
  `POST /api/agents/queue/:proposal/decide`.
- It decides who is let in: the refusal with 403 when the caller is not the sponsor rests on that query.
- Order: do not release. The new Worker does not fit the new schema.

The test then runs that Worker on both schemas. On the old one another person gets 403. On the new one the request fails,
and nothing is written. When the query is changed as well, neither order of the two steps is safe, and the report proposes three
releases: write both names, read the new one, remove the old one.

`SELECT *` is the dangerous case. SQLite does not refuse it, and the row comes back without the column. A check written as
"refuse when they differ" then refuses everybody. One written the other way round could let somebody in. So these are probable
findings with the comparison quoted, and never hidden.

## How it works

- **Order.** Files run in the order of the StudioOS runner, after a baseline that holds the first 219. A file that is edited, removed or sorts
  before one that is there already is a gap, and nothing that rests on an edited file is definite.
- **Databases.** A rule names each database, its bindings and its migrations. Two tables with the same name in two databases are two
  tables. A statement whose binding is not written goes to `unknown`, unless the Worker has one database.
- **Snapshots.** `CREATE TABLE a AS SELECT *` or a list of plain columns from one table gets the names and types that SQLite gives it, without keys, defaults and `NOT NULL`. A join, a union, a subquery, `DISTINCT` or an
  expression stays `unsupported`.
- **SQL.** Names are looked up as SQLite does it: aliases, subqueries, `WITH`, views, `excluded`, `new` and `old`. A column that two tables have and no table names is `definite`,
  so a new column can break an old query. [`SQLITE_REFERENCE.md`](SQLITE_REFERENCE.md) compares this with SQLite.
- **Views and triggers.** A rename changes their text, as SQLite does it. A write is followed into the triggers it fires. A migration that SQLite refuses, such as a rename under a broken view, is `definite`. `PRAGMA legacy_alter_table` is read.
  A new trigger that is broken itself is the cause of what it breaks.
- **A step that depends on rows.** `ADD COLUMN x NOT NULL` without a default runs only on a table with no row. It is `probable`: "may not apply".
- **Text that is not read.** DDL in code, a broken-off piece and an unknown function have a fixed reason. If the text names a changed table, the finding is `unknown`.
  Such a statement in a migration is `unsupported`.
- **Foreign keys.** A key that is added, dropped, points to another table or gets another `ON DELETE` is a change. Inserts and updates of its column are `probable` findings, because
  a value without a parent is now refused. So are deletes of the parent, with what happens to the child rows now and before. This holds if the database enforces keys, as D1 does.
- **Text that a condition chooses.** In `prepare(all ? A : B)`, and in `const text = all ? A : B`, both texts are checked against the database that runs them. A constant that two databases run stays `unknown`.
- **Old and new.** All four combinations of Worker and schema are checked, and the release order follows from them.
- **Views.** A statement that reads a view which is dropped, or made again without a column, does not fit. So does a write to a table whose key points to a table that went.
- **New statements.** What only the candidate has is checked against both schemas. A fault that no change explains is a `probable` finding without a change, also when no schema changes.
- **Text that was not read.** `untold` lists each call of `prepare` or `exec` whose SQL is not written where it can be read, with the schemas it may not fit. No combination with such a call is `fits`.
- **Whole rows.** After `SELECT *`, reads of the column in the function and its callers, two steps up, are `probable`. If at most three
  tables have a column of that name, every other read of it in the Worker is listed as `unknown`.

## Measured

| Check | Result |
| --- | --- |
| Made and drawn cases and StudioOS, against `node:sqlite` | Nothing is wrongly definite on these cases, and one made file and four made statements are missed. The page says why that is no promise for other SQL: [`SQLITE_REFERENCE.md`](SQLITE_REFERENCE.md) |
| Schema of StudioOS at `f1bd610` | 914 files, 1,473 tables, 17,163 columns; no statement fails to apply |
| The 34 snapshots in the migrations at `2a85ae8` | All read. Before, all 34 were `unsupported` and 33 tables had an uncertain shape |
| 19,241 statements of its Worker against that schema | 13 do not fit. A person has to look at them |
| Foreign keys of StudioOS at `2a85ae8` | 2,218 are read. None points to a table that is gone |
| Statements whose binding is found beside them or through their constant, at `2a85ae8` | 15,322 of 19,279. Before constants were followed: 14,838 |
| `f1bd610` to `2a85ae8`, a real change | One new table and its index. Nothing definite. No combination is `fits`, because 417 calls of the old Worker and 426 of the new one have a text that was not read. 14 statements of the new Worker need the table first |
| `d442e70` to `f1bd610`, a real change | 2 definite: the new Worker needs the migration first. Nothing breaks for the old Worker |
| What-if: rename `team_agents.sponsor_user_id` | 26 definite, 33 probable, 136 unknown. 14 of them decide who is let in |
| The same, reading every statement instead of those near the table | The same findings |

For the rename, a text search finds 114 lines with the old name. Every SQL statement among them that reads `team_agents` has a finding, and those of
another table with a column of the same name have none. The what-if commits exist only in a scratch copy. This rename was measured before unread text was reported, so the number of unknown findings is now higher. 112 of the unknown
findings are the statements that compute their table name; they appear for any change of a table, and the report counts them in one line.
A report takes about 20 s and 1.1 GB, or 42 s with guards.

## Limits

- It does not know the rows. Whether a new `NOT NULL` or unique key fits them has to be checked on a copy.
- It lists index changes and says nothing about speed.
- A clause that is put together at run time can join a changed table. That is not seen. More places where `fits` is said wrongly are in the [limits of the brief](../planning/CHANGE_BRIEFS.md#limits).
- Python files that name a changed table are listed, not checked.
- Dropping a trigger, a `PRAGMA` other than `legacy_alter_table` and `foreign_keys`, deferred keys and `ON UPDATE` are not modelled beyond what is named above. A rebuild of a table with a new key also fails if a row without a parent is there already.

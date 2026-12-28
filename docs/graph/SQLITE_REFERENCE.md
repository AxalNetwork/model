# What the schema reader says, beside SQLite (#98)

[`schemaImpact`](SCHEMA_CHANGES.md) reads migrations and statements without running them. This page measures how often it says what SQLite
says. The migrations run in an empty database in memory, in the order of the replay, and each statement is prepared there.

```bash
node src/graph/schema/reference-cli.ts cases fixtures/graph/schema-reference/cases.json    # the made cases
node src/graph/schema/reference-cli.ts pinned SHA --git-dir mirror.git                     # one commit of StudioOS, nothing is fetched
```

`--detail` prints every disagreement with its text. For StudioOS that output stays on the machine; only the counts are published.

## The four answers

| Answer | Meaning |
| --- | --- |
| agree | Both accept it, or both refuse it |
| wrongly-definite | The reader is sure, and SQLite says otherwise |
| missed | SQLite refuses it, and the reader says nothing |
| explicit | The reader says that it does not know, with a fixed reason |

`explicit` is counted apart, also where a guess would have been right. An `INSERT` is also run, with a value for every parameter, and undone, because a
required column that is left out is refused only then. A null that comes from an empty table into a column that is named does not count.

## Measured

SQLite 3.54.1 of `node:sqlite` in Node 22.24.0, 28 December 2026. Each cell is agree / wrongly-definite / missed / explicit. "First repair" is the reader of `8f7fa83`,
scored with the comparison of today and the first 272 cases. "Now" also reads `CREATE TABLE … AS` with the change of #242 and has 13 more cases for it.

| Set | First repair | Now |
| --- | --- | --- |
| Made cases: files | 466 / 10 / 36 / 13 | 517 / 0 / 1 / 34 |
| Made cases: facts of the schema | 13,557 / 176 / 113 / 112 | 14,205 / 0 / 0 / 54 |
| Made cases: statements (807) | 652 / 37 / 31 / 61 | 720 / 0 / 4 / 83 |
| Drawn cases: files (15,509) | 15,508 / 0 / 0 / 1 | 15,437 / 0 / 0 / 72 |
| Drawn cases: statements (6,000) | 5,951 / 27 / 5 / 17 | 5,983 / 0 / 0 / 17 |
| StudioOS at `2a85ae8`: files (915) | 903 / 0 / 0 / 12 | 902 / 0 / 0 / 13 |
| StudioOS at `2a85ae8`: facts (110,614) | 110,614 / 0 / 0 / 0 | 110,614 / 0 / 0 / 0 |
| StudioOS at `2a85ae8`: statements (17,502) | 16,104 / 0 / 0 / 1,398 | 16,104 / 0 / 0 / 1,398 |
| StudioOS at `f1bd610`: files (914) | not run | 901 / 0 / 0 / 13 |
| StudioOS at `f1bd610`: facts (110,507) | not run | 110,507 / 0 / 0 / 0 |
| StudioOS at `f1bd610`: statements (17,467) | not run | 16,069 / 0 / 0 / 1,398 |

**A zero is about these cases, not about SQL.** The first repair scored 0 wrongly-definite on the 171 cases that it was made with. A reviewer then wrote 148 statements and 48 sets of migrations,
and 13 of the statements and 5 files were wrongly definite. Those cases but one, whose rows decide, and 53 more that were written while they were repaired, are now in the list, so it is no forecast either. After the last
change of the reader, 73 statements and 6 sets of migrations of common shapes were written and run once: no disagreement. They are not in the list.

Before any repair, the reader of `ad68a0c` had 291 wrong facts and 665 missed statements on StudioOS at `2a85ae8`. On the first 171 made cases it had 13 wrongly definite and 126 missed statements of 493.

A fact is one table, column, type, default, `NOT NULL`, key, index, trigger or view. The number of facts can differ between the two readers, because each can have a fact
that the other lacks.

- **Made cases**: 285 cases in 32 areas.
- **Drawn cases**: migrations and statements that a fixed random sequence puts together, in `schema-reference.test.ts`. They found faults that the
  made cases did not have, such as a trigger on a view and a view that reads itself. After the repair, eleven sequences gave no disagreement; one of them is the test.
- **StudioOS** at `2a85ae8`: 915 files, 1,474 tables, 17,179 columns, 2,218 foreign keys, 1,968 indexes, 513 triggers. Of 19,279 statements in the Worker, 1,777 are put
  together at run time and cannot be prepared.

StudioOS also corrected the reader once: `NOT LIKE` was read as a column name after a repair, in 8 statements and 3 migrations, and the made cases did not have it.
They do now.

Five of the files that became `explicit` read rows from a table that `CREATE TABLE … AS` makes. With #242 its columns are known, so they are judged again.

### What was wrong

| Fault of the reader | On StudioOS | Kind |
| --- | --- | --- |
| A change of the schema in code (`ALTER TABLE … ADD COLUMN` behind a `try`) counted as a statement that fits | 492 | missed |
| A piece of SQL that code joins to others counted as a statement that fits | 113 | missed |
| `\'` in a string of the program was not read as `'` | 49 | missed |
| A column of a composite primary key was not marked as one | 291 | wrong |
| A column that two tables have, without a table in front: also when a migration adds it to the second table | 0 | missed |
| After a rename, views and triggers kept the old name, and a view that gives a new name was not noticed | 0 | missed |
| `ALTER TABLE` was accepted under a view or trigger that names a missing table, as in a rebuild | 0 | missed |
| `DROP COLUMN` of a column with its own `REFERENCES` was called refused; SQLite drops both | 0 | wrong |
| An unknown name after `FROM t alias`, in `RETURNING`, `LIMIT` or `VALUES`, or `rowid` where there is none | 0 | missed |
| A `WITH` name that nothing uses, `main.item`, `OVER w`, `x'00'` and `INSERT OR IGNORE` gave a sure fault | 0 | wrong |
| `SELECT a.* … ORDER BY note`, where a second table has `note` too: the name that the star gives comes first | 0 | wrong |
| `PRAGMA legacy_alter_table = ON` was not read, so a rebuild under a view was called refused | 0 | wrong |
| A required column that a trigger leaves out was sure, although only a row that fires the trigger decides | 0 | wrong |
| `NULL extra`, `? extra`, `CAST(x AS DOUBLE PRECISION)`, `NOT NULL ON CONFLICT IGNORE`, a temporary table with the name of another, a name for a table in brackets | 0 | wrong |
| A statement in a migration that was not read, such as one with an unknown function, counted as one that applies | 6 | missed |
| A `CHECK` or generated column on a missing column, a key to another number of columns, `WITHOUT ROWID` without a key, a wrong `AUTOINCREMENT` | 0 | missed |
| One alias for two tables, `NATURAL JOIN` with a third table, `ORDER BY 3` of one result, an alias in `RETURNING` | 0 | missed |

The 492 and the 113 are now `explicit`. So are 784 accepted ones; 775 of them create a table or an index in code.
A report now says `unknown` when such a text names a changed table.

At `2a85ae8`, 8 whole statements are refused by both. Some are pieces that code joins to more text in a way that is not followed. A person has to look at the others: a
table can also be made at run time.

## Compatibility stays four answers

The old and the new Worker are checked on the old and the new schema, each alone. In the made case, the old texts fit the old schema, all 4 of them are
refused on the new one, 3 new ones are refused on the old one, and the new texts fit the new schema. One old text is refused
although nothing it names was removed: a new column has the name of a column in the other table.

## Limits

- **D1 is not this SQLite.** Its version is not known here, and it can differ in options. Text in double quotes that is no column is `probable`, because an option decides. Foreign keys are taken as enforced.
  Temporary tables, extensions and `PRAGMA` may be refused there. Each file is taken to start as a new connection does: `legacy_alter_table` off, keys enforced, no temporary table. The order and the stop at the first refused file are those of the runner's files, not an observed run.
- **An empty database.** `ALTER TABLE … ADD COLUMN x NOT NULL` without a default runs on an empty table and is refused on one with a row. The report calls it `may-not-apply`. A migration statement that its rows decide, such as `INSERT … SELECT` without a required column, is `may-not-apply` too. Rows that break a new key or check are not seen, nor a parent table that is dropped while
  rows point to it, nor `NULL` that is written into a required column (1 made file is missed for that).
- **No parser.** Of the texts with wrong syntax, those that are visibly broken off are `explicit`. Others can pass. Four of the made statements are missed, each for its shape and not for a name: an aggregate in `WHERE`, a query of two columns
  where one value stands, `IN` with a table of several columns, and `RAISE` outside a trigger.
  Not looked for either: `LIKE`, `GLOB`, `MATCH` or `REGEXP` as the name of a column, and a `DEFAULT` that names a column.
- **Explicit and not read**: `CREATE TABLE … AS` from anything but one table and its plain columns, virtual tables, table functions other than `json_each` and `json_tree`, unknown functions, another database than `main`, `ON CONFLICT` with an expression, `REGEXP`, `ORDER BY` or `LIMIT` in a write, an alias without `AS` in a write,
  a name for a join in brackets, and a `UNION` that is ordered by an expression which is not written the same in a result.
- **`ROLLBACK`** undoes the statements before it, and is a gap: what was undone was not checked.
- A write is followed to the triggers it fires, and to those that they fire. A trigger that fires because a key deletes or empties child rows is `probable`, because the key has to be enforced for that. So is a required column that a trigger leaves out,
  because only a row that fires the trigger shows it. A missing table or column in a trigger is `definite`: SQLite refuses the write before it runs.
- Reading each statement that moves rows in a migration costs time: a replay of StudioOS at `2a85ae8` takes about 3 s, and took 0.9 s at `ad68a0c`. On the same machine under
  more load it was 5 to 8 s against 2 to 2.5 s.

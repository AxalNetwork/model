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

SQLite 3.54.1 of `node:sqlite` in Node 22.24.0, 28 December 2026. "Before" is the reader of `ad68a0c`, with the same comparison.

| Set | Compared | Before: agree / wrong / missed / explicit | Now |
| --- | --- | --- | --- |
| Made cases: files | 318 | 274 / 5 / 36 / 3 | 309 / 0 / 0 / 9 |
| Made cases: facts of the schema | 7,783 now | 7,478 / 296 / 203 / 57 | 7,752 / 0 / 0 / 31 |
| Made cases: statements | 493 | 351 / 13 / 126 / 3 | 439 / 0 / 4 / 50 |
| Drawn cases: files | 15,525 | 14,652 / 89 / 784 / 0 | 15,525 / 0 / 0 / 0 |
| Drawn cases: statements | 6,000 | 5,226 / 0 / 695 / 79 | 5,981 / 0 / 0 / 19 |
| StudioOS at `2a85ae8`: files | 915 | 903 / 0 / 0 / 12 | 903 / 0 / 0 / 12 |
| StudioOS at `2a85ae8`: facts of the schema | 110,614 | 110,323 / 291 / 0 / 0 | 110,614 / 0 / 0 / 0 |
| StudioOS at `2a85ae8`: statements | 17,502 | 16,837 / 0 / 665 / 0 | 16,104 / 0 / 0 / 1,398 |

A fact is one table, column, type, default, `NOT NULL`, key, index, trigger or view. The number of facts can differ between the two readers, because each can have a fact
that the other lacks. The reader before had no `unread` answer, so its silence counts as "fits".

- **Made cases**: 171 cases in 25 areas. They were used while the reader was repaired, so this score is not a forecast.
- **Drawn cases**: migrations and statements that a fixed random sequence puts together, in `schema-reference.test.ts`. They found faults that the
  made cases did not have, such as a trigger on a view and a view that reads itself. After the repair, ten sequences gave no disagreement; one of them is the test.
- **StudioOS** at `2a85ae8`: 915 files, 1,474 tables, 17,179 columns, 2,218 foreign keys, 1,968 indexes, 513 triggers. Of 19,279 statements in the Worker, 1,777 are put
  together at run time and cannot be prepared.

StudioOS also corrected the reader once: `NOT LIKE` was read as a column name after a repair, in 8 statements and 3 migrations, and the made cases did not have it.
They do now.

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
  Temporary tables, extensions and `PRAGMA` may be refused there. The order and the stop at the first refused file are those of the runner's files, not an observed run.
- **An empty database.** `ALTER TABLE … ADD COLUMN x NOT NULL` without a default runs on an empty table and is refused on one with a row. The report calls it `may-not-apply`. Rows that break a new key or check are not seen.
- **No parser.** Of the texts with wrong syntax, those that are visibly broken off are `explicit`. Others can pass. Four of the made statements are missed, each for its shape and not for a name: an aggregate in `WHERE`, a query of two columns
  where one value stands, `IN` with a table of several columns, and `RAISE` outside a trigger.
- **Explicit and not read**: `CREATE TABLE … AS`, virtual tables, table functions other than `json_each` and `json_tree`, unknown functions, another database than `main`, and `ON CONFLICT` with an expression.
- A write is followed to the triggers it fires, and to those that they fire. A trigger that fires because a key deletes or empties child rows is `probable`, because the key has to be enforced for that.
- Reading each statement that moves rows in a migration costs time: a replay of StudioOS takes about 4 to 5 s, and took 2 s.

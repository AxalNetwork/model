# Made schemas and statements (#98)

`cases.json` is a list of cases: `id`, `area`, `files` (migration name to text) and `statements`. The file holds no answers. What is
right comes from SQLite when the case runs, so a case cannot agree with a mistake of its author.

All names are invented. To add a case, write its texts and run
`node src/graph/schema/reference-cli.ts cases fixtures/graph/schema-reference/cases.json --detail`. How the answers are compared is in
[`SQLITE_REFERENCE.md`](../../../docs/graph/SQLITE_REFERENCE.md).

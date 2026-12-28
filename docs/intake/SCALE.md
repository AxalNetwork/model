# Limits and size

## Kept answers

An answered question is kept until the index changes. The cache now has a limit, given when the store is opened:

```ts
new EvidenceStore(path, { answers: { entries: 2_000, bytes: 16 * 1024 * 1024, largest: 256 * 1024 } }) // these are the defaults
```

- `entries` and `bytes` hold after every write. `bytes` counts the answers as UTF-8.
- An answer above `largest` is never kept, and pushes nothing out.
- The answer written longest ago goes first. A new answer to an old question counts as new. Reading does not change the order, so reading never writes.
- With `entries` or `bytes` at 0 nothing is kept. A smaller limit takes effect when the file is next opened.
- If another process is writing, the answer is given and not kept.
- Rights, reader and index version are checked as before. An answer leaves together with its links to rights, or neither does.

Totals are kept by two triggers, so a write reads two totals and does not count the table.

### Measured

10,000 different questions that all have an answer, then 250 recent ones four times each. 20 invented documents, Node 22, 4 cores at 2.1 GHz.

| | Before | With the limit |
|---|---|---|
| Kept answers | 10,000 | 2,000 |
| Kept bytes | 7,690,628 | 1,544,064 |
| Largest answer | 789 bytes | 789 bytes |
| File before and after | 0.13 to 13.09 MB | 0.14 to 3.14 MB |
| Largest rollback journal seen, looked at every 200 writes | 25 kB | 83 kB |
| Repeated recent questions found | 1,000 of 1,000 | 1,000 of 1,000 |
| New question, p50 and p95 | 6.23 and 7.69 ms | 6.49 and 7.91 ms |
| Repeated question, p50 and p95 | 0.25 and 0.34 ms | 0.33 and 0.41 ms |

- The file has no write-ahead log. It uses SQLite's rollback journal, which is deleted after every write.
- The limits are about contents. The file also holds keys, links and free pages, and does not shrink when answers go. `purge` shrinks it.
- Questions that come back after more than 2,000 others are worked out again. All 10,000 asked in the same order twice would find none.

### Older files, and going back

An older file is taken over when it is first opened for writing. Its kept answers are dropped, and evidence, rights and vectors stay.
A read-only store changes nothing. The version before this one still works on the file: it ignores the two new tables, and the next start of this
version drops the answers it kept. Do not let both versions write at the same time, because the older one keeps no limit.

To go back, revert the change. To clean up as well, with no process running: `DROP TRIGGER answer_in; DROP TRIGGER answer_out; DROP TABLE answer_order;
DROP TABLE answer_total;`. No evidence and no decision is in them.

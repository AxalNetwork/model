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
- An answer is asked again once any approval in the index has begun or ended since. Before 28 December 2026 an approval that began by the clock alone was not noticed, and a
  kept answer could hide the source that contradicts it. An index with many end dates therefore uses kept answers less often.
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

## Search

A search used to keep one map entry for every matching passage and every vector, sort all of them, and then cut. Now it keeps the best
`max(5 × limit, 50)` in a heap, one number for each passage, and copies each vector into the same buffer. Order and scores are the same.
The old method stays in the tests as [the reference](../../src/retrieval/test/exact.ts).

```bash
node src/retrieval/test/scale.ts 10000     # 1000, 10000 or 100000 passages; the last takes about a minute and 210 MB on disk, and removes it again
node src/retrieval/test/scale.ts 100000 --store <another checkout>/src/retrieval/store.ts
```

Invented passages with a few very common words, one in ten a copy of another so that scores tie, a third in a project the reader may not see,
vectors of 256 numbers. Node 22, 4 cores at 2.1 GHz, 16 GB. The digest of all results is equal before and after at each size.

| Passages | Vectors read | Search | First, ms | p50, ms | p95, ms | Peak memory added, MB |
|---|---|---|---|---|---|---|
| 1,000 | 667 | words, before → now | 11 → 8 | 6 → 5 | 12 → 9 | not measured |
| 10,000 | 6,660 | words | 38 → 41 | 26 → 24 | 41 → 40 | 115 → 89 |
| 10,000 | 6,660 | words and vectors | 77 → 56 | 59 → 52 | 80 → 68 | 120 → 88 |
| 100,000 | 66,660 | words | 434 → 284 | 285 → 210 | 445 → 437 | 401 → **107** |
| 100,000 | 66,660 | words and vectors | 918 → 545 | 779 → 504 | 963 → 673 | 404 → **129** |

- **The proposed target is met at 100,000 passages:** 73% and 68% less peak memory, where 30% was asked for, with p95 2% and 30% lower.
- At 10,000 passages the saving is 23% and 27%. Those rows are the middle of five runs of each version, taken in turn. The others are one run each,
  so differences of a few per cent there mean nothing.
- Peak memory is the highest resident size less the size just before the first search, over 24 to 60 searches. It includes garbage not yet collected.
- The file is 0.8 MB for each 1,000 passages, and 1.3 MB more with these vectors.

The whole `find`, with the default order and with the [second look](RETRIEVAL.md#a-second-look-at-the-first-passages), on the same index (Node 22, 4 cores at 2.3 GHz, one run each):

| Passages | Order | p50, ms | p95, ms | Peak memory added, MB | Asked for by one search, MB |
|---|---|---|---|---|---|
| 10,000 | default | 34 | 42 | 91 | 28 |
| 10,000 | second look | 39 | 49 | 96 | 32 |
| 100,000 | default | 198 | 248 | 107 | 112 |
| 100,000 | second look | 199 | 259 | 99 | 115 |

The second look reads 20 passages whatever the size, so its cost does not grow with the index. These invented passages are short. On the invented studios, with
real sentences, it takes about three times as long as the default: p95 24 ms against 9 ms.

**Limits.** Every search still reads every vector the reader may see and every row of a common word, so time grows with the index: about half a second at
100,000 passages. That is slow for a benchmark and bearable for one person. An approximate index is not justified yet: it could miss
passages, and nothing here shows that half a second matters.

A stored vector of another length, or one that is not made of numbers, stops the search with an error. `stop` is asked every 256 rows and ends a search;
`ask` does not use it yet. No derived state outlives a search except which source each passage belongs to and its length, and that is
rebuilt when the index changes.

To go back, revert the change. The file is the same.

## Among thousands of near copies

The corpus above has invented words and 50 rights keys, so it hid two things. `crowd.ts` puts a published set of venture documents among copies of the
other sets, with other names and amounts in each copy, and every document has its own approvals as real ones do.

```bash
node src/retrieval/test/crowd.ts 10000 d     # passages, set a to d, and optionally linked, stated, spread or reranked
```

**Time.** The approvals of a source were found by reading all approvals, once for each source. An index on `decision(rights_key)` ends that. It is added
when a file is opened for writing; a read-only store works without it, slowly. 10,190 passages, 19 questions of set d, one process: `ask` took p50 1,780 ms
and p95 2,148 ms before, and 232 and 529 ms after, with the same outcome for every question. To go back: `DROP INDEX decision_key`.
At 101,648 passages one question still takes p50 2,164 ms and p95 3,025 ms, nearly all of it reading the approvals of about 35,000 documents for every search. The table
above, with its 50 rights keys, does not show that. The process held 985 MB at its peak, which includes making the invented documents.
Since then the two statements that are asked for each source are prepared once: at about 30,000 passages p50 goes from 610 and 660 ms to 489 and 490 ms in two pairs of runs.
100,000 was not timed again.

**Quality.** Default order, sets A to D, 270 questions with an answer and 150 without:

| | Alone (41 to 269 passages) | Among about 10,000 |
|---|---|---|
| Right passage first | 153 of 270 | 140 |
| In the first 5 | 221 | 175 |
| In the first 20 | 251 | 176 |
| Right answers | 98 | 80 |
| Answers that are wrong | 16 | 26 |
| Right refusals, of 150 | 136 | 130 |

Set D among 101,648 passages: right answers 22 of 70 (alone 28), wrong 10 (alone 4), first 35 (alone 40), in the first 20 41 (alone 65).

The two optional orders answer more among 10,000, and are wrong more often. This is why they stay off:

| Among about 10,000 | default | `stated` | `reranked` |
|---|---|---|---|
| Right answers, alone → crowd | 98 → 80 | 122 → 103 | 113 → 103 |
| Wrong answers, alone → crowd | 16 → 26 | 13 → 37 | 17 → 33 |
| Right refusals, alone → crowd | 136 → 130 | 139 → 128 | 137 → 131 |

So the figures measured on small archives are too good for a large one, and an answer from a crowded archive is wrong more often. The passage is mostly lost
before ranking can help: 75 of 270 are no longer in the first 20, where up to 200 copies of one sentence take the places. A real archive has recurring reports, though hardly this
many copies of each, so this is a hard case and not a forecast. The questions are published, and the rules were made while looking at them.

### A few of each form

In the crowd the first 600 passages of a lost question came from about 25 documents, each with up to 50 copies, and only 150 are ranked. `STRATEGIES.spread` is `stated`
with one step before the ranking: it reads 1,500 passages and keeps the best three of those that differ in names, amounts and dates only
([copies.ts](../../src/retrieval/copies.ts)). It works among documents, not among code. A report that the question names fits best and stays.

| Sets A to D | default | `stated` | `spread` |
|---|---|---|---|
| Alone: right, wrong, right refusals | 98, 16, 136 | 122, 13, 139 | 122, 13, 139 |
| Among about 10,000: right, wrong, right refusals | 80, 26, 130 | 103, 37, 128 | 100, 21, 131 |
| Among about 10,000: in the first 20, of 270 | 176 | 181 | 216 |

It is the only order that is better than the default in both. **It is still off.** The rule was made after looking at this crowd, whose copies differ in exactly what the rule
ignores, and the questions are spent. On E and F it equals `stated`. It should be measured once on unseen questions among real recurring reports before it becomes the default.
The step alone, without `stated`, finds the passage as often and gives no more right answers (77). It takes about 1.4 times as long as `stated`.

### Scoped preparation and wide-file selection

Vector preparation now reads at most 64 candidate chunks per page and reuses vectors for unchanged chunks of the same model identity. A comparison passes its reader, purpose and metadata filters before each batch and checks them again before keeping any vector. The privileged archive-preparation benchmark uses invented texts and an offline seeded adapter.

```sh
node --disable-warning=ExperimentalWarning src/retrieval/test/scale.ts 100000 --index-embeddings --store "$BASELINE/src/retrieval/store.ts"
node --disable-warning=ExperimentalWarning src/retrieval/test/scale.ts 100000 --index-embeddings
node --disable-warning=ExperimentalWarning src/retrieval/test/scale.ts 100000 --wide-files --store "$BASELINE/src/retrieval/store.ts"
node --disable-warning=ExperimentalWarning src/retrieval/test/scale.ts 100000 --wide-files --store "$PWD/src/retrieval/store.ts"
```

On Node 22.24.0, AMD EPYC 9V74, five visible CPUs and 33 GiB visible RAM, preparing 100,000 synthetic 256-dimensional vectors added 77.6 MiB peak RSS at `fedf1f2` and 38.0 MiB with paging. Each run made 1,563 calls with at most 64 chunks per call. Cold preparation took 10.30 s and 9.00 s respectively. The second pass prepared zero vectors in each run, taking 40 ms and 49 ms. The resulting indexes were both 210.4 MiB.

The wide-file variant uses five files of 20,000 chunks each and 60,000 vectors in the allowed scope. On this fixture, the bounded heap for matches from leading files kept the same ordered IDs and score digest as the baseline. Lexical allocations per query went from 111.2 MiB to 100.4 MiB. Hybrid allocations went from 77.9 MiB to 72.8 MiB. The sampled additional process peak moved from 93 to 92 MiB for lexical and from 105 to 113 MiB for hybrid. Lexical p95 moved from 699 to 727 ms and hybrid p95 from 1,247 to 965 ms on the shared machine. These single-run timings are workload observations. The preparation saving does not establish a 30% query-RSS saving over current main.

Exact search hashes are compared against the pre-change store. The tests also compare IDs, order and scores against the exhaustive reference, and check dense tie order across reversed imports. The ordinary lexical and hybrid paths retain the original tie policy.

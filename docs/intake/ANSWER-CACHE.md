# Local answer cache retention

A kept answer is eligible only with the same question, reader scope, authorized source digests and rights epoch, withdrawal head, index generation, retrieval settings and lexical policy revision. Code questions also need the exact repository, commit, manifest, graph schema, indexer and graph digest. Those graph fields are checked again before returning a replay. Graphs with incomplete identity still support fresh answers. Requests that configure an embedder, reranker or judge run fresh, including fallback answers, so a change in model approval cannot qualify a replay. The disk cache also expires independently of the clock supplied to evaluate source rights.

Each writable retrieval file defaults to 2,000 entries, 16 MiB of serialized UTF-8 data, 256 KiB per entry and a 24-hour lifetime. Hosts can supply tighter bounds with `new EvidenceStore(path, { answers: ... })`. Zero in an entry, byte, or lifetime limit disables that cache. The store evicts in insertion order, with a persistent SQLite sequence that breaks ties. Reads do not extend expiry. Expired entries and their source links disappear on the next writable opening, write, or explicit `sweepAnswers()`. Use `purge` with the current ledger for evidence withdrawal and SQLite compaction. Opening read-only applies the cache eligibility checks without running a migration.

Writable opening adds a retention table and discards legacy answers without expiry metadata. Rollback uses the prior code and the existing index schema. Clear the answer rows before a rollback if they were written by the newer policy, and leave the evidence and rights tables in place. The cache uses SQLite's DELETE journal. Logical row and byte caps are separate from physical page allocation. Rollback-journal sampling after a commit cannot measure the transient journal during a transaction.

## Reproduce

From the candidate checkout, with a separate checkout of the exact main reference and its regular offline dependencies installed, run either arm under Node 22 or Node 24.

```sh
node --import ./test/support/offline.ts src/retrieval/test/retention-bench.ts "$reference_checkout"
node --import ./test/support/offline.ts src/retrieval/test/retention-bench.ts
node --import ./test/support/offline.ts --test src/retrieval/test/*.test.ts
```

The benchmark uses 10,000 distinct synthetic queries and a 250-query working set replayed four times. It reports cache hits, p50 and p95 latency, SQLite pages and sidecar bytes, and graph reads for cold, warm, rebuilt, mismatched and incompletely identified graphs. It reports aggregate values only.

## Synthetic replay on Node 22.24.0

| Measurement | main at `fedf1f2` | Expiring cache |
| --- | ---: | ---: |
| Distinct successful queries | 10,000 | 10,000 |
| Working set hits | 1,000 / 1,000 | 1,000 / 1,000 |
| Retained entries | 2,000 | 2,000 |
| Serialized bytes | 2,312,000 | 2,312,000 |
| SQLite bytes | 3,846,144 | 4,329,472 |
| Pages at 4,096 bytes | 939 | 1,057 |
| WAL bytes observed | 0 | 0 |
| Cold p50 / p95 | 4.849 / 23.092 ms | 4.831 / 21.423 ms |
| Working set p50 / p95 | 0.354 / 0.935 ms | 0.481 / 2.486 ms |

The measurements are a single replay on a shared cloud host. The extra pages include expiry metadata. A warm graph answer avoided all four graph reads (0.454 ms on main, 0.637 ms with expiry). A rebuilt graph and a graph missing a digest each performed four reads and did not hit the cache. A mismatched commit was refused before any graph query.

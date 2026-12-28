# Speed and memory of the graph (#8)

What a build and a question cost on StudioOS, what was changed, and what was tried and left out. The graph itself did not
change: the indexer is still `extract/12+link/11`.

Measured on 28 December 2026 at `2a85ae8db3306a75749bc232564cf662d1b6e39a` (20,470 files, 1,877,160 edges) and
`f1bd61044f3288f71f9638a695113aa53749cb1c`, on 4 CPUs and 15 GB, Node 22.24.0. "Before" is this repository at `54753e7`. **Other work used the
same machine, with a load of 3 to 13, so the CPU time is the fairer figure.** Runs alternated between before and after.

## Builds

| Build | Runs of each | Wall, before → after | CPU, before → after | Peak memory, before → after |
| --- | --- | --- | --- | --- |
| Nothing changed since the last graph | 3 | 11.5 → 0.2 s | 11.7 → 0.2 s | 1,201 → 214 MB |
| `f1bd610` to `2a85ae8`: 59 files parsed, 62 linked | 3 | 14.7 → 13.4 s | 16.3 → 15.2 s | 1,114 → 1,084 MB |
| All files parsed already, none linked | 3 | 49.5 → 30.5 s | 49.5 → 31.0 s | 1,930 → 1,569 MB |
| From nothing | 2 | 216 and 284 → 263 and 217 s | 261 and 281 → 243 and 256 s | 2,880 and 3,250 → 1,793 and 1,972 MB |

The figures are medians, or both runs where there are only two. They cover `buildGraph` alone, without the manifest and the digests of the published
files. With those, `build` from the command line takes 13.0 → 3.2 s when nothing changed (two runs each). The small step from one commit to the next is not clearly faster: its difference is within the noise. A build from
nothing is mostly the TypeScript parser, which was not touched. Its wall time says nothing here, but it needs over a third less memory.

## Questions

On one open graph, three alternating runs each, the median of the three. 200 changed files or 200 routes, spread evenly over the graph.

| Question | p50, before → after | p95, before → after |
| --- | --- | --- |
| `impactedFiles`, distance 2 | 5.95 → 0.15 ms | 47.8 → 3.6 ms |
| `applicableTests`, distance 3 | 6.6 → 0.4 ms | 89 → 9.6 ms |
| `route` | 56.9 → 3.1 ms | 69.7 → 14.4 ms |
| `callers`, 300 functions | 0.23 → 0.20 ms | 0.42 → 0.33 ms |

The first traversal of a process still takes 2.1 to 2.4 s, because it reads the links between all files. `callers` was not changed.

## What was slow

| Found with `node --cpu-prof` | Repair |
| --- | --- |
| Each inserted value was read back out of JSON. The edges alone took 8 s of CPU | Values are bound, 1,000 rows to a statement: 4.7 s |
| The digest of each file went through the general canonical writer: 11 s | The keys are put in order and the engine writes the JSON once, for the digest and the cache. Text or numbers that canonical JSON would refuse still go to the general writer, which refuses them |
| The facts of each file were a query of their own | 200 files are read at once |
| The edges of all files, and the source text of all parsed files, stayed in memory until the end | A file is written when it is linked, and its text is dropped when it is parsed |
| An unchanged commit was composed and written again | When the manifest, the commit, the repository and the indexer are those of the earlier graph, that graph is copied |
| A traversal asked the database for the status, role and blob of each file it reached, and searched all files for parse errors | These are read once for each open graph |
| A route was compared with all 44,127 mounted routes, three times | Routes are found by their first two literal segments, as the requests of the browser app already were |

## Why the graph is the same

- Before and after give the same digest at both commits: `sha256:cab5bd1c8ef3…` and `sha256:a064c3961745…`.
- Every row of every table was compared as text at both commits, in the order in which each file's edges are stored. A build from nothing and one brought forward from `f1bd610`
  are the same too, and SQLite's integrity check passes.
- 2,461 answers to 16 kinds of question have one digest before and after at `2a85ae8`, and at `f1bd610`.
- [`work.test.ts`](../../src/graph/test/work.test.ts) counts statements and never measures time, so it does not depend on the machine.

What a crash leaves behind did not change for the graph: the file is private until it is published, and it is synced then. The
build cache keeps its full sync. It now takes several transactions where it took one for the links. Each entry names all that it depends on, so a
build that stops half way leaves entries that are still right.

A copied graph is as right as the one it came from. `build` checks the bytes of that one first, and `--full` ignores it.

## Tried and left out

- **A larger SQLite page cache, or no write-ahead log**, while the graph is written: no difference outside the noise.
- **Smaller JSON batches, or `json_extract`**: as slow as before.
- **One prepared statement for all rows** needs 2 s instead of 4.7 s for the edges. The shared `Database` cannot hold a statement, and only `src/shared/sqlite.ts` may
  import `node:sqlite`, so this is for its owner to decide.
- **An index on qualified names** would help `definition('Class.method')`, which reads all symbols (p95 28 ms). It would change every graph file for one form of one question.

## A fault found on the way

A graph with a NUL character in a name, such as an import path written with one, could not be brought forward: SQLite gives such a text back
only up to that character, and the build stopped with a uniqueness error. It is read as bytes now.

## Repeat it

```bash
time node --disable-warning=ExperimentalWarning src/graph/cli.ts build --git-dir DIR --out OUT --commit SHA --offline
node --cpu-prof --cpu-prof-dir=PROFILES src/graph/cli.ts build --git-dir DIR --out OUT --commit SHA --offline --full
```

The first command prints the time of each step. Run it for `f1bd610`, for `2a85ae8`, and once more for `2a85ae8`.

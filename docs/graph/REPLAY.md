# Replay of complete runs (#222)

How good is an order of tests? A replay takes a change of the past, makes the order that could have been made then, and
counts with what the tests really did. Two kinds of label exist, and they are never put together:

| Label | What it says | What it does not say |
| --- | --- | --- |
| `complete-run` | Every test ran on the changed code, and these failed | |
| `co-change` | The author of the change also edited these tests | That one of them failed. A time saved cannot be read from it |

**No real figure exists yet.** No approved complete run of StudioOS is stored, so the report says `NOT_RUN` there.

```bash
node src/graph/cli.ts import-run BUNDLE.json --out DIR > RUN.json                 # one run, checked and bound to a graph
node src/graph/cli.ts replay-runs RUN.json … --git-dir DIR --out DIR [--approved DIGEST …]
node src/graph/cli.ts replay-runs                                                 # NOT_RUN, with the reason
node src/graph/test/run-bundles.ts                                                # the planted runs, as measured below
```

Nothing here asks GitHub, starts a run or writes a file. [`example.json`](../../fixtures/graph/complete-runs/example.json) is a
synthetic bundle.

## From a run to a record

A bundle holds a statement of what ran and the evidence that the GitHub reader (#10) stored before. **The statement proves nothing by itself.**
Each run, attempt and job must be in the evidence with the same values. The result of each test must be there as an
`exit-code` assertion of the release evidence. The record (`axal.complete-run/1`) binds:

- the tested commit, its base, and a digest of the changed paths;
- the graph that the order is made from. It must be of the base or of the tested commit;
- workflow, run, all attempts, matrix, all shards, and the evidence digest of each;
- each test file by leg and path, with its outcome and its whole milliseconds, or null;
- the required tests, a digest of the tests that were listed before the run, and a digest of all of it.

It holds no title, log line, person or address. A name that would need redaction refuses the run, because two redacted
names could become one test.

| Refused | Code |
| --- | --- |
| Queued, cancelled or skipped run, attempt or shard | `RUN_NOT_COMPLETE`, `RUN_SHARD_NOT_COMPLETE` |
| A shard or attempt that is not there, or a job that nobody explains | `RUN_SHARD_MISSING`, `RUN_ATTEMPT_MISSING`, `RUN_SHARD_UNKNOWN` |
| A listed test that did not run, was skipped, or ran in two shards of a leg | `RUN_TEST_MISSING`, `RUN_TEST_NOT_RUN`, `RUN_TEST_DUPLICATE` |
| Two results of one test in one attempt | `RUN_RETRY_CONFLICT` |
| A result without evidence, or against it, or an assertion that was replaced | `RUN_TEST_UNPROVEN`, `RUN_OUTCOME_CONTRADICTORY`, `RUN_EVIDENCE_CONTRADICTORY` |
| An assertion whose id, attempt or outcome does not follow from its job and its values | `RUN_EVIDENCE_INVALID`, `RUN_ATTRIBUTION` |
| Runs of the commit that were not all read | `RUN_EVIDENCE_INCOMPLETE` |
| A run for a pull request, which can test a merge, without a `version-match` assertion of the commit in every shard. For every event, a shard whose own `version-match` is not a pass on the commit | `RUN_SOURCE_UNKNOWN` |
| Another run of the workflow on the commit, in the evidence or among the records. One without approval counts too | `RUN_COMMIT_REPEATED` |
| A file that cannot be read. The other files keep their scores | `RUN_FILE_INVALID` |

**Retries.** A test that failed in every attempt failed. One that failed and then passed on the same code is flaky:
not a pass and not a failure. It is counted apart, and a run with only flaky tests is not clean. A test that fails in one leg
failed, whatever it did in the others.

## No knowledge from later

- The function that makes the orders gets the change, the graph, the list of tests and earlier failures. It gets no outcome and no time.
  The report has a digest of each order. In a test, other outcomes, times and a retry give the same digests.
- History uses only admitted runs of the same repository and workflow. All attempts must have ended before the current run was created.
  A refused run, a late retry and a run on the same commit contribute no history.
- A renamed test is followed through the change that is scored. If an earlier run knew a test by a name that is gone
  by another change, the pair is counted in `history.lost`.

## The report

`axal.test-replay/2` replaces `/1`. A bad row now refuses the score: a doubled id, `reached` outside the order, a time that is
negative, not finite, or of an unknown test, or a total over 2^53 − 1.

- `msToFirst` and `msAll` are **only of the cases with a failure**, as before. `workload.labelled` is new and holds the clean runs too.
  A failure of 10 ms and a clean run of 90 ms give 100 ms of serial work and 10 ms for the failure.
- A missing time makes the total null. `coverage` says how many tests have one, and `msKnown` is the sum of those.
  Shares have three decimals, and only a whole share is printed as 1: 5,690 of 5,691 gives 0.999.
- `observedElapsed` is what the parallel run took. It is never compared with the sums. A shorter wait for the first failure in serial time
  is not a shorter run.
- All arms hold the same tests, labels, times and required tests, or the comparison is refused. **No arm runs less** (`workSaved` is 0).
  Without a list of required tests, all are required. An empty list given to `compareArms` is refused. A run that cannot be scored is in `refused`, with the full suite as the advice.

A recorded run counts only when the caller gives its digest with `--approved`. A file cannot approve itself.
Bundled assertions use the same value and outcome checks as the GitHub artifact reader. A read that reports any coverage gap
cannot establish a complete run.

## Measured

At the commit that adds this page, indexer `extract/12+link/11`, on 28 December 2026.

**Planted runs, label `complete-run`, synthetic.** 13 runs of a small app: 12 planted faults and a harmless change. 20 tests fail. The
outcomes and times are in [`planted.json`](../../fixtures/graph/complete-runs/planted.json), measured once with four other jobs on the machine. The run ids, shards and hours are made up.
Command: `node src/graph/test/run-bundles.ts`. It gives the same bytes each time.

| Order | In the first 5 | In the first 10 | First failure, median place | Not reached by evidence | Until the first failure, 12 runs |
| --- | --- | --- | --- | --- | --- |
| By path | 0.45 | 1 | 5 | 20 | 8.77 s |
| `recommendTests` | 0.90 | 1 | 1 | 2 | 3.02 s |
| `rankTests` | 0.95 | 1 | 1 | 1 | 1.85 s |
| `rankTests` with earlier failures | 0.95 | 1 | 1 | 1 | 1.85 s |

The order by path claims no evidence, so all 20 are "not reached". Each run has only 11 tests, so the first 10 say almost nothing. Earlier failures did not help here.

| Serial time, the same in all four orders | |
| --- | --- |
| All 13 labelled runs, 143 tests, 100% with a time | 18.93 s |
| Of these, the 12 runs with a failure | 17.52 s |

**StudioOS, label `co-change`.** The five commits of the stored history are not in the pinned source that was allowed here, so **that
replay was not run**, and its figures in the [README](README.md) are the former ones. One change could be replayed: `f1bd610` to `2a85ae8`, 62 files, with the graph of
`f1bd610`. The label is five edited tests. One change is an example and no rate.

| Order | In the first 5 | In the first 10 | First edited test | Not reached | Reached of 5,691 |
| --- | --- | --- | --- | --- | --- |
| By path | 0 | 0 | 1,460 | 5 | 0 |
| `recommendTests` | 0 | 0 | 98 | 0 | 4,896 |
| `rankTests` | 0.6 | 0.6 | 2 | 0 | 4,939 |

No time is known (coverage 0), so its workload is unknown. Two runs gave the same report. Each took about 30 s and 0.9 GB.

**Complete runs of StudioOS: `NOT_RUN`**, `NO_APPROVED_COMPLETE_HISTORY`.

## Limits

- A test is a file. Names inside a file are not compared.
- One evidence artifact holds at most 2,000 lines and 256 KB, so a suite as large as that of StudioOS needs more than one, or
  a larger limit in the reader of #10. No workflow writes such an artifact today.
- The statement says which jobs run no test, and which tests are required. No evidence proves either.
- A workflow that runs for a pull request and a push, or for a merge group and a push, can run twice on one commit. Such a commit is refused.
- The reader of #10 replaces personal data in the subject of an assertion, and then its id no longer follows. A run with such an assertion is refused.
- A run with one skipped test file is refused. That is strict, and it can leave few usable runs.
- The base comes from the statement. The replay compares the changed paths with Git, so a wrong base is seen when the paths differ.

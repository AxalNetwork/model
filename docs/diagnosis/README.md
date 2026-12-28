# CI and release diagnosis (#20)

`src/diagnosis/` reads evidence about one commit and returns ranked causes, or says the evidence is not enough. It is
a set of written rules, with no model and no network. The types are in
[`contract.ts`](../../src/diagnosis/contract.ts); call `diagnose(input)` from `src/diagnosis/index.ts`.

## What it guarantees

- **Only this commit counts.** Records of another commit or repository are dropped and listed in `rejectedEvidence`.
  A green run on another commit never qualifies this one.
- **A read that failed is a gap, not a pass.** If a gap could change the answer, the result is `inconclusive` and
  `missingReceipts` names the record to read.
- **`nothing-failed` needs every record to end well.** A failed, cancelled or unfinished run, job or check rules it out, and
  a failure that no job explains gives `inconclusive`.
- **Required checks are listed one by one** under `required`: `satisfied`, `failed`, `cancelled`, `queued`, `running`, `skipped`, `missing`, `wrong-app`,
  `contradictory` or `unavailable`. `nothing-failed` needs all of them `satisfied`, from the app that the rule names.
- **Red main needs the base.** The same failure must be on the base commit that the change was tested against, and must not have passed
  there on another attempt.
- **Waiting is not failing.** Queue time and run time are reported apart. A hosted job counts as short of runners after
  10 minutes, a self-hosted one after 90.
- **Release stages stay apart:** admitted, migrated, published, version matches, healthy. Each is `yes`, `no` or `unknown`.
- **The next step is always a read.** It never suggests a re-run, merge or deploy.

`confidence` is not calibrated. Use the order of the causes, not the number.

## Accuracy

Six sets of synthetic cases were each written by a model sub-session that did not see the rules, then frozen in
Git before the first score. The issue asks for the right top cause in at least 90% of answerable cases, and an
inconclusive result in every case with missing evidence.

| Set | Rules at first run | Right top cause | Missing evidence, inconclusive | Saved output |
| --- | --- | --- | --- | --- |
| `blind`, 40 cases | `rules/1` | 30 of 30 | 8 of 10 | [first run](blind-1-first-run.txt) |
| `blind-2`, 40 cases | `rules/2` | 19 of 20 | 17 of 20 | [first run](blind-2-first-run.txt) |
| `blind-3`, 40 cases | `rules/3` | 20 of 20 | 18 of 20 | [first run](blind-3-first-run.txt) |
| `blind-4`, 40 cases | `rules/6` | 19 of 20 | 16 of 20 | [first run](blind-4-first-run.txt) |
| `blind-5`, 40 cases, made by Session 06 | `rules/7` | 20 of 20 | 14 of 20 | [first run](blind-5-first-run.txt) |
| `blind-6`, 40 cases, made by Session 06 to be harder | `rules/8` | 11 of 12 | 20 of 28 | [first run](blind-6-first-run.txt) |

**The accuracy target of 90% was met in every first run. The target for missing evidence was not met in any of them.** Each
time, two to eight cases got a firm answer that the evidence did not support.

**The output is advice for a person. It must not start any action by itself**, such as a repeat of a job, a revert or a merge.

The rules were changed after each run. The present `rules/10` gets all 240 cases right, but the sets are no longer
blind, so that shows only that the known faults are fixed. `blind-5` is the set
the issue asks for, made by Session 06. Its cases came without labels, the [40 predictions](blind-5-predictions.json) were committed, and only then
were the labels published. Without the 8 cases its second labeller called arguable, the score is 20 of 20 and 9 of 12.

`blind-6` was made the same way, after `rules/8` was in Git, and its scoring was fixed before the [predictions](blind-6-predictions.json). Without the
9 cases that were arguable or labelled differently, the score is 11 of 12 and 16 of 19. It was built to be harder, so it does not show that `rules/8` is worse than `rules/7`.

Two limits of the `blind-5` run: the commit that holds `rules/7` is dated three minutes after the commit that holds the cases, so Git does not prove
that the rules were finished before the cases could be read; that rests on the author's statement. And no person has reviewed the labels.

The sets also missed real faults. A peer check of `rules/4` by another session of the same account found six wrong
answers that none of the 120 cases covered: four false `nothing-failed`, a flaky base called red main, and an ignored gap. They are
fixed in `rules/5` and kept as tests in [`peer.test.ts`](../../src/diagnosis/test/peer.test.ts).

`rules/6` came from removing evidence. With the error lines, the steps or the run taken away, `rules/5` moved some of
the 120 cases to another cause and stayed sure of it. Now the name of a failed step or job alone gives `inconclusive`, with the unread
record named. The one exception is a pull request whose type check fails and whose base commit passed the same job; it gets 0.65 and still names the
missing error. [`peer.test.ts`](../../src/diagnosis/test/peer.test.ts) removes evidence from all 240 cases on every run.

`rules/10` closes four ways to a false `nothing-failed`, all reproduced on `rules/9`: a required check that another app reported, a branch rule nobody evaluated, a job whose
run belongs to another commit, and a commit on which everything was skipped. If one record was read twice, the newer reading counts, and two of one time that disagree prove nothing.
[`attribution.test.ts`](../../src/diagnosis/test/attribution.test.ts) also checks properties that need no label on all 240 cases: evidence of another commit never
changes the answer, and a required check that is absent, cancelled or queued always rules out `nothing-failed`. **`rules/10` has no blind score either.**

`rules/9` fixes the nine misses of `blind-6`. An error counts only if its step failed, an earlier attempt does not explain a newer failure, records dated after
the read are rejected, a retry that skipped the failed test is no second result, and a job that ran out of its whole time names no cause. An open issue with
the same error leaves the owner open when the base was not read. **It got no blind score, and no more sets of this kind are planned:** they would
mostly tune the rules to their author's style. The open need is failures from real history, graded by a person.

`rules/8` fixes the six misses of `blind-5` as four general rules: records of one job or run that disagree prove nothing, a cancelled or unstarted run does
not make a security check "missing", only a test that runs out of time is a failed test, and an unread failure on the base leaves the cause open.
Its first blind run is `blind-6`.

`rules/7` fixes the five misses of `blind-4` and four faults that a second reader reproduced: an exit code counted as an error message,
a compiler error stayed firm although a second attempt passed, a failed probe was believed before the publish step was read, and a job of the
same name in another workflow counted as the base result. It also corrects a pattern that took the test runner `vitest` for a build.

If a record is missing and the input also says the read was complete, the diagnosis cannot notice. Whoever builds the input must report gaps.

Limits of this evidence:

- The authors were given the definitions of the causes, so agreement with the labels is easier than on real failures.
- No person has checked the labels. The authors called 3 cases of the first set, 10 of the second, 5 of the third and 10 of the fourth debatable. The second labeller of the fifth called 8 arguable, and of the sixth 9.
- Nothing was scored on real StudioOS failures, because this session has no GitHub access to that repository.

```bash
node --disable-warning=ExperimentalWarning src/diagnosis/evaluate.ts --cases fixtures/diagnosis/blind-6 --misses
```

The output also holds the confusion matrix, and queue and run minutes apart.

## From stored records to an answer

- `collectDiagnosis` builds the input of `diagnose` from the records that the [GitHub reader](../github-read/README.md) stored for one commit. What was not read, or
  was read too long ago (15 minutes), becomes a gap. It never becomes a pass.
- `investigateRelease` takes the diagnosis of a failed release and the releases before it. It names the first stage that did not succeed, the last release that is known to be good, and
  the commits in between. Commits that touch the failed stage come first, then those whose files were not read. **A suspect is a commit to read, not a cause.**
  If the history or the list of commits has a hole, it says so, and names no "last good" release beyond it.

Both are tested on synthetic records only. StudioOS's checks and runs have not been read.

## Why a commit broke: diagnosis records

`diagnose` says what kind of failure it is. `recordDiagnosis` goes on from there, and says which change did it and how that is known. It needs the graph of the failed commit and of its base.

```ts
const signatures = readSignatures(output, { jobId, step, root });
const record = await recordDiagnosis({ input, head, base, changes, schema, release, migrations });
```

| Part | Holds |
| --- | --- |
| `symptoms` | Where a tool noticed something: error number, file, line, and whether the base has it too |
| `causes` | The mechanism, the changed files, the evidence with source lines, and what would show that it is wrong |
| `ruledOut` | Changed files that cannot have done it, each with the reason |
| `affected`, `fixes`, `tests` | Files that the cause touches, candidate fixes with their risk, and the tests to run first. The scope is always the full suite |
| `uncertainty`, `unexplained` | What was not read, and symptoms without a cause |
| `inputs`, `digest` | What is needed to make the same record again |

**A symptom is not a cause.** An error in `report.ts` often comes from another file. A cause is `supported` in two cases only:

1. The source of both commits shows the mechanism. For example, the base exported a name, this commit does not, and code still asks for it.
2. The base does not have the failure, and only one changed file can reach it and change what runs. A file that compiles to the same code, or declares the same types, is ruled out. An import that is not known on the way keeps the cause open.

Everything else is `possible`, in the order worth trying. Fixes are text for a person. Nothing is run, changed or started.

It covers names, modules and packages that are gone, type errors, failed tests, builds, edited, late or doubled migrations, queries for a column that is gone, lockfiles left behind, new major versions, and releases.
`readSignatures` reads `tsc`, `node --test`, esbuild, npm and pytest. It keeps codes, paths of the repository and names of columns, and drops the text.

### Accuracy

A session that did not see the rules wrote 30 broken commits, each with innocent changes beside the fault. It proved every label by running: with the faulty files undone the commit
passes, and with the innocent ones undone it still fails. The [rules were in Git](plants-1-first-run.txt) before the cases were read.

| | First run | After fixes, no longer blind |
| --- | --- | --- |
| The first cause listed is right | **18 of 30** | 22 of 30 |
| Every faulty file is named by some cause | 28 of 30 | 30 of 30 |
| Records with a `supported` cause | 16 | 18 |
| `supported`, but the file is innocent | **0** | 0 |
| A faulty file was ruled out | 1 | 0 |

- **So `supported` can be relied on in this set, and the order of the `possible` ones cannot.** Several changed files often run in one failing test, and only running it with each of them undone can tell.
- The set is small and synthetic: 30 commits on five apps of 14 files. Both sides are models of one account, and no person has checked it. It has no real StudioOS failure.
- For a new test with a wrong expectation, the label is the test. A person could also say that the code is missing something.

```bash
node --disable-warning=ExperimentalWarning src/diagnosis/test/score-plants.ts src/diagnosis/test/plants/plants-1.json --misses
```

## Which of several causes: paired histories

[CAUSES.md](CAUSES.md) explains `explainFailure`, which weighs causes with the same symptom against each other, and its scores (#136).

## To make a held-out set

1. Commit the rules and note `CLASSIFIER_VERSION`.
2. The author of the cases is not the author of the rules and has not read them. Best are real failures, reduced to the fields of `cases.ts`, with no log text, names or addresses.
3. Record for each case where it comes from, and what evidence was missing. At least a third should lack what is needed to decide. A second person labels them alone, and disagreements are marked, not settled.
4. Commit the cases without labels, then the predictions, and only then the labels.
5. Report the first run unchanged: right top causes, missing evidence that stayed inconclusive, and the same without the disputed cases. After a change, the set is regression only.

## Review needed

1. A person who knows StudioOS CI should check the labels, starting with the debatable cases: b16, b20, b25, c01, c02,
   c08, c11, c16, c23, c36, c38, c39, c40, d16, d30, d34, d38 and d39.
2. A person other than the author of the rules should write a fourth set, best of all from real, sanitized failures.

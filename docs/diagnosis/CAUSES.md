# Which cause explains a failure (#136)

`diagnose` names the kind of failure from its symptom. Two failures with the same symptom can have different causes, so
`explainFailure` weighs the causes against each other. It reads records only. It starts nothing and changes nothing.

```ts
const answer = explainFailure({ failed, asOf, observations: [...observationsOf(input, failed), ...others] });
```

`failed` is one attempt of one run on one commit. The answer holds:

| Field | Holds |
| --- | --- |
| `verdict`, `cause` | `supported` with one cause, or `open` with none |
| `alternatives` | Each cause that was considered: `supported`, `possible` or `ruled-out`, with the records for it and against it, and those that are missing |
| `next` | The one record to read next: the one that parts the most causes. Reading it changes nothing |
| `coincidences` | What happened near in time, and why that is no cause |
| `conflicts` | Records that say opposite things. Neither is used |
| `notUsed` | Records of another commit, run or attempt, from after the question, or unfinished |

## What each cause needs

| Cause | It is supported when all of this is seen | It is ruled out by |
| --- | --- | --- |
| `source-defect` | This commit was on disk, the base passes, the failure is steady, the source changed, and packages and settings did not or make no difference. Or: the check passes with only this change taken out | The base fails in the same way, a pass on this commit, or the same failure without the change |
| `inherited-failure` | The base fails in the same way | The base passes |
| `dependency-incompatibility` | Only the packages changed and the failure is steady. Or: it passes with only the old packages | The same packages, or the same failure with the old ones |
| `configuration-regression` | The same with settings | The same settings, or the same failure with the old ones |
| `other-deployment` | It passes after only that deployment was taken back | It came after the failure, the check does not depend on it, or the failure stays without it |
| `infrastructure` | No runner took the job. Or: the runner was lost. Or: the machine or a service failed, and an unrelated change fails too, a later attempt passes, or an outage of that service is on record | An exact message about the source, or a repeated failure while an unrelated change passes |
| `unstable-check` | The same commit passes later, and no machine or service explains it | An unrelated change fails in the same way |
| `stale-checkout` | Another commit was on disk | This commit was on disk |
| `migration-drift` | This commit was on disk, and the database has a migration that its files do not have | The database matches, or is only behind |
| `release-step` | The build came out, and the release was refused | There is no build, or it passes with something put back |

- **Time is no proof.** A deployment five minutes earlier is a coincidence until a run without it passes. While one that a running
  service may depend on is not ruled out, the changed setting is not called the cause either.
- **Steady** means that the tool says the same each time, as a compiler does, or that another run failed in the same way and none passed.
- **`supported` means that these records show it.** A wrong record gives a wrong answer. The records are not checked again here.

## Scores

Two model sub-sessions each wrote 30 pairs. In a pair the two histories differ in one record. They had the list of record types and
causes, and had not seen the rules or each other's pairs. Each set was in Git before its first score.

| | Sides right, of 60 | Pairs right on both sides, of 30 | Named a cause | Of those right | p95 |
| --- | --- | --- | --- | --- | --- |
| Set 1, `diagnose` | 21 | 5 | 48 | 15 | 0.6 ms |
| **Set 1, first run of `causal/1`** | **44** | **16** | 25 | 22 | 0.9 ms |
| Set 1 with `causal/3`, tuned on it | 59 | 29 | 36 | 36 | 1.0 ms |
| Set 2, `diagnose` | 24 | 5 | 45 | 15 | 0.3 ms |
| **Set 2, first run of `causal/2`** | **53** | **23** | 29 | 28 | 1.2 ms |
| Set 2 with `causal/3`, tuned on it | 58 | 28 | 32 | 32 | 1.2 ms |

**Only the two bold rows are blind.** Their output is saved unchanged: [set 1](pairs-1-first-run.txt), [set 2](pairs-2-first-run.txt). There is no blind score for `causal/3`.

- **The comparison favours the new rules.** `diagnose` has no field for the checkout, the settings, a run with one part put back or an unrelated run, so it cannot see many of the
  deciding records. It still names a cause then, and that is the fault measured here. It is unchanged, and its own answers have not become better.
- **New errors.** Three causes were wrong in the first run of set 1: a check that passed before the failure was called unstable (both sides of one pair), and a refused release
  was blamed although it passed with the old settings. In set 2 it was a list of migrations read after a later release. All are fixed.
- **What it costs.** The first runs left 13 and 6 sides open that the author held for shown. That is the price of asking for proof.
- **Disagreements that stay.** Three sides, one of set 1 and two of set 2. Twice an author accepts a related deployment just before the failure as the cause when nothing else changed; here it needs
  a run without it. Once an author calls a check unstable after a timeout and a later pass; here that can also be a slow machine. The authors marked 4 pairs of each set as open to argument.
- Both sides are models of one account. **No person has checked the labels, and no history is from a real failure.**

```bash
node --disable-warning=ExperimentalWarning src/diagnosis/test/score-pairs.ts src/diagnosis/test/plants/pairs-2.json --misses
```

The tests also take away each record in turn, reverse the order, repeat every record and add records of other commits, attempts and times. No answer turns into another cause.

## Private labels from real failures

The sets above are public and count as regression from now on. A real measure needs labels that nobody here can read:

1. A person who runs releases picks finished incidents by a rule fixed beforehand, such as every third one of a quarter. They record kinds, times and commits, and no log text, names or addresses.
2. Two people label them alone, from the final cause that was proven at the time. They mark what they disagree on. Nobody settles it afterwards.
3. Histories of one incident, one module in one week, or one change stay together. They are never split between tuning and measuring.
4. At least a third should lack the deciding record, and the right answer is then `open`.
5. The labels stay outside of Git. This repository gets the digest of the file before the run, then the counts of the table above for each family, and the disagreements as a number.
6. After a rule changes with the results in view, the set is spent.

From `causal/4`, counterfactual evidence must name a different attempt and finish strictly after the original failure. The failed attempt itself cannot serve as a comparison on the same commit, its base or an unrelated change.

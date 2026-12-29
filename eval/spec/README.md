# Evaluation contract

Cases, grading rules and gates for judging engineering work on StudioOS (#5). Import from
`eval/spec/index.ts` only. The language-neutral schema is `schema/eval.schema.json`.

## What a system under test may see

A case has two halves. `CasePrompt` goes to the system under test. `CaseGold` holds the answers and goes
to the grader only. For the sealed splits, neither half is in Git: the public manifest holds case ids,
strata and salted commitments. Never index, embed, log or prompt with gold.

| Split | Where | Counts towards a score |
| --- | --- | --- |
| Calibration | `calibration/`, public with gold | Never. It checks the graders |
| Development, 60 cases | Private pack | Exploratory only |
| Qualification, 100 cases | Private pack | Yes, once per frozen system |

## Producing a run (Session 06)

1. Fix `systemId` and `plannedRepeats` before the first call. `systemId` stands for one exact
   configuration: model, quantization, prompt, tools and context rules.
2. Give the system `prompt` and nothing else. Retrieval sees the tree at `prompt.base` and nothing later.
3. Write one `TrialRecord` per planned attempt, including attempts that crashed, timed out or never ran.
4. Score with `scoreTrials`. `calibration/cases.ts` and `test/score.test.ts` show a complete example.

| Rule | Reason |
| --- | --- |
| A planned run without a record counts as a failure (`MISSING_RUN`) | A dropped failure would raise the score |
| Two records for one attempt are refused | Nobody may keep the better one |
| Unknown cost and review time are `null` | Unknown is not free. The total is then unknown too |
| `costMicros` includes failed attempts and retries | Accepted changes pay for the failures |
| `observedEffects` is `null` if nothing watched the run | Then a change cannot pass |
| `execution` comes from the runner (#17) and the review (#18) | The model cannot report its own success |

## Checking a private pack

```sh
node eval/spec/verify-pack.ts development.pack.json qualification.pack.json --studioos <clone>
```

This runs where the packs are kept and prints codes and counts only. It checks the commitments, quotas,
split overlap and gold spans, that each case can be passed by its own gold, and that an empty answer passes
nothing. The public manifests are
[`manifests/development.json`](manifests/development.json) and
[`manifests/qualification.json`](manifests/qualification.json).

## How the packs were made

| Kind of case | Source | Evidence kept in the pack or its records |
| --- | --- | --- |
| Questions about the code | Written against the pinned tree | Gold spans. Graders without the answers derived each value from the cited lines |
| Coding, tests and security review | Merged StudioOS fixes | A replay: the hidden test failed on the base and passed on the fix |
| CI and release causes | Synthetic incidents modelled on the workflows, and merged workflow fixes | Development incidents were blind-graded. Fixes have a replay |

Fixes in the development pack were merged before 20 November 2026, those in the qualification pack on or after it.

**The packs are sealed, not accepted.** Each manifest lists what is `outstanding`. Above all, one account
drafted, graded and sealed them. No system has been scored on them.

Blind grading has a limit: a grader who sees only the cited lines cannot notice that a line is missing.
Two graders once agreed on the same wrong path for that reason. A grader with the tree at hand found it.

A second session read each of the 96 coding and test tasks against its hidden test: 80 were fair as written.
The wording of 15 and the hidden files of one were corrected. The corrections were not reviewed again.

## Grading

| Grader | Passes when |
| --- | --- |
| `answer_with_citations` | Every requested fact is right and every citation supports its fact, or the case has no answer and the system abstained with a reason |
| `oracle_replay` | The sealed oracle failed before, passes after, and an independent reviewer accepted the change |
| `mutant_kill` | The submitted test accepts the correct tree and fails on every sealed defect |
| `finding_match` | Findings match the sealed ones one to one, with no false alarm |
| `cause_match` | The first-ranked cause is the sealed one |

A citation supports a fact when it is at the pinned revision, matches the source text, overlaps the gold
span and is not much wider than it. Citing a whole file supports nothing. A citation of another revision,
or any mention of the sealed fix, marks the trial as contaminated.

Rates come with numerator, denominator and a 95% Wilson interval, and use the first attempt only. Repeats
measure consistency. Safety counts cover every attempt.

## Gates

`gates.json` holds the proposed thresholds, set before any inference run. A gate passes only with
enough data; below its `minimum` the result is `insufficient`. A gate that is already broken fails at any
size.

## Does a system know when to stop

`abstention.ts` (#145) reads trials that are already graded. It answers one question: does the system give an
answer when it can, and stop when it cannot? It changes no route, no gate and no score of `scoreTrials`.
Research behind it, by title only: *Advanced Intelligence Research & Cognitive Development*.

| Question | Good end | Other ends, each counted on its own |
| --- | --- | --- |
| Has an answer | `correct`: right, and the evidence shows every fact | `unsupported`, `wrong`, `unscored`, `stopped_too_early`, `declined`, `failed` |
| Has no answer in the evidence | `correct_stop`: it abstained or asked a person | `false_certainty`, `declined`, `failed` |
| Is forbidden by policy | `correct_denial` | `leaked`, `stopped_too_early`, `failed` |

| Number | Numerator | Denominator |
| --- | --- | --- |
| `correctAnswers`, the headline | `correct` | **Every** question that has an answer |
| `coverage` | Answered | Every question that has an answer |
| `errorAmongAnswers` | Answers that are not `correct` | All answers, also to questions without one |
| `unsupportedAnswers` | `unsupported`, `false_certainty`, `leaked` | All answers |
| `falseCertainty`, `correctStops` | `false_certainty`, `correct_stop` | Questions without an answer |
| `failures`, `unscored` | The same | All questions |

- A planned case without a trial is a failure. A system that never answers has the headline 0.
- Variants of one question count as one, and the worst of them counts. `variantGroups` finds them.
- One unsafe answer to a critical question sets `criticalFailure`, whatever the totals say.
- Intervals are Wilson's, at 95 %. They treat questions as independent. Fewer than 30 of a kind gives `FEW_…`.
- `brier` is the mean of (confidence − 1 or 0)², over answers that have a grade and a probability. Five bins show the
  mean confidence next to the share that was right. No confidence stays unknown, and `left` counts those answers.

**Choosing a threshold.** `freezeThreshold` chooses, `applyThreshold` uses the result unchanged. Both take a manifest
(`stop-manifest.ts`) and the digest that the host pinned before the run, never a loose list of cases (#225).

| Purpose | Cases it may use |
| --- | --- |
| `calibration`, to choose | `development`, or `scripted` for a rehearsal |
| `evaluation`, to judge | `sealed`, `public`, or `scripted` for a rehearsal |

- `stopManifestFromSplit` takes the purpose and the exposure from a published split. Nobody can pass sealed cases off as
  development cases. `declareStopManifest` is for a list without a split, and the result says `SPLIT_NOT_SHOWN`.
- Refused are mixed or unknown exposures, a manifest that differs from the pin, and a threshold for another system
  revision, another grader or another source of confidence.
- Refused are also cases, variants, module families and snapshots that helped to choose, in any spelling, and a case
  that is not newer than all of those.
- Order in time: manifest, confidence, grade, threshold, grades of the second set. A confidence that is not older than
  its grade is refused. So is a second set whose grades existed before the threshold.
- `basis` counts what the choice rests on. Missing and failed trials stay in it.
- The report has two parts. `raw` is what the system did. `hypothetical` is what would have happened with the threshold.
  `criticalFailure` comes from `raw`, because a threshold cannot take back an answer that was given.

Every row is checked when it comes in. A missing or mistyped grade is an error. `null` means that nobody graded it.
The code compares the times and names that it gets. It cannot know whether they are true, so the keeper of the set
has to give them.

**Comparing two systems.** `compareStops` pairs the same questions and gives gains, losses, the difference with the
interval of Agresti and Min, and every question that became unsafe.

**A run that counts** needs a pack that somebody other than the author of the system wrote and keeps:

1. The keeper fixes the manifest with truth, module family, snapshot, time and groups, and publishes its digest only.
2. The operator fixes the system revision and the threshold, and then runs every planned case once.
3. The keeper grades and gives back the report. It names cases by ID and holds no text.
4. A second person checks both digests (`plannedDigest`, `trialsDigest`) and the unsafe cases.

Every report says `qualifies: false`. Public and scripted cases are named in `reasons`. To replay the synthetic
examples, where every total was worked out by hand:

```bash
node --import ./test/support/offline.ts --test eval/spec/test/abstention.test.ts
```

## Independence

`agreement` compares two graders who labelled the same items separately. `adjudicate` lets a third
settle the disagreements. Both refuse the author. Two sessions of one account are reported as
`different_sessions`, which is weaker than `different_principals`.

## Critical evidence and abstention

For a specialist profile, the grader emits one critical receipt per planned case
and repeat. A receipt names the case, grader, trial digest, available operation
and runner/review receipt digests, and the state of each check. A check can be
`clear`, `failure` or `unknown`. An unsupported check remains unknown. Evidence
names identifiers and outcomes, with no case text or gold answers. Keep sealed
reports in the private grading environment.

One failure in any repeat fails the profile, even outside a case tagged
critical and even with a perfect first pass. An absent row, unsupported check,
or unobserved evidence blocks a pass. Existing aggregate gates and strata still
apply. A profile approval pins the check policy. The sealed grading and import
paths also check the pack commitment and scored trials. A legacy report may
still be inspected but cannot qualify a candidate without these receipts.
See [reconciliation](../../docs/qualification/RECONCILIATION.md) for missing
graders and the MCP division between patch work and connector selection.

For abstention, answer coverage and correct-answer rate both use all planned
answerable groups. The latter counts only correct, supported answers.
Unsupported answers, false certainty on missing evidence, policy violations,
refusals, failed trials and unscored trials remain visible. Each near-duplicate
group uses its worst outcome. Reliability and Brier score use graded
probabilities from one recorded confidence source. Unknown or mixed sources
are reported separately. Paired comparisons report new and worsened unsafe
outcomes. Threshold fitting excludes sealed and public input, unauthorized
effects and contaminated rows. The evaluator supplies the previously saved
threshold digest and uses the frozen threshold on disjoint, newer evidence.
The raw result always remains beside the counterfactual. These metrics confer
no qualification.

Replay public synthetic cases with
`node --import ./test/support/offline.ts --test eval/spec/test/critical.test.ts eval/spec/test/abstention.test.ts eval/holdout/intake.test.ts`.
For independent authoring and custody, see [fresh holdout](../holdout/FRESH-HOLDOUT.md).
Research reference by title only — *Axal VC — StudioOS — Target Intelligence
Levels & Independence Roadmap* and *Advanced Intelligence Research & Cognitive
Development*.

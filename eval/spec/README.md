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
nothing. The public manifests go to `manifests/`. **They are not published yet: the packs are still being
written.** Until both exist, no development or qualification score can be reported.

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

## Independence

`agreement` compares two graders who labelled the same items separately. `adjudicate` lets a third
settle the disagreements. Both refuse the author. Two sessions of one account are reported as
`different_sessions`, which is weaker than `different_principals`.

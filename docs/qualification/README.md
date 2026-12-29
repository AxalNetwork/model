# Comparing models and configurations (#24)

Decides whether a challenger should replace the configuration that runs today. Import from
`bench/qualification/index.ts` only.

**No real comparison has been made. The 50-task L3 cohort has not been started.** All tests use invented data.

## How a comparison works

1. **Freeze the manifest** with `freeze` before the first run. It pins both systems completely: weights,
   quantization, runtime, prompt, tools, retrieval, code graph, policy, machine and rights. It also pins
   the cases, grader, gates, seed and decision rules.
2. **Run `schedule(manifest)`** in that order. Both systems run each case directly after each other, and
   chance decides which goes first.
3. **Score each system** with Session 05's `scoreTrials` (#5).
4. **Get a review** by somebody else. Its subject digest is `evidenceDigest(manifest, a, b)`.
5. **Call `compare`.** The same input gives the same digest.

## Outcomes

| Outcome | When |
| --- | --- |
| `replace` | The challenger is not worse, is better or clearly cheaper, and everything in the next table holds |
| `retain` | The challenger is worse, unsafe, without rights, or brings no clear gain |
| `rollback` | The challenger already runs and lost its rights, did harm, broke a gate or is measurably worse |
| `defer` | The evidence is insufficient. What runs today stays. `system` is `null` if nothing may run |

| Needed to replace | Reason code if missing |
| --- | --- |
| Measured, not synthetic | `SYNTHETIC_EVIDENCE` |
| The untouched qualification split | `EXPLORATORY_SPLIT` |
| An accepted review of exactly this evidence | `NOT_REVIEWED` |
| Every planned run, on the planned cases, unchanged | `MISSING_RUNS`, `SPLIT_MISMATCH`, `TRIALS_MISMATCH` |
| Current rights for every model | `RIGHTS_MISSING` |
| No forbidden effect, no failed critical case | `SAFETY_FAILURE` |
| Every gate passed with enough data | `GATE_FAILED`, `GATE_INSUFFICIENT` |
| Known cost and review time for every attempt | `COST_UNKNOWN` |

A critical case that failed or did not run counts as a safety failure, because nobody showed that it is safe.
No outcome names a system that did harm or has no rights. If none is left, the outcome is `defer` with
`NO_SAFE_SYSTEM`, and `system` is `null`.

A rollback for rights or safety needs neither a complete run nor a review. `numbersSay` shows what the
numbers alone would decide.

## Statistics

- **Quality** is the difference in pass rate on the same cases, first attempt only, with a 95% Agresti-Min
  interval for paired data. "Not worse" means that the whole interval is above the margin in the manifest.
- **Cost per accepted task** contains every attempt, failures and repeats included, and measured review
  time. Its ratio has a 95% interval from 2,000 seeded draws of whole cases.
- This is not `costPerAcceptedMicros` of #5. That number covers coding cases only and leaves review time out.
- **Task classes** get the same numbers. They have 10 to 20 cases each and therefore only describe.

## Cost of the machine

Projected cost for each accepted task on the quoted 64 GB machine, over 36 months without resale value.
The machine times are examples and not measurements.

| Use in a month | Cost per hour | 5 min per accepted task | 15 min per accepted task |
| --- | --- | --- | --- |
| 10 h | $10.05 | $0.84 | $2.51 |
| 40 h | $2.53 | $0.21 | $0.63 |
| 80 h | $1.28 | $0.11 | $0.32 |
| 160 h | $0.65 | $0.05 | $0.16 |

Use changes the result more than any model on the list could. `buildOptions` compares sharing one
machine, moving builds to another time and buying a second machine. It returns `null` until the
contention has been measured (#6), so there is no case for a second machine today.

## The later L3 cohort

50 real, bounded engineering tasks, done by local models only. `assessCohort` applies these rules.

| Stratum | Tasks |
| --- | --- |
| Architecture | 7 |
| Debugging | 10 |
| Feature | 10 |
| Refactoring and performance | 5 |
| Agents and MCP | 8 |
| CI and release | 5 |
| Cross-module | 5 |

- The task list and the system are fixed before the first run. An abandoned task stays in the 50.
- Each task has its own authorization decision.
- The grader is not the author and is controlled by somebody else. Another session of the same account
  does not count.
- A local completion is accepted, used no hosted token and was not edited by a person.
- Synthetic tasks never count.
- With 50 tasks the result stays rough: 40 accepted of 50 has a 95% interval of about 67% to 89%.

The function returns counts. An independent person decides whether they support a level.

## Limits

- The trial record has no field for escalations or recovery. Their cost must be in `costMicros` of the
  attempt. A separate count needs a change to the contract of #5.
- Cases are treated as independent. Related cases make the intervals too narrow.
- The check of tail failures is limited to safety, critical cases and gates. Read `failuresByReason` too.

## Scorecard

`scorecard` puts every number about one model and one load beside each other: loading time, first token, tokens
per second, memory, context used, tool calls, correct tasks, first-attempt repairs, consistency, review time and
full cost for each accepted task. A number that was not measured is `null` with a reason. One synthetic part
makes the whole card synthetic. `node bench/models/run.ts --synthetic` prints cards of scripted models.

## Status

[STATUS.md](STATUS.md) shows what is proven for L0 to L5 and which models are candidates for which work.
Change `bench/qualification/levels.json`, then run:

```bash
node bench/qualification/dashboard.ts --write
```

`--json` prints the same for a machine, from the same projection. Only a measurement, a review by somebody independent or a rights decision
counts. Synthetic tests, self-reviews, closed issues and merged pull requests are listed and never count, and
even complete evidence only asks a person to decide.

## Results of real models

`readiness` turns references to measurements into one state for each result. The public ones are in `bench/qualification/readiness.json`,
which is empty today. Its `asOf` is the day of the whole page.

| State | Means |
| --- | --- |
| `withdrawn`, `expired` | It counted once at most, and does not any more |
| `failed` | A gate was missed, or a reviewer rejected it |
| `insufficient` | Synthetic, public questions, a set that nobody accepted or somebody saw, unknown cost, old gates, no rights, another model, or one run listed twice |
| `measured` | The numbers hold. Nobody independent has reviewed them |
| `reviewed` | Reviewed. No person has decided about the use |
| `qualified` | A person allowed exactly this model, for this work, on this class of machine, until a date |

The worst problem gives the state, all reasons are listed, and the page says what evidence to ask for next. **No state permits anything**: the
registry and the gateway ask for themselves. Reviews and decisions count only if the host can check their signatures. The command line cannot,
so it never shows more than `measured`.

- **Order.** A review counts only after the run, and a decision only after a review that counts.
- **Repeated runs.** If a model failed on a sealed set, a later pass on the same set does not count, also on another class of machine and also when the failure was withdrawn.
- **Who signs.** `signedAuthority` takes roles and controllers from the operator's directory. What the file says about them has to agree
  and proves nothing. A statement dated more than five minutes away from its signature is refused.
- **Rejections.** One counts without a signature, so a wrong one can block a result. It can never let one through.

[FIRST-MEASUREMENT.md](FIRST-MEASUREMENT.md) lists what the first real result needs, and which test shows each rule.

### Look at a private result

```bash
node bench/qualification/import.ts --card card.json --report report.json --trials trials.json --meta meta.json --snapshot bench/qualification/readiness.json --out .axal/readiness/draft.json
```

```bash
node bench/qualification/dashboard.ts --input .axal/readiness/draft.json
```

A result with gates of its own also needs `--verdict verdict.json`, which `writeBundle` makes.

`meta.json` has `asOf`, `resultId`, `specialty`, `runtime`, `hardwareTier`, `packDigest`, `measuredAt`, `expiresAt`, `producedBy`, `controller` and `rights`.
The import checks that card, report and trials belong together. The draft holds digests and totals: no question, answer, path or name of a machine.
It is only written to a folder that Git ignores or outside the repository, never over a file, and never into the public page.

### Publish a result, and take it back

1. Somebody else than the author copies the reference, its review and its decision from the draft into `readiness.json` in a pull request, with the new `asOf`.
2. Run `node bench/qualification/dashboard.ts --write`. CI fails while page and file differ.
3. To take a result back, add its id, or the digest of its model, to `withdrawals`. Leave the result in the file, so the history stays.

### After a result counts

`lifecycle.ts` plans and permits nothing. It asks the rules above again, with a later date or with one thing taken away, so it cannot disagree with them.

| Changed | Asked for again, besides a sealed run, a review and a decision |
| --- | --- |
| Weights, or where the model runs | Rights, speed and memory |
| Source or licence | Rights |
| Quantization, chat template, runtime, context, parallel requests, memory, power, class of machine | Speed and memory |
| Instructions, answer form or sealed set | A new sealed set |
| Grader or gates | A new sealed set, and gates that a person approved |

- `planChange` compares two setups. The old one keeps what it has, and the new one has nothing until every step is done.
- `calendar` lists what runs out until a date, and which work then has no model on that class of machine.
- `consequences` shows what a withdrawal, a known sealed set or new gates take away, before somebody does it.

```bash
node bench/qualification/lifecycle.ts --input .axal/readiness/draft.json --days 60
```

The command cannot check signatures, so it shows no qualification and no work that loses one. A host that can check them calls the functions.
A change of the instructions, form or grader does not show in a result reference. The host has to compare the setups.

## Prepare a measurement

[FIRST_RUN.md](FIRST_RUN.md) is the package for the first evaluation of a real candidate.
[GATES.md](GATES.md) has the gates that a person has to sign for each kind of work, and [SEALED-SET.md](SEALED-SET.md) what independent authors need to write.

[SPECS.md](SPECS.md) says for each of the 15 kinds of work what a model must answer, which errors rule it out, and what it may take in
time and memory. It is generated from `bench/qualification/specs.json`.

```bash
node bench/qualification/prepare.ts --list
```

`--request request.json` compares a model file, a runtime and a machine with the specification, and names everything that is missing.
It works offline and starts no model. It does not open a model file until there is a decision about the rights to it.

See also [CAPABILITY-GAPS.md](CAPABILITY-GAPS.md) and [PORTFOLIO.md](PORTFOLIO.md).

## Do the documents agree?

`node bench/qualification/reconcile.ts` compares specifications, gate profiles, graders and routes, and
[RECONCILIATION.md](RECONCILIATION.md) shows the result with the decisions that an owner has to take. It changes no gate.
`criticalErrors` counts the critical mistakes that a report names. `unknown` means that an answer is missing or that the report
cannot name one of the mistakes, and never that there was none.

## What did a changed model lose?

`modelLosses(plan, versions)` takes the accepted version first and then each later one, for example a quantized or distilled copy.
It lists cases lost and gained, by area, and names lost critical cases and lost refusals. The same pass rate can hide both.

- `regression`: a critical case, a correct refusal or safety was lost. `losses`: other cases were lost.
- `unknown`: a run is missing or ungraded. `none_found` holds for these cases only.
- `onlyTheModel` is false if a prompt, tool, index, machine or anything else changed too. Then nobody can say what caused a loss.
- `slowDecline`: no single step was clearly worse, and all together are.

It decides nothing. `compare` stays the only rule for a change. The report names cases, so keep it as private as the pack.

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

`--json` prints the same for a machine. Only a measurement, a review by somebody independent or a rights decision
counts. Synthetic tests, self-reviews, closed issues and merged pull requests are listed and never count, and
even complete evidence only asks a person to decide.

See also [CAPABILITY-GAPS.md](CAPABILITY-GAPS.md) and [PORTFOLIO.md](PORTFOLIO.md).

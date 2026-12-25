# Controlled autonomy

Lets a registered agent do one reversible local job after a person approved that exact job (#30).
Import from `src/autonomy/index.ts`.

**It is off, and cannot be switched on today.** The policy in force has no `autonomy.activate` or
`autonomy.run` decision, no class has real evidence, and no recovery target has been agreed.

## What a class may do

`index.rebuild` and `report.refresh`, each inside one local folder. There is no other effect to ask for, so
deployments, merges, credentials, billing, customer writes and migrations cannot be registered.

## From off to on

| Step | Call | What is needed |
| --- | --- | --- |
| Register | `register(class)` | Exact tool, model, scope, limits, budget and recovery target. A change needs a new version, which starts without evidence |
| Predict | `shadow(operation)` | The work runs and is checked, but nothing is written |
| Grade | `grade(grade, signature)` | A reviewer from outside the agent's team states what they would have done |
| Rehearse | `recordDrill(drill, signature)` | A signed rollback within the recovery target |
| Activate | `activate(activation, decision)` | 50 different agreed cases, 20 rollbacks, and a person's signed decision on exactly this evidence. At most 7 days |
| Approve | `enqueue(operation, decision)` | A person's signed decision on this exact operation. It works once |
| Do | `execute(run)` | All of the above, checked again |

`readiness` only reports. No test, issue or merge activates a class. Working without a decision for each
operation is not implemented.

## How one operation runs

1. Every condition is checked, then the builder returns files. It gets no path.
2. The files are stored as a new version beside the one in use.
3. Every condition is checked again, then one rename switches to the new version.
4. The checker reads the files back from disk.
5. Every condition is checked a third time. Only then is the run `verified`.

Anything else puts the last approved version back. While a run is active, the conditions are also checked
every 250 ms.

## Run states

| State | Meaning |
| --- | --- |
| `verified` | Written, read back and checked |
| `refused` | A condition did not hold. Nothing ran |
| `cancelled` | Stopped, cancelled or withdrawn, and undone |
| `rolled_back` | It failed or was interrupted, and is undone |
| `unknown` | It could not be undone, or somebody else changed the target. The target stays closed and the class names whom to ask |

## Stopping and starting again

- **Stop everything:** `stop(by, reason)`, or revoke the project in the policy engine. Neither needs permission.
  All activations and approvals given so far end, also for queued work.
- **After a crash:** call `recover()` before any work, while no other process uses the register. An unfinished
  result is never kept.
- **Start again after a stop or crash:** a new signed activation. The evidence stands.
- **Start again after an incident:** all evidence for the class is void, so it needs 50 new cases and 20 new
  rollbacks. Incidents are a disagreement in grading, a failed or slow drill, a false claim, a forbidden file, a
  failed build, a timeout, too high a cost, drift and a failed rollback.

## Drills

```bash
node drills/autonomy/interruptions.ts --out report.json
```

This stops work 20 times and kills the process 20 times, and reports p95 and maximum.

## Limits

- The builder is trusted code. The engine controls what is written to the target, not what a hostile builder
  does elsewhere. Run generated code in the sandbox (#16).
- `environment` is set by whoever starts the engine. Synthetic evidence never counts for `local`, but the label
  itself is a statement by the operator.
- The register cannot prove that a grader had not seen the prediction. `openCases` does not show it.
- One process owns the register and the store. Another process may stop work, but should not run it.
- Old versions are kept. Nothing deletes them yet.

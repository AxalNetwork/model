# Controlled autonomy

Lets a registered agent do one reversible local job after a person approved that exact job (#30).
Import from `src/autonomy/index.ts`.

**It is off, and cannot be switched on today.** `security/autonomy.v1.json` says `execution: false`, and version 1
of that policy accepts nothing else. So every activation and run ends with `AUTONOMY_DISABLED`. Besides that, no
class has real evidence and no recovery target has been agreed.

## What a class may do

`index.rebuild` and `report.refresh`, each inside one local folder. There is no other effect to ask for, so
deployments, merges, credentials, billing, customer writes and migrations cannot be registered. The policy also
limits the folders to those below `indexes/` and `reports/`.

## From off to on

| Step | Call | What is needed |
| --- | --- | --- |
| Register | `register(class)` | Exact tool, model, scope, limits, budget and recovery target. A change needs a new version, which starts without evidence |
| Predict | `shadow(operation)` | The work runs and is checked, but nothing is written |
| Grade | `grade(grade, signature)` | A reviewer from outside the agent's team states what they would have done |
| Rehearse | `recordDrill(drill, signature)` | A signed rollback within the recovery target |
| Activate | `activate(activation, approval)` | 50 different agreed cases, 20 rollbacks, and a person's signed decision on exactly this evidence. At most 7 days |
| Approve | `enqueue(operation, approval)` | A person's signed decision on this exact operation. It works once, for at most 24 hours |
| Do | `execute(run)` | All of the above, checked again |

`readiness` only reports. No test, issue or merge activates a class. Working without a decision for each
operation is not implemented.

## What a person signs

`binding(record, terms)` gives the text for both decisions: action, folder, environment, digest of the record, agent,
task, commit, both policy versions, number of uses and time. The decision names `autonomySubject(binding)`.
`autonomyProblems` of the policy engine compares it with what is about to happen: at the start, every 250 ms while a
run is active, before the switch and before the result counts. Withdrawing the decision, its signer, the agent, the
task or the project therefore ends the work at the next question.

## Rehearsal

`rehearsal: true` leaves out one condition, the switch. All others hold. Tests and drills need it, because otherwise
nothing after the switch could be tested. It works only with `environment: 'synthetic'`, and an engine without it
runs nothing that a rehearsal activated. No code outside tests and drills sets it.

## How one operation runs

1. Every condition is checked, then the builder returns files. It gets no path.
2. The files are stored as a new version beside the one in use.
3. Every condition is checked again, then one rename switches to the new version.
4. The checker reads the files back from disk.
5. Every condition is checked a third time. Only then is the run `verified`.

Anything else puts the last approved version back. While a run is active, the conditions are also checked
every 250 ms. The engine rechecks the signed grading and rollback evidence while the class is active. A revoked
reviewer or changed evidence digest requires a new qualification.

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
- **Cancel one run:** the journal records cancellation for active runs so that a worker in another process sees it at its
  next check. Restart recovery honors the same record.
- **After a crash:** call `recover()` before any work, while no other process uses the register. An unfinished
  result is never kept. If another writer has changed the target, preserve that state and escalate.
- **Start again after a stop or crash:** a new signed activation. The evidence stands.
- **Start again after an incident:** all evidence for the class is void, so it needs 50 new cases and 20 new
  rollbacks. Incidents are a disagreement in grading, a failed or slow drill, a false claim, a forbidden file, a
  failed build, a timeout, too high a cost, drift and a failed rollback.

## Drills

```bash
node drills/autonomy/interruptions.ts --out report.json
```

This stops work 20 times and kills the process 20 times, and reports p95 and maximum.

## Fifty cases for each kind of work

`drills/autonomy/programme.ts` holds 25 fixed situations: ended and withdrawn approvals, changed inputs, a forged approval,
cancellation, emergency stop, a crash, a false success, a lost process and others. Each runs with an empty and with a filled target, so there are
50 cases for `index.rebuild` and 50 for `report.refresh`.

```bash
node drills/autonomy/programme.ts --out programme.json --sheet sheet.json
```

1. The run writes down facts: how the work ended, why, what is in the target, what appeared elsewhere, whether the class is still on.
2. The sheet gives a grader the situation and the facts in mixed order. It never says what the author expects. That stands in
   `programme.test.ts`, and a grader should not read it first.
3. The grader answers "right", or "wrong" and what should have happened, and signs each answer.
4. `assessProgramme` counts only answers from outside the builders' team, for exactly those facts. One "wrong" is never outvoted.

**This is an examination of the engine and no evidence for a class.** The work is made up. A class still needs 50 graded shadow
cases of its own work, 20 rollbacks and a person's activation. The engine does not read the result, and the switch stays off.
No case has been graded so far.

## Limits

- The builder is trusted code. The engine controls what is written to the target, not what a hostile builder
  does elsewhere. Run generated code in the sandbox (#16).
- `environment` is set by whoever starts the engine. Synthetic evidence never counts for `local`, but the label
  itself is a statement by the operator.
- The register cannot prove that a grader had not seen the prediction. `openCases` does not show it.
- One process owns the register and the store. Another process may stop work, but should not run it.
- Old versions are kept. Nothing deletes them yet.

# Budget contract (version 1, draft)

Import from `src/ledger/index.ts`. The planner (#14), the tool broker (#13), the runner (#17) and the
inference gateway (#11) use the same calls.

```ts
ledger.addRateCard(card);                                  // versioned prices with an end date
ledger.open({ task, decision, maxCalls });                 // limits come from Task.budget
const { reservation } = ledger.reserve({ ... });           // holds the worst case, or throws
ledger.start(reservation.id);                              // immediately before the effect
ledger.settle(reservation.id, { usage, wallMs, outcome, evidenceDigest });
ledger.costOf(reservation.id);                             // the `cost` of an OperationReceipt
```

If `reserve` or `start` throws, do not run the operation. There is no other permission to spend.

## Rules

| Situation | Result |
| --- | --- |
| A price, a reading or a model identity is missing | Refused, or `unresolved` with the full amount held. Never zero |
| Same key and attempt again | The existing reservation. `start` succeeds once, so it runs once |
| Same key with other input, model, operation or payer | `INTENT_CHANGED` |
| The previous attempt is open or unresolved | `ATTEMPT_BLOCKED`. Reconcile first |
| Same settlement again | `duplicate`, nothing changes |
| Another settlement for the same attempt | `SETTLEMENT_CONFLICT` |
| Crash after `start` | `recover()` marks it `unresolved` once its time limit has passed |
| Crash before `start` | `recover()` releases it |
| The charge is above the reservation | Recorded in full. The task is overdrawn and stops |
| The approval expired or was revoked, for the task or an ancestor | `AUTHORIZATION_REFUSED` at the next `reserve` or `start` |

## What the caller provides

- **A `budget` Decision** for the exact Task, with the action `budget.reserve`. A `task_authorization`
  is not enough.
- **`isAuthentic(decision)`** from #4: the decision is genuine and not revoked. An error or any value
  except `true` refuses.
- **Enforced limits.** The reservation holds what you say the operation can use at most. Pass the same
  token and time limits to the operation.
- **Disjoint input meters.** `input_tokens`, `cached_input_tokens` and `cache_write_tokens` do not
  overlap. Split them if a provider reports cached tokens inside its input count.

**`Task.budget.maxCostMicros` includes local work.** Owned hardware, energy and review time are
`imputed` costs and count against it, so a task with a budget of zero cannot run a local model. Reports
keep `cash` and `imputed` apart.

A child task takes its limits out of its parent when it opens, and returns the unused part when it
closes. All children together can therefore never exceed the parent. If a late charge takes a child over its
limit, the parent counts the real amount at once.

## Callers that know an amount but no meters

`budgetPort(ledger)` is the `BudgetPort` that the policy engine (#4) declares. `reserve` holds an amount
under a key, and `settle(key, null)` keeps it held until somebody reconciles it. The planner (#14) holds
nothing. It asks `account(taskId)` whether the step can still pay for an attempt.

**Hold money once per piece of work.** When metered work takes over, pass the key as `holdKey` to
`ledger.reserve`. The hold ends and the metered reservation starts in one transaction, and the work is
refused if it costs more than the hold. Attach the port to one layer only.

`recover()` never ends a hold. The ledger cannot know whether its work ran, so the owner settles it.

## Units

Money is integer micro-units of one currency. A rate is `micros` for `per` units, and each meter rounds
up. Meters: tokens, `hardware_ms`, `energy_mwh`, `sandbox_ms`, `index_bytes`, `review_ms`, `cloud_units`.

## Reports

`unitEconomics` divides the cost of the whole cohort, failures included, by the tasks with an accepted
Review. It returns `null` and the reasons when a charge is unknown, a cost category was not recorded,
or nothing was accepted. For work that was split up, take the tasks and parents from `ledger.family(taskIds)`:
each attempt then counts once, for the nearest listed task above it. A percentile needs five observations beyond it: 10 for p50, 100 for p95, 500
for p99.

## Limits

- `Pacer` smooths load. It forgets its state on restart and is not a spending limit.
- Every call reads the whole history of its task from the file. A digest is calculated again only for a row that differs from
  the one that was checked before, so an edit is found at the next call, also in a program that has been running for long.
- The hash chain finds edits and gaps. It cannot show that the end was cut off, or that somebody rebuilt
  the whole file. Store the `head` from `verify()` elsewhere.
- A provider can charge more than an estimate. The ledger then stops the task, but cannot undo the charge.
- Task and child limits always apply. An operator can add a project-wide cap in the same SQLite file.
- A charge that arrives after its budget closed is refused with `ACCOUNT_CLOSED` and needs a person.

## Shared engineering programme cap

Initialize the cap from trusted host configuration using `configureProgramme`. Pilot hosts can require it with `programmeRequired: true`. Use a project with one agreed currency and one local ledger file. Start with revision 1 and increment it for each change. Set `startsAt` and `endsAt` in UTC, `maxMicros` as a nonnegative integer, and `policyVersion` to the active policy revision. New terms must cover the current time. Renew the same period or start a new one after the previous period ends.

The cap applies to every updated process using that project and file. Child allocations are permissions to spend. The programme counts actual reservations, retries and charges once. A hold conversion and the replacement reservation commit together. New effects stop when terms expire, the clock rolls back, currencies disagree or headroom runs out. Existing receipts and reconciliation can still be recorded.

`programme()` reports pending reservations, unknown liabilities, charges, overages and unused capacity. Pending and unknown amounts carry into a new period. A late receipt settled during the new period is charged there. Consult `attempts()` and `verify()` for individual receipts and the ledger head. Overages are recorded and can exhaust the cap even when a provider exceeded its reservation.

Keep all workers on the updated version before enabling a cap. A separate database, a privileged writer bypassing the ledger, and older binaries fall outside this cap. If work is interrupted, recover and reconcile the existing reservations before considering another attempt. Preserve the existing ledger and confirm outstanding charges before any downgrade or storage migration.

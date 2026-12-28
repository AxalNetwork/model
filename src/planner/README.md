# Planner

Turns a task into a plan that a person can approve, then tracks its execution. It runs nothing
itself and uses no network. Issue #14.

```ts
import { decompose, loadProfiles, PlannerEngine, renderPlan, runPlan } from '../planner/index.ts';
```

1. `decompose` makes steps from a fixed template. A model can propose steps instead; both are
   checked the same way.
2. `engine.propose` returns a plan, or `PLAN_REFUSED` with every reason.
3. `renderPlan` prints the plan. A person approves its digest with a `Decision` for `plan.run`.
4. `engine.authorize` stores the decision. `engine.start` grants a lease for one attempt.
5. The executor does the work. `engine.submit` takes its receipt, and the review from a reviewer.

## States

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> authorized: decision
  authorized --> running: lease
  running --> awaiting_review: receipt
  running --> complete: receipt, no reviewer needed
  awaiting_review --> complete: every reviewer accepts
  awaiting_review --> authorized: tests fail or changes requested
  running --> authorized: retryable failure or lost reader
  running --> unknown: lost writer or unclear effect
  unknown --> proposed: reconciled as discarded
  unknown --> refused: abandoned
  authorized --> proposed: halt
```

Every open state can also end in `refused`, with a reason. Cancelling refuses with `CANCELLED`; a
running writer becomes `unknown` first, because its tree may have changed.

## Rules worth knowing

- **One tree, one writer.** Change steps of a plan share one writer and one lease, and run in order:
  a later one depends on the earlier one itself, so it waits for the review too.
  Two plans cannot change overlapping paths at the same time.
- **Fences only go up.** Each lease has a higher number than any before it. A holder that lost its
  lease can never write again. Call `writeRefusal` before every write.
- **Checkers never produce.** Whoever tests or reviews cannot do any other work in the plan, and an
  approver cannot work on it at all. One actor cannot both test and review.
- **A pass needs evidence.** Each check in an accepted review cites a successful receipt from the
  current attempt, and not one from the author's own step.
- **Unknown stops.** Nothing retries after an unclear effect. A person reconciles it, and the plan
  then needs a new decision.
- **The deadline ends the work.** After it, nothing starts, renews or writes. A receipt still counts.
- **A plan links to its claims.** Pass the claims to `renderPlan` to show why one is uncertain.
  `eraseText` removes the free text of an ended plan when a record behind it is revoked.
- **Budgets include retries.** A step's budget covers all its attempts. An unknown charge counts in full.
- **One step at a time.** `maxParallel` stays 1 until parallel readers are evaluated (#22).

## What other modules plug in

| Interface | Owner | Purpose |
| --- | --- | --- |
| `Authority` | #4 | Who may decide, and whether this exact decision is signed and not revoked. An error means no |
| `BudgetGate` | #12 | Says whether the step's account covers an attempt. It holds nothing. Each operation inside the step reserves for itself |
| `StepExecutor` | #11, #16, #17, #18 | Does the work of one step |
| `writeRefusal` | used by #16 | Checked before each write |
| `EvidenceItem` | #8, #9, #10 | Input for `assembleContext` |

`testing.ts` has synthetic versions of all of them.

## Choosing evidence

`assembleContext` takes sources by priority until the budget is full. `selectContext` takes whole chains of evidence and keeps both sides of a
contradiction. See [the guide](../../docs/operations/context.md).

## Limits

- Actor ids are compared, not authenticated. The caller must know who is calling (#4).
- Different ids can belong to one person or one model. Real independence needs an identity check.
- A path check is not a sandbox. The executor must enforce it (#16).
- Token estimates in `assembleContext` are rough until a real tokenizer is passed in.
- The affected tests are supplied by the caller. The code graph (#8) should provide them later.
